import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { generateKeyPairSync, randomBytes, randomUUID, createHash } from 'node:crypto';
import { WebSocket } from 'ws';
import { Core } from '../broker/core.ts';
import { Store } from '../broker/store.ts';
import { MobileGateway } from '../broker/remote/server.ts';
import { DEFAULT_PORT, PAIRING_PREFIX, SUBPROTOCOL, digest, pairingUri, parsePairing, signed } from '../broker/remote/crypto.ts';
import { serviceType as mdnsServiceType, names as mdnsNames } from '../broker/remote/discovery.ts';
import { wakeHint, readHint } from '../broker/remote/wake.ts';
import { buildZipBuffer } from './fixtures/minecraft-zip.ts';

function makeEnv() {
  const root = mkdtempSync(join(tmpdir(), 'pmc-mobile-test-'));
  const stateDir = join(root, 'state');
  const modDir = join(root, 'runic-mod');
  const packDir = join(root, 'runecraft-pack');
  const otherDir = join(root, 'other-project');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(modDir, 'src/main/resources/META-INF'), { recursive: true });
  mkdirSync(join(modDir, 'build/libs'), { recursive: true });
  mkdirSync(join(packDir, 'mods'), { recursive: true });
  mkdirSync(join(packDir, 'resourcepacks/custom-pack/assets/runic/lang'), { recursive: true });
  mkdirSync(otherDir, { recursive: true });

  writeFileSync(join(modDir, 'gradle.properties'), 'minecraft_version=1.21.1\nneo_version=21.1.120\nmod_id=runic\nmod_version=1.2.3\n');
  writeFileSync(join(modDir, 'src/main/resources/META-INF/neoforge.mods.toml'), 'modLoader="javafml"\n[[mods]]\nmodId="runic"\nversion="1.2.3"\ndisplayName="Runic Test"\n');
  const builtJar = buildZipBuffer([
    { name: 'META-INF/neoforge.mods.toml', content: '[[mods]]\nmodId="runic"\nversion="1.2.3"\ndisplayName="Runic Test"\n' },
    { name: 'assets/runic/lang/en_us.json', content: '{"item.runic.wand":"Mod Wand"}' },
  ]);
  const installedJar = buildZipBuffer([
    { name: 'META-INF/neoforge.mods.toml', content: '[[mods]]\nmodId="runic"\nversion="1.2.0"\ndisplayName="Runic Test"\n' },
    { name: 'assets/runic/lang/en_us.json', content: '{"item.runic.wand":"Old Mod Wand"}' },
  ]);
  writeFileSync(join(modDir, 'build/libs/runic-1.2.3.jar'), builtJar);
  writeFileSync(join(packDir, 'minecraftinstance.json'), JSON.stringify({ name: 'Runecraft Test', gameVersion: '1.21.1', baseModLoader: { name: 'neoforge-21.1.120', type: 6 } }));
  writeFileSync(join(packDir, 'mods/runic-1.2.0.jar'), installedJar);
  writeFileSync(join(packDir, 'options.txt'), 'resourcePacks:["vanilla","mod_resources","file/custom-pack"]\n');
  writeFileSync(join(packDir, 'resourcepacks/custom-pack/pack.mcmeta'), JSON.stringify({ pack: { pack_format: 34, description: 'Custom Pack' } }));
  writeFileSync(join(packDir, 'resourcepacks/custom-pack/assets/runic/lang/en_us.json'), '{"item.runic.wand":"Pack Wand"}');

  return { root, stateDir, modDir, packDir, otherDir, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function makePhoneKeys() {
  const conn = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const act = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return {
    connPriv: conn.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    connPub: conn.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    actPriv: act.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    actPub: act.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
  };
}

async function connectAndAuth(url: string, desktopId: string, deviceId: string, keys: ReturnType<typeof makePhoneKeys>, features?: string[]) {
  const ws = new WebSocket(url, [SUBPROTOCOL], { rejectUnauthorized: false });
  await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const queue: any[] = [];
  const waiters: Array<(msg: any) => void> = [];
  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    const msg = JSON.parse(String(data));
    if (waiters.length) waiters.shift()!(msg); else queue.push(msg);
  });
  const next = () => queue.length ? Promise.resolve(queue.shift()!) : new Promise<any>(resolve => waiters.push(resolve));
  const hello = { v: 1, type: 'hello', protocolMin: 0, protocolMax: 0, desktopId, deviceId, keyVersion: 1, clientNonce: randomBytes(32).toString('base64url'), appVersion: '0.1.0' };
  ws.send(JSON.stringify(hello));
  const challengeFrame = await next();
  assert.equal(challengeFrame.type, 'auth.challenge');
  const { v: _v, type: _t, ...challenge } = challengeFrame;
  const authSig = signed(keys.connPriv, { domain: 'pmc.mobile.auth.v1', helloDigest: digest(hello), challenge, desktopId, deviceId, keyVersion: 1, epoch: challenge.epoch });
  ws.send(JSON.stringify({ v: 1, type: 'auth', challengeId: challenge.challengeId, signature: authSig }));
  const welcome = await next();
  assert.equal(welcome.type, 'welcome');

  const req = async (method: string, params: Record<string, unknown> = {}, opts: { commandId?: string; signAction?: boolean } = {}) => {
    let proof: { challengeId: string; signature: string } | undefined;
    const commandId = opts.commandId;
    if (opts.signAction) {
      assert.ok(commandId, 'signAction requires commandId');
      const chId = randomUUID();
      ws.send(JSON.stringify({ v: 1, type: 'request', id: chId, method: 'commands.challenge', params: { method, paramsDigest: digest(params), commandId } }));
      let chResp: any;
      do { chResp = await next(); } while (chResp.id !== chId);
      assert.ok(chResp.result?.challengeId, JSON.stringify(chResp));
      const sig = signed(keys.actPriv, {
        domain: 'pmc.mobile.action.v1',
        desktopId,
        deviceId,
        keyVersion: 1,
        scopeVersion: welcome.scopeVersion,
        epoch: welcome.epoch,
        authSessionId: welcome.authSessionId,
        challengeId: chResp.result.challengeId,
        nonce: chResp.result.nonce,
        method,
        paramsDigest: digest(params),
        commandId,
      });
      proof = { challengeId: chResp.result.challengeId, signature: sig };
    }
    const id = randomUUID();
    ws.send(JSON.stringify({ v: 1, type: 'request', id, method, params, ...(commandId ? { commandId } : {}), ...(proof ? { proof } : {}) }));
    for (;;) {
      const msg = await next();
      if (msg.type === 'response' && msg.id === id) return msg;
    }
  };

  if (features) {
    const featResp = await req('client.features', { features });
    assert.ok(featResp.result, JSON.stringify(featResp));
  }
  return { ws, welcome, req };
}

test('PMC Mobile protocol identity is isolated from stock PAL', () => {
  assert.equal(DEFAULT_PORT, 8445);
  assert.equal(PAIRING_PREFIX, 'pmc-pair://v1/');
  assert.equal(SUBPROTOCOL, 'pmc.mobile.v1');
  assert.equal(mdnsServiceType, '_pmc._tcp.local');
  assert.match(mdnsNames('12345678-abcd').instance, /^pmc-12345678abcd\._pmc\._tcp\.local$/);
  const hint = wakeHint(1700000000000);
  assert.equal(hint.subarray(0, 4).toString('ascii'), 'PMCW');
  assert.equal(readHint(hint)?.time, 1700000000000);
});

test('PMC Mobile end-to-end pairing, Minecraft Workspace RPCs, and pruned surface rejection', async () => {
  const env = makeEnv();
  const store = new Store(env.stateDir);
  const core = new Core(store);
  const gateway = new MobileGateway(core);
  const keys = makePhoneKeys();

  try {
    // Prepare owner pairing offer on loopback with random free port
    gateway.availableAddresses = () => ['127.0.0.1'];
    const port = 18445 + Math.floor(Math.random() * 1000);
    const prepared = await gateway.local('remote.preparePair', {
      addresses: ['127.0.0.1'],
      port,
      name: 'PAL for MC',
      actionAuthentication: 'trusted-device',
      accessRole: 'owner',
      networkReturn: false,
    }) as any;
    assert.ok(prepared.uri.startsWith('pmc-pair://v1/'));
    assert.ok(prepared.qr.startsWith('data:image/png;base64,'));

    // Build signed phone response using pmc.mobile.pair.response.v1
    const offer = parsePairing(prepared.uri);
    assert.equal(offer.name, 'PAL for MC');
    const deviceId = randomUUID();
    const body = {
      type: 'response', v: 1, desktopId: offer.desktopId, pairingId: offer.pairingId,
      offerDigest: digest(offer), nonce: offer.nonce, deviceId, name: 'Pixel Test',
      keyVersion: 1, connectionKey: keys.connPub, actionKey: keys.actPub,
      deviceNonce: randomBytes(32).toString('base64url'),
    };
    const respTranscript = { domain: 'pmc.mobile.pair.response.v1', response: body };
    const responseUri = pairingUri({
      ...body,
      connectionProof: signed(keys.connPriv, respTranscript),
      actionProof: signed(keys.actPriv, respTranscript),
    });

    const review = await gateway.local('remote.reviewPair', { response: responseUri }) as any;
    assert.equal(review.accessRole, 'owner');
    assert.equal(review.sas.split(' ').length, 6);

    await gateway.local('remote.confirmPair', { response: responseUri, sas: review.sas, confirmed: true });

    // Seed an isolated Ollama model fixture (no real network or model calls)
    core.capabilities.ollama = { available: true, models: [{ id: 'llama3.2:latest', name: 'llama3.2:latest', capabilities: ['tools'] }], modelsStatus: 'ready' };
    // Create an MC session in modDir and a non-MC session in otherDir
    const mcSession = await core.create({ provider: 'ollama', cwd: env.modDir, title: 'Runic Mod Session', model: 'llama3.2:latest' });
    const otherSession = await core.create({ provider: 'ollama', cwd: env.otherDir, title: 'Plain Folder', model: 'llama3.2:latest' });

    const { ws, welcome, req } = await connectAndAuth(
      `wss://127.0.0.1:${port}/mobile/v1`,
      offer.desktopId,
      deviceId,
      keys,
      ['owner.policy.v1', 'workbench.remote.v1', 'minecraft.v1', 'settings.owner.v1'],
    );
    try {
      assert.ok(welcome.features.includes('minecraft.v1'));
      assert.ok(!welcome.features.includes('realtime.audio.v1'));
      assert.ok(!welcome.features.includes('desktop.portrait'));
      assert.match(welcome.brokerBuild, /\/pmc-mobile-v1$/);

      // sync.open marks MC sessions with minecraft: true and non-MC sessions without it
      const snap = await req('sync.open', { selectedSessionId: mcSession.id });
      assert.ok(snap.result, JSON.stringify(snap));
      const mcDto = snap.result.sessions.find((s: any) => s.id === mcSession.id);
      const otherDto = snap.result.sessions.find((s: any) => s.id === otherSession.id);
      assert.equal(mcDto.minecraft, true);
      assert.equal(otherDto.minecraft, undefined);

      // 1. Target identity inspection
      const det = await req('mc.detect', { sessionId: mcSession.id });
      assert.equal(det.result.kind, 'mod_repo');
      assert.equal(det.result.loader, 'neoforge');
      assert.equal(det.result.mcVersion, '1.21.1');
      assert.equal(det.result.modId, 'runic');

      // 2. Add read-only LinkGrant (signed owner mutation)
      const addLink = await req('owner.mc.links.add', {
        sourceCwd: env.modDir,
        targetPath: env.packDir,
        policy: { remote: false, cloud: false },
        sessionId: mcSession.id,
      }, { commandId: randomUUID(), signAction: true });
      assert.ok(addLink.result?.id, JSON.stringify(addLink));
      const linkId = addLink.result.id;
      assert.equal(addLink.result.access, 'read_only');
      assert.equal(addLink.result.targetKind, 'modpack_instance');

      // 3. List links
      const linksResp = await req('mc.links.list', { sessionId: mcSession.id });
      assert.equal(linksResp.result.length, 1);
      assert.equal(linksResp.result[0].id, linkId);

      // 4. Cryptographic Mod <-> Instance Build Parity check
      const parityResp = await req('mc.parity', { sessionId: mcSession.id, linkId });
      assert.equal(parityResp.result.verdict, 'version_mismatch');
      assert.equal(parityResp.result.modId, 'runic');
      assert.equal(parityResp.result.builtArtifacts[0].version, '1.2.3');
      assert.equal(parityResp.result.installedArtifacts[0].version, '1.2.0');

      // 5. Effective Resource & Data Layer Resolver
      const resResp = await req('mc.resolveResource', {
        sessionId: mcSession.id,
        linkId,
        resourceId: 'runic:lang/en_us.json',
        domain: 'assets',
      });
      assert.equal(resResp.result.domain, 'assets');
      assert.equal(resResp.result.orderSource, 'options_txt');
      assert.equal(resResp.result.winner?.sourceKind, 'resource_pack');
      assert.equal(resResp.result.winner?.sourceName, 'custom-pack');
      assert.ok(resResp.result.layers.length >= 2);

      // 6. Toggle link policy (signed)
      const policyResp = await req('owner.mc.links.setPolicy', {
        id: linkId,
        policy: { remote: true, cloud: true },
      }, { commandId: randomUUID(), signAction: true });
      assert.equal(policyResp.result.policy.cloud, true);

      // 7. Workspace status & profile save/get
      const statusResp = await req('mc.status', {});
      assert.equal(statusResp.result.enabled, true);
      assert.equal(statusResp.result.linkCount, 1);

      const saveProf = await req('owner.mc.profile.save', {
        profile: { schema: 1, label: 'Runecraft Dev', defaultMcVersion: '1.21.1', defaultLoader: 'neoforge', notes: 'Test profile' },
      }, { commandId: randomUUID(), signAction: true });
      assert.equal(saveProf.result.profile.label, 'Runecraft Dev');
      const getProf = await req('owner.mc.profile.get', {});
      assert.equal(getProf.result.profile.defaultLoader, 'neoforge');

      // 8. Pruned non-Minecraft operations are cleanly rejected
      for (const pruned of ['desktop.portrait', 'owner.accounts.list', 'owner.research.list', 'canvas.status', 'owner.notebook.scratchpad', 'owner.realtime.start', 'owner.voice.status']) {
        const resp = await req(pruned, {});
        assert.ok(resp.error, `${pruned} should be rejected`);
        assert.equal(resp.error.code, 'INVALID_ARGUMENT');
      }

      // 9. Remove link (signed)
      const rmLink = await req('owner.mc.links.remove', { id: linkId }, { commandId: randomUUID(), signAction: true });
      assert.equal(rmLink.result.removed, true);
      const linksAfter = await req('mc.links.list', { sessionId: mcSession.id });
      assert.equal(linksAfter.result.length, 0);
    } finally {
      ws.close();
    }
  } finally {
    await gateway.close();
    await core.close();
    env.cleanup();
  }
});

test('PMC Mobile limited phone enforces project scope on Minecraft RPCs and blocks owner mutations', async () => {
  const env = makeEnv();
  const store = new Store(env.stateDir);
  const core = new Core(store);
  const gateway = new MobileGateway(core);
  const keys = makePhoneKeys();

  try {
    gateway.availableAddresses = () => ['127.0.0.1'];
    const port = 19445 + Math.floor(Math.random() * 1000);
    const prepared = await gateway.local('remote.preparePair', {
      addresses: ['127.0.0.1'],
      port,
      name: 'PAL for MC',
      actionAuthentication: 'trusted-device',
      accessRole: 'limited',
    }) as any;
    const offer = parsePairing(prepared.uri);
    const deviceId = randomUUID();
    const body = {
      type: 'response', v: 1, desktopId: offer.desktopId, pairingId: offer.pairingId,
      offerDigest: digest(offer), nonce: offer.nonce, deviceId, name: 'Limited Phone',
      keyVersion: 1, connectionKey: keys.connPub, actionKey: keys.actPub,
      deviceNonce: randomBytes(32).toString('base64url'),
    };
    const respTranscript = { domain: 'pmc.mobile.pair.response.v1', response: body };
    const responseUri = pairingUri({
      ...body,
      connectionProof: signed(keys.connPriv, respTranscript),
      actionProof: signed(keys.actPriv, respTranscript),
    });
    const review = await gateway.local('remote.reviewPair', { response: responseUri }) as any;
    await gateway.local('remote.confirmPair', {
      response: responseUri,
      sas: review.sas,
      confirmed: true,
      projectPaths: [env.modDir],
      caps: ['chat.read'],
    });

    const { ws, req } = await connectAndAuth(
      `wss://127.0.0.1:${port}/mobile/v1`,
      offer.desktopId,
      deviceId,
      keys,
      ['minecraft.v1'],
    );
    try {
      const projects = await req('projects.list', {});
      const modProject = projects.result[0];
      // Allowed: inspect granted project
      const allowed = await req('mc.detect', { projectId: modProject.id });
      assert.equal(allowed.result.kind, 'mod_repo');
      // Denied: arbitrary ungranted path
      const deniedPath = await req('mc.detect', { path: env.otherDir });
      assert.equal(deniedPath.error.code, 'SCOPE_DENIED');
      // Denied: owner link mutation
      const deniedMut = await req('owner.mc.links.add', { sourceCwd: env.modDir, targetPath: env.packDir }, { commandId: randomUUID(), signAction: true });
      assert.equal(deniedMut.error.code, 'SCOPE_DENIED');
    } finally {
      ws.close();
    }
  } finally {
    await gateway.close();
    await core.close();
    env.cleanup();
  }
});
