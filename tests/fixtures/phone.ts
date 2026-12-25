/** A paired phone over a real socket with real keys: the same frames PMC Mobile sends. */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import type { MobileGateway } from '../../broker/remote/server.ts';
import { digest, pairingUri, parsePairing, signed, SUBPROTOCOL } from '../../broker/remote/crypto.ts';

export function makePhoneKeys() {
  const conn = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const act = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return {
    connPriv: conn.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    connPub: conn.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    actPriv: act.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    actPub: act.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
  };
}

export async function connectAndAuth(url: string, desktopId: string, deviceId: string, keys: ReturnType<typeof makePhoneKeys>, features?: string[]) {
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

export type Phone = Awaited<ReturnType<typeof connectAndAuth>> & { deviceId: string };
/** Pairs and connects one phone on this computer's loopback address. */
export async function pairPhone(gateway: MobileGateway, options: { role: 'owner' | 'limited' | 'observer'; projects?: string[]; caps?: string[]; features?: string[] }): Promise<Phone> {
  gateway.availableAddresses = () => ['127.0.0.1'];
  const keys = makePhoneKeys(), deviceId = randomUUID(); let prepared: any, port = 0;
  for (let attempt = 0; ; attempt++) {
    port = 20445 + Math.floor(Math.random() * 20_000);
    try { prepared = await gateway.local('remote.preparePair', { addresses: ['127.0.0.1'], port, name: 'PAL for MC', actionAuthentication: 'trusted-device', accessRole: options.role, networkReturn: false }); break; }
    catch (error) { if (attempt > 4) throw error; }
  }
  const offer = parsePairing(prepared.uri), body = {
    type: 'response', v: 1, desktopId: offer.desktopId, pairingId: offer.pairingId, offerDigest: digest(offer), nonce: offer.nonce, deviceId, name: 'Test phone',
    keyVersion: 1, connectionKey: keys.connPub, actionKey: keys.actPub, deviceNonce: randomBytes(32).toString('base64url'),
  };
  const transcript = { domain: 'pmc.mobile.pair.response.v1', response: body };
  const response = pairingUri({ ...body, connectionProof: signed(keys.connPriv, transcript), actionProof: signed(keys.actPriv, transcript) });
  const review = await gateway.local('remote.reviewPair', { response }) as any;
  await gateway.local('remote.confirmPair', { response, sas: review.sas, confirmed: true, ...(options.role === 'owner' ? {} : { projectPaths: options.projects || [], caps: options.caps || ['chat.read'] }) });
  const phone = await connectAndAuth(`wss://127.0.0.1:${port}/mobile/v1`, offer.desktopId, deviceId, keys, options.features || ['owner.policy.v1', 'workbench.remote.v1', 'settings.owner.v1', 'minecraft.v1', 'minecraft.analysis.v1']);
  return { ...phone, deviceId };
}
