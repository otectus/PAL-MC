import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Core } from '../broker/core.ts';
import { Store } from '../broker/store.ts';
import { defaultLinkPolicyForSession } from '../broker/minecraft/links.ts';
import { writeZipFile } from './fixtures/minecraft-zip.ts';

function makeTmp(prefix = 'pal-mc-links-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeForgeJar(jarPath: string, modId: string, version: string) {
  writeZipFile(jarPath, [
    { name: 'META-INF/MANIFEST.MF', content: `Manifest-Version: 1.0\nImplementation-Version: ${version}\n` },
    { name: 'META-INF/mods.toml', content: `modLoader="javafml"\n[[mods]]\nmodId="${modId}"\nversion="\${file.jarVersion}"\ndisplayName="${modId}"\n` },
    { name: `data/${modId}/recipes/sample.json`, content: JSON.stringify({ type: 'minecraft:crafting_shapeless' }) },
  ], {});
}

test('T-09 & Decision #3: read-only LinkGrants inherit active session trust, enforce (dev, ino) pin, refuse forbidden roots, and purge index on removal/disable', async () => {
  const root = makeTmp();
  const stateDir = join(root, 'state');
  const modDir = join(root, 'mod-repo');
  const packDir = join(root, 'pack-instance');
  mkdirSync(join(modDir, 'src/main/resources/META-INF'), { recursive: true });
  mkdirSync(join(packDir, 'mods'), { recursive: true });
  writeFileSync(join(modDir, 'build.gradle'), `plugins { id 'net.minecraftforge.gradle' }\n`);
  writeFileSync(join(modDir, 'src/main/resources/META-INF/mods.toml'), `[[mods]]\nmodId="example"\nversion="1.0.0"\n`);
  writeFileSync(join(packDir, 'minecraftinstance.json'), JSON.stringify({ name: 'Test Pack', gameVersion: '1.20.1', baseModLoader: { name: 'forge-47.3.0' } }));
  makeForgeJar(join(packDir, 'mods/example-1.0.0.jar'), 'example', '1.0.0');

  const store = new Store(stateDir);
  const core = new Core(store);
  try {
    // 1. Default trust inheritance (Decision #3)
    assert.deepEqual(defaultLinkPolicyForSession(null, core.settings), { remote: false, cloud: false });
    assert.deepEqual(defaultLinkPolicyForSession({ provider: 'codex', model: 'gpt-5' } as any, core.settings), { remote: true, cloud: true });
    assert.deepEqual(defaultLinkPolicyForSession({ provider: 'claude', model: 'sonnet' } as any, core.settings), { remote: true, cloud: true });
    assert.deepEqual(defaultLinkPolicyForSession({ provider: 'antigravity', model: 'gemini' } as any, core.settings), { remote: true, cloud: true });
    assert.deepEqual(defaultLinkPolicyForSession({ provider: 'ollama', model: 'qwen3:8b', ollama: { host: 'http://127.0.0.1:11434' } } as any, core.settings), { remote: false, cloud: false });
    assert.deepEqual(defaultLinkPolicyForSession({ provider: 'ollama', model: 'qwen3:cloud', ollama: { host: 'http://127.0.0.1:11434' } } as any, core.settings), { remote: true, cloud: true });

    // 2. Non-MC detect must NOT spawn the worker
    const plainDir = join(root, 'plain-ts');
    mkdirSync(plainDir, { recursive: true });
    const detected = await core.rpc('mc.detect', { path: plainDir });
    assert.equal(detected.kind, 'general_folder');
    const st0 = await core.rpc('mc.status', {});
    assert.equal(st0.workerRunning, false);
    assert.deepEqual(st0.builds, { bytes: 0, receipts: 0 });

    // 3. Forbidden roots are refused
    await assert.rejects(() => core.rpc('mc.link.add', { sourceCwd: modDir, targetPath: '/' }), /whole filesystem/i);
    await assert.rejects(() => core.rpc('mc.link.add', { sourceCwd: modDir, targetPath: stateDir }), /credentials or PAL/i);
    const sshDir = join(homedir(), '.ssh');
    if (existsSync(sshDir)) {
      await assert.rejects(() => core.rpc('mc.link.add', { sourceCwd: modDir, targetPath: sshDir }), /credentials or PAL/i);
    }

    // 4. Add LinkGrant without session (offline) -> defaults to localOnly, strictly read_only
    const grant = await core.rpc('mc.link.add', { sourceCwd: modDir, targetPath: packDir });
    assert.equal(grant.access, 'read_only');
    assert.deepEqual(grant.policy, { remote: false, cloud: false });
    assert.equal(grant.targetKind, 'modpack_instance');
    assert.equal(grant.status, 'available');

    // Toggle per-link policy
    const toggled = await core.rpc('mc.link.setPolicy', { id: grant.id, policy: { remote: true, cloud: true } });
    assert.deepEqual(toggled.policy, { remote: true, cloud: true });

    // 5. Scan JARs via bounded worker & verify caching
    const scan1 = await core.minecraft.scanDirJars(join(packDir, 'mods'), { includeEntries: true });
    assert.equal(scan1.jars.length, 1);
    assert.equal(scan1.cacheHits, 0);
    assert.equal(scan1.cacheMisses, 1);
    assert.equal(scan1.jars[0].meta.primaryModId, 'example');
    assert.ok(scan1.jars[0].resourceEntries.includes('data/example/recipes/sample.json'));
    assert.equal((await core.rpc('mc.status', {})).workerRunning, true);
    assert.equal(existsSync(join(stateDir, 'minecraft-index.sqlite')), true);

    const scan2 = await core.minecraft.scanDirJars(join(packDir, 'mods'), { includeEntries: true });
    assert.equal(scan2.cacheHits, 1);
    assert.equal(scan2.cacheMisses, 0);

    // 6. Replace target directory on disk -> (dev, ino) pin MUST detect replacement and refuse
    const backupPack = join(root, 'pack-old');
    renameSync(packDir, backupPack);
    mkdirSync(packDir, { recursive: true });
    const statusAfterReplace = await core.minecraft.links.verify(grant);
    assert.equal(statusAfterReplace, 'replaced');
    await assert.rejects(() => core.minecraft.links.assertAvailable(grant), /replaced on disk/i);

    // 7. Removing link purges cached rows for that prefix
    const removed = await core.rpc('mc.link.remove', { id: grant.id });
    assert.equal(removed, true);
    const stAfterRemove = await core.rpc('mc.status', {});
    assert.equal(stAfterRemove.linkCount, 0);
    assert.equal(stAfterRemove.cachedJars, 0);

    // 8. Re-populate cache, then toggle settings.minecraft.enabled = false -> kills worker & deletes index SQLite
    await core.minecraft.scanDirJars(join(backupPack, 'mods'));
    assert.equal(existsSync(join(stateDir, 'minecraft-index.sqlite')), true);
    await core.updateSettings({ minecraft: { enabled: false } });
    const stDisabled = await core.rpc('mc.status', {});
    assert.equal(stDisabled.enabled, false);
    assert.equal(stDisabled.workerRunning, false);
    assert.equal(existsSync(join(stateDir, 'minecraft-index.sqlite')), false);
    await assert.rejects(() => core.rpc('mc.detect', { path: modDir }), /disabled in Settings/i);
  } finally {
    await core.close();
    rmSync(root, { recursive: true, force: true });
  }
});
