import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { Core } from '../broker/core.ts';
import { Store } from '../broker/store.ts';
import { RemoteStore } from '../broker/remote/store.ts';
import { backupLimits, openBackup } from '../broker/backup-format.ts';
import { activatePendingRecovery } from '../broker/recovery.ts';
import { ExtensionSecrets } from '../broker/extensions.ts';
import { loadMinecraftProfile, patchMinecraftProfile, profileLimitBytes, saveMinecraftProfile } from '../broker/minecraft/profile.ts';

const quiet = () => ({ async send() {}, async interrupt() {}, async close() {} });
async function fixture(t: any) {
  const base = await mkdtemp(join(tmpdir(), 'pal-retention-')), dir = join(base, 'state');
  const core = new Core(new Store(dir), quiet as any); await core.memory.ready;
  t.after(async () => { if (!core.closed) await core.close(); await rm(base, { recursive: true, force: true }); });
  return { base, dir, core };
}
const phone = (name: string, extra = {}) => ({ id: randomUUID(), name, connectionKey: 'synthetic-connection', actionKey: 'synthetic-action', keyVersion: 1, scopeVersion: '3', role: 'owner', createdAt: Date.now(), lifetime: 'until-revoked', projects: [], caps: [], categories: [], scriptIds: [], ollamaHosts: [], ...extra });

for (const includeContent of [true, false]) test(`PAL-028: a ${includeContent ? 'full' : 'preferences-only'} restore keeps phones, their identity, secrets, links and the Minecraft profile, and says so`, async t => {
  const { base, dir, core } = await fixture(t), project = join(base, 'project'), pack = join(base, 'pack');
  await mkdir(project); await mkdir(join(pack, 'mods'), { recursive: true }); await writeFile(join(pack, 'options.txt'), 'version:3955\n');
  const remote = new RemoteStore(core.store), kept = phone('Kept phone'), revoked = phone('Revoked phone', { revokedAt: Date.now() });
  remote.saveDevice(kept as any); remote.saveDevice(revoked as any); core.store.set('remoteDesktopId', 'desktop-synthetic');
  remote.accept(kept.id, 'command-1', 'session.send', { text: 'x' });
  core.store.db.prepare('INSERT INTO remote_pair_offers VALUES (?,?,?)').run('offer', '{}', Date.now() + 60_000);
  await mkdir(join(dir, 'remote-identity'), { mode: 0o700, recursive: true }); await writeFile(join(dir, 'remote-identity', 'identity.pem'), 'synthetic identity', { mode: 0o600 });
  new ExtensionSecrets(join(dir, 'credentials')).set('server', 'TOKEN', 'synthetic-extension-canary'); new ExtensionSecrets(join(dir, 'credentials'), 'custom-tool-secrets.json').set('tool', 'TOKEN', 'synthetic-tool-canary');
  await core.rpc('mc.profile.save', { profile: { schema: 1, label: 'Home', conventions: ['Never edit saves'], copyConventions: { a: { b: 1 } } } });
  const link = await core.minecraft.links.add({ sourceCwd: project, targetPath: pack, policy: { remote: false, cloud: false }, settings: core.settings } as any); core.minecraft.selectLink(link.id);
  const cursor = core.store.get('remoteCursorKey', '');
  const backup = await core.rpc('recovery.backup', { includeContent });
  for (const file of ['profile.json', 'manifest.json']) assert.doesNotMatch(await readFile(join(backup.directory, file), 'utf8'), /synthetic|Never edit saves/, 'a backup carries no authority of this computer');
  const review = await core.rpc('recovery.preview', { directory: backup.directory, includeContent });
  assert.deepEqual(review.keeps.filter((item: any) => /phones|links/.test(item.label)).map((item: any) => item.count), [1, 1]); assert.match(review.kept, /paired phones/); assert.match(review.replaced, /workspace folder access/);
  assert.equal(review.keeps.some((item: any) => /knowledge/.test(item.label)), !includeContent); assert.equal(review.resets.some((item: string) => /knowledge/.test(item)), includeContent);
  await core.rpc('recovery.activate', { id: review.id, digest: review.digest }); await core.close(); assert.equal(activatePendingRecovery(dir), true);
  const restored = new Store(dir);
  try {
    const again = new RemoteStore(restored); assert.equal(again.live(kept.id)?.name, 'Kept phone'); assert.equal(again.live(revoked.id), undefined, 'a revoked phone stays revoked');
    assert.equal(restored.get('remoteDesktopId', ''), 'desktop-synthetic'); assert.equal(restored.get('remoteCursorKey', ''), cursor); assert.equal(again.status(kept.id, 'command-1').status, 'unknown', 'a command is not repeated after the restore');
    assert.equal(restored.db.prepare('SELECT count(*) AS n FROM remote_pair_offers').get()!.n, 0);
    assert.equal(restored.db.prepare('SELECT count(*) AS n FROM mc_links').get()!.n, 1); assert.equal(restored.db.prepare('SELECT count(*) AS n FROM mc_selections').get()!.n, 1);
    assert.equal(await readFile(join(dir, 'remote-identity', 'identity.pem'), 'utf8'), 'synthetic identity'); assert.equal((await stat(join(dir, 'remote-identity', 'identity.pem'))).mode & 0o777, 0o600);
    assert.deepEqual(new ExtensionSecrets(join(dir, 'credentials')).values('server'), { TOKEN: 'synthetic-extension-canary' }); assert.deepEqual(new ExtensionSecrets(join(dir, 'credentials'), 'custom-tool-secrets.json').values('tool'), { TOKEN: 'synthetic-tool-canary' });
    assert.deepEqual((await loadMinecraftProfile(dir)).profile?.conventions, ['Never edit saves']);
  } finally { restored.close(); }
});

test('PAL-029: a backup is refused before it starts when nobody could restore it, and what is made can always be read', async t => {
  const { core, dir } = await fixture(t), session = await core.create({ provider: 'codex', cwd: dir, trusted: true, title: 'Long one' });
  const insert = core.store.db.prepare('INSERT INTO messages VALUES (?,?,?)'), text = 'é'.repeat(3000);
  core.store.transaction(() => { for (let i = 0; i < 6000; i++) { const id = 'message-' + i; insert.run(id, session.id, JSON.stringify({ id, sessionId: session.id, role: 'user', text: `${i} ${text}`, time: i, status: 'done' })); } });
  const phases = new Set<string>(); core.on('changed', () => { const state = core.recovery.backupState(); if (state) phases.add(state.phase); });
  const pending = core.rpc('recovery.backup', { includeContent: true });
  await new Promise(resolve => setTimeout(resolve, 20)); insert.run('late', session.id, JSON.stringify({ id: 'late', sessionId: session.id, role: 'user', text: 'after the snapshot', time: 9e9, status: 'done' }));
  const backup = await pending, opened = await openBackup(backup.directory);
  assert.ok(opened.manifest.chunks.filter((chunk: any) => chunk.kind === 'messages').length > 2, 'messages are written in parts'); assert.ok([6000, 6001].includes(opened.messages)); assert.ok(phases.size > 0);
  const review = await core.rpc('recovery.preview', { directory: backup.directory, includeContent: true }); assert.equal(review.messages, opened.messages);
  // A damaged or missing part is found by the review, not halfway through a restore.
  const part = join(backup.directory, 'records', 'messages-00002.jsonl'), bytes = await readFile(part); await truncate(part, bytes.length - 5);
  await assert.rejects(core.rpc('recovery.preview', { directory: backup.directory, includeContent: true }), /Backup contents changed/);
  await writeFile(part, Buffer.concat([bytes.subarray(0, 10), Buffer.from('X'), bytes.subarray(11)])); await assert.rejects(core.rpc('recovery.preview', { directory: backup.directory, includeContent: true }), /Backup contents changed/);
  await writeFile(part, bytes);
  const before = (await readdir(join(dir, 'backups'))).length, limit = backupLimits.messages;
  (backupLimits as any).messages = 6000; t.after(() => { (backupLimits as any).messages = limit; });
  await assert.rejects(core.rpc('recovery.backup', { includeContent: true }), (error: any) => error.code === 'BACKUP_TOO_LARGE' && /6,001 messages/.test(error.message)); assert.equal((await readdir(join(dir, 'backups'))).length, before, 'nothing is left behind');
  (backupLimits as any).messages = opened.messages; const exact = await core.rpc('recovery.preview', { directory: backup.directory, includeContent: true }); assert.equal(exact.messages, opened.messages);
  (backupLimits as any).messages = limit;
  await core.rpc('recovery.activate', { id: exact.id, digest: exact.digest }); await core.close(); assert.equal(activatePendingRecovery(dir), true);
  const restored = new Store(dir); try { assert.equal(restored.db.prepare('SELECT count(*) AS n FROM messages').get()!.n, opened.messages); assert.match(restored.messageById('message-5999')!.text, /^5999 é/); } finally { restored.close(); }
});

test('PAL-029: a cancelled backup leaves nothing and the next one works; an older backup still restores', async t => {
  const { core, dir } = await fixture(t), session = await core.create({ provider: 'codex', cwd: dir, trusted: true, title: 'Chat' });
  const insert = core.store.db.prepare('INSERT INTO messages VALUES (?,?,?)'); core.store.transaction(() => { for (let i = 0; i < 4000; i++) insert.run('m' + i, session.id, JSON.stringify({ id: 'm' + i, sessionId: session.id, role: 'user', text: 'x'.repeat(4000), time: i })); });
  const pending = core.rpc('recovery.backup', { includeContent: true }); pending.catch(() => {}); await new Promise(resolve => setTimeout(resolve, 5));
  await assert.rejects(core.rpc('recovery.backup', {}), /already being made/);
  assert.deepEqual(await core.rpc('recovery.backupCancel', {}), { cancelled: true }); await assert.rejects(pending, /cancelled/);
  assert.equal(existsSync(join(dir, 'backups')) ? (await readdir(join(dir, 'backups'))).length : 0, 0); assert.equal((await core.rpc('recovery.status', {})).lastBackupAt, null); assert.equal(core.recovery.backupState(), null);
  const { createHash } = await import('node:crypto'), digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
  const made = await core.rpc('recovery.backup', { includeContent: true }), opened = await openBackup(made.directory);
  const profile = JSON.stringify({ ...opened.data, version: 1, sessions: core.store.sessions(), messages: core.store.messages(session.id) }), { chunks: _chunks, ...rest } = opened.manifest;
  await writeFile(join(made.directory, 'profile.json'), profile, { mode: 0o600 }); await writeFile(join(made.directory, 'manifest.json'), JSON.stringify({ ...rest, version: 1, profileDigest: digest(profile) }), { mode: 0o600 });
  assert.equal((await core.rpc('recovery.preview', { directory: made.directory, includeContent: true })).messages, 4000);
});

test('PAL-026: a profile save is checked against the reader, keeps the last good one and never overwrites what it did not read', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pal-mcprofile-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'minecraft-profile.json'), sized = (bytes: number) => { const base = Buffer.byteLength(JSON.stringify({ schema: 1, copyConventions: { a: { b: '' } } }, null, 2)) + 1; return { schema: 1, copyConventions: { a: { b: 'x'.repeat(bytes - base) } } }; };
  const exact = await saveMinecraftProfile(dir, sized(profileLimitBytes)); assert.equal((await stat(file)).size, profileLimitBytes); assert.equal((await loadMinecraftProfile(dir)).revision, exact.revision); assert.ok((await loadMinecraftProfile(dir)).profile);
  await assert.rejects(saveMinecraftProfile(dir, sized(profileLimitBytes + 1)), { code: 'PROFILE_TOO_LARGE' }); assert.equal((await loadMinecraftProfile(dir)).revision, exact.revision, 'the good profile is untouched');
  const first = await saveMinecraftProfile(dir, { schema: 1, label: 'first' }), outcomes = await Promise.allSettled([1, 2, 3].map(n => saveMinecraftProfile(dir, { schema: 1, label: 'device ' + n }, { expectedRevision: first.revision })));
  assert.deepEqual(outcomes.map(outcome => outcome.status).sort(), ['fulfilled', 'rejected', 'rejected']); assert.ok(outcomes.every(outcome => outcome.status === 'fulfilled' || (outcome.reason as any).code === 'REVISION_CONFLICT'));
  assert.deepEqual((await readdir(dir)).sort(), ['minecraft-profile.json', 'minecraft-profile.previous.json'], 'no temporary file stays');
  for (const [damage, reason] of [['{"schema":2,"label":"new"}', /newer version/], ['{"schema":1,', /not valid JSON/], ['x'.repeat(profileLimitBytes + 10), /larger than 256 KiB/]] as const) {
    await writeFile(file, damage); const state = await loadMinecraftProfile(dir); assert.equal(state.unreadable, true); assert.equal(state.previousAvailable, true); assert.match(state.warning!, reason);
    await assert.rejects(patchMinecraftProfile(dir, { set: { label: 'typed over it' } }), { code: 'PROFILE_UNREADABLE' }); assert.equal(await readFile(file, 'utf8'), damage);
    const recovered = await patchMinecraftProfile(dir, { set: { notes: 'recovered' }, recover: 'previous' }); assert.equal(recovered.profile.label, 'first'); assert.equal(recovered.profile.notes, 'recovered');
    const copies = (await readdir(dir)).filter(name => name.includes('unreadable')); assert.ok((await Promise.all(copies.map(name => readFile(join(dir, name), 'utf8')))).includes(damage), 'the damaged file is kept');
    await saveMinecraftProfile(dir, { schema: 1, label: 'first' }); await saveMinecraftProfile(dir, { schema: 1, label: 'second' });
  }
});

test('PAL-027: editing one profile field keeps every other field, also for a client that cannot show them', async t => {
  const { core } = await fixture(t);
  const full = { schema: 1, label: 'Home', defaultMcVersion: '1.21.1', defaultLoader: 'neoforge', defaultPackRoot: '/tmp/pack', notes: 'n', conventions: ['c'], aliases: { rt: 'runictarget' }, firstPartyAuthors: ['otectus'], thirdPartyReadOnlyGuard: true, copyConventions: { a: { b: 1 } }, optionalToolAdapters: { x: '/tmp/x' } };
  const saved = await core.rpc('mc.profile.save', { profile: full }), changed = await core.rpc('mc.profile.patch', { set: { label: 'Work' }, expectedRevision: saved.revision });
  assert.deepEqual(changed.profile, { ...full, label: 'Work' });
  await assert.rejects(core.rpc('mc.profile.patch', { set: { label: 'Stale' }, expectedRevision: saved.revision }), { code: 'REVISION_CONFLICT' });
  await assert.rejects(core.rpc('mc.profile.patch', { set: { thirdPartyGuard: false } }), /Unknown profile field/);
  const { notes: _notes, ...rest } = full; assert.deepEqual((await core.rpc('mc.profile.patch', { clear: ['notes'] })).profile, { ...rest, label: 'Work' });
  const older = await core.minecraft.saveProfile({ schema: 1, label: 'Old phone', thirdPartyReadOnlyGuard: true }, { keepOmitted: true });
  assert.deepEqual([older.profile.conventions, older.profile.aliases, older.profile.firstPartyAuthors, older.profile.copyConventions, older.profile.optionalToolAdapters], [full.conventions, full.aliases, full.firstPartyAuthors, full.copyConventions, full.optionalToolAdapters]);
  assert.deepEqual(await core.minecraft.unalias({ modId: 'rt' }), { modId: 'runictarget' });
});
