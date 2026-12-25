/** Who may read which Minecraft target, and what of it reaches a model: PAL-002 to PAL-005 and PAL-017 to PAL-024. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, renameSync, symlinkSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { MC_TOOL_DEFAULT_MAX_BYTES, fenceMinecraftEvidence, projectReport, Reports } from '../broker/minecraft/evidence.ts';
import { gitState, parseStatus } from '../broker/minecraft/git.ts';
import { redactRemote, redactText } from '../broker/minecraft/redact.ts';
import { mcpMinecraftToolDefinitions, minecraftTools } from '../broker/minecraft/tools.ts';
import { minecraftFixture, forgeJar, forgeProject, instance, put } from './fixtures/minecraft-project.ts';
import { skipWithoutHelper } from './fixtures/workbench.ts';

const cloud = { remote: true, cloud: true }, local = { remote: false, cloud: false }, server = { remote: true, cloud: false };
const setup = (t: any) => {
  const f = minecraftFixture(t); forgeProject(f.at('mod')); put(f.at('packs/secret-pack'), { 'minecraftinstance.json': instance('Secret Name', '1.20.1', 'forge-47.3.0'), 'mods/.keep': '' });
  forgeJar(f.at('mod/build/libs/example-1.0.0.jar'), 'example'); forgeJar(f.at('packs/secret-pack/mods/example-1.0.0.jar'), 'example');
  const mod = realpathSync(f.at('mod')), pack = realpathSync(f.at('packs/secret-pack'));
  return { ...f, mod, pack, mc: f.core.minecraft };
};
const run = (f: ReturnType<typeof setup>, id: string, name: string, args: object = {}) => f.mc.runTool(id, name, args);
const code = (value: any) => value.ok ? 'ok' : value.denied.code;

for (const order of ['root first', 'link first'] as const) test(`PAL-002: the strictest permission wins, ${order}`, { skip: skipWithoutHelper }, async t => {
  const f = setup(t), session = f.session(f.mod), parent = realpathSync(f.at('packs'));
  const root = () => f.core.workbench.roots.add(session.id, parent, { destinations: cloud }), link = () => f.mc.addLink({ sourceCwd: f.mod, targetPath: f.pack, policy: local });
  if (order === 'root first') { await root(); await link(); } else { await link(); await root(); }
  const denied: any = await run(f, session.id, 'mc_inspect_target', { path: f.pack });
  assert.equal(code(denied), 'DESTINATION_POLICY_BLOCKED');
  const text = JSON.stringify(denied); assert.ok(!text.includes('secret-pack') && !text.includes('Secret Name') && !text.includes(f.directory), text);
  assert.match(f.mc.denials.get(denied.denied.reference).detail, /secret-pack/); assert.throws(() => f.mc.denials.get('mcd-00000000'));
  // Reading the parent leaves the stricter folder out rather than reading through it.
  assert.equal(code(await run(f, session.id, 'mc_inspect_target', { path: parent })), 'ok');
});
test('PAL-002: a replaced link refuses even when a folder above it would allow the read', { skip: skipWithoutHelper }, async t => {
  const f = setup(t), session = f.session(f.mod); await f.core.workbench.roots.add(session.id, realpathSync(f.at('packs')), { destinations: cloud }); await f.mc.addLink({ sourceCwd: f.mod, targetPath: f.pack, policy: cloud });
  assert.equal(code(await run(f, session.id, 'mc_inspect_target', { path: f.pack })), 'ok');
  renameSync(f.pack, f.at('moved')); put(f.pack, { 'mods/.keep': '' }); assert.equal(code(await run(f, session.id, 'mc_inspect_target', { path: f.pack })), 'LINK_UNAVAILABLE');
});
test('PAL-002: a permission narrowed while a check runs discards its result', async t => {
  const f = setup(t), session = f.session(f.mod), link = await f.mc.addLink({ sourceCwd: f.mod, targetPath: f.pack, policy: cloud });
  const original = f.mc.worker.run.bind(f.mc.worker); (f.mc.worker as any).run = async (...args: any[]) => { const value = await (original as any)(...args); f.mc.setLinkPolicy(link.id, local); return value; };
  assert.equal(code(await run(f, session.id, 'mc_check_parity')), 'DESTINATION_POLICY_BLOCKED');
});
test('PAL-002: a target that was never approved, one that does not exist and a private folder answer alike', async t => {
  const f = setup(t), session = f.session(f.mod); put(f.at('other'), { 'a.txt': '' });
  const answers = await Promise.all([f.at('other'), f.at('nothing'), f.core.store.directory, '../packs'].map(path => run(f, session.id, 'mc_inspect_target', { path })));
  assert.deepEqual(answers.map(code), Array(4).fill('UNAUTHORIZED_TARGET')); assert.equal(new Set(answers.map((v: any) => v.denied.reason)).size, 1);
  assert.equal(code(await run(f, session.id, 'mc_inspect_target', { linkId: 'nope' })), 'UNAUTHORIZED_TARGET');
  symlinkSync(f.pack, f.at('mod/linked')); assert.equal(code(await run(f, session.id, 'mc_inspect_target', { path: f.at('mod/linked') })), 'UNAUTHORIZED_TARGET');
});

test('PAL-003: attached evidence is stored by reference and checked again at every send', async t => {
  const f = setup(t), session = f.session(f.mod, 'ollama'), link = await f.mc.addLink({ sourceCwd: f.mod, targetPath: f.pack, policy: local });
  const report = await f.mc.inspect('mc_check_parity', { modRoot: f.mod, linkId: link.id }, { cwd: f.mod });
  // No Ollama server confirms the model here, so where it runs is unknown and the attachment says it would be refused.
  const { ref, problem } = await f.mc.evidence.attach(session.id, f.mc.reports.get(report.reportId)!);
  assert.match(problem, /may only be processed/); assert.ok(!JSON.stringify(ref).includes(f.directory), 'the draft carries no path');
  const now = await f.mc.evidence.resolve(session, ref.id, 'local'); assert.match(now.text, /^<pal_mc_evidence>/); assert.match(now.text, /exact_match/); assert.deepEqual(now.policy, local);
  await assert.rejects(f.mc.evidence.resolve(session, ref.id, 'cloud'), /may only be processed/); await assert.rejects(f.mc.evidence.resolve(session, ref.id, 'remote'));
  const other = f.session(f.mod, 'ollama'); await assert.rejects(f.mc.evidence.resolve(other, ref.id, 'local'), /no longer kept/);
  f.mc.setLinkPolicy(link.id, server); assert.deepEqual((await f.mc.evidence.resolve(session, ref.id, 'remote')).policy, server); await assert.rejects(f.mc.evidence.resolve(session, ref.id, 'cloud'));
  await f.mc.removeLink(link.id); await assert.rejects(f.mc.evidence.resolve(session, ref.id, 'local'), /Evidence unavailable|no longer/);
});
test('PAL-003: a command-line session receives the attached evidence, and never a local-only one', async t => {
  const f = setup(t), session = f.session(f.mod, 'claude'), link = await f.mc.addLink({ sourceCwd: f.mod, targetPath: f.pack, policy: cloud });
  const report = await f.mc.inspect('mc_inspect_target', { linkId: link.id }, { cwd: f.mod }), { ref } = await f.mc.evidence.attach(session.id, f.mc.reports.get(report.reportId)!);
  const send = () => f.core.send({ id: session.id, clientId: 'c', text: 'What is this?', references: [ref] }); await send();
  const sent = f.sent.at(-1)!; assert.match(JSON.stringify(sent), /pal_mc_evidence/);
  f.core.store.saveSession({ ...f.core.store.session(session.id), status: 'idle' }); f.mc.setLinkPolicy(link.id, local); await assert.rejects(send(), /may only be processed/); assert.equal(f.sent.length, 1);
});

test('PAL-063: Git state survives spaces, non-ASCII names, renames, unborn branches and linked worktrees', async t => {
  assert.deepEqual(parseStatus('## main...origin/main\0 M a b.txt\0R  new name.txt\0old name.txt\0?? ü.txt\0').entries.map(v => [v.from, v.path]), [[undefined, 'a b.txt'], ['old name.txt', 'new name.txt'], [undefined, 'ü.txt']]);
  const f = setup(t), git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd }), state = (path: string) => gitState(f.core.workbench.execution, realpathSync(path), AbortSignal.timeout(20_000));
  const repo = f.at('git repo'); put(repo, { 'a.txt': '1' }); git(repo, 'init', '-q', '-b', 'trunk');
  const unborn = await state(repo); if (unborn.note) return t.skip(`Git isolation is unavailable here: ${unborn.note}`);
  assert.deepEqual([unborn.branch, unborn.dirty], ['trunk', true]);
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'one'); assert.equal((await state(repo)).dirty, false);
  git(repo, 'worktree', 'add', '-q', '-b', 'side', f.at('work tree')); put(f.at('work tree'), { 'ü ä.txt': 'x' });
  const linked = await state(f.at('work tree')); assert.deepEqual([linked.branch, linked.dirty, linked.files], ['side', true, ['ü ä.txt']]);
  const none = await state(f.mod); assert.equal(none.dirty, null, 'no repository is unknown, not clean');
});

test('PAL-051: choosing a target is a decision that edits do not change', async t => {
  const f = setup(t), session = f.session(f.mod); put(f.at('packs/second'), { 'minecraftinstance.json': instance('Second', '1.20.1', 'forge-47.3.0'), 'mods/.keep': '' });
  const first = await f.mc.addLink({ sourceCwd: f.mod, targetPath: f.pack, policy: cloud }); assert.equal(code(await run(f, session.id, 'mc_check_parity')), 'ok');
  const second = await f.mc.addLink({ sourceCwd: f.mod, targetPath: f.at('packs/second'), policy: cloud }); assert.equal(code(await run(f, session.id, 'mc_check_parity')), 'TARGET_SELECTION_REQUIRED');
  f.mc.selectLink(first.id); f.mc.setLinkPolicy(second.id, server); f.mc.setLinkPolicy(second.id, cloud);
  const chosen: any = await run(f, session.id, 'mc_check_parity'); assert.equal(chosen.payload.verdict, 'exact_match'); assert.deepEqual((await f.mc.listLinks(f.mod)).map(v => v.id), [first.id, second.id]);
});
test('PAL-050: a link follows neither a new project nor a new pack at an old path, and one pair is one link', async t => {
  const f = setup(t), links = await Promise.all(Array.from({ length: 8 }, () => f.mc.addLink({ sourceCwd: f.mod, targetPath: f.pack, policy: local })));
  assert.equal(new Set(links.map(v => v.id)).size, 1); assert.equal(f.mc.links.count(), 1);
  renameSync(f.mod, f.at('old-mod')); forgeProject(f.mod); assert.equal((await f.mc.listLinks(f.mod))[0].status, 'relink');
});
test('PAL-050: links from an earlier version keep working, and imprecise pins ask for a new link', async t => {
  const f = minecraftFixture(t), file = f.at('legacy/pal.sqlite'); mkdirSync(f.at('legacy')); void file;
  const db = f.core.store.db; const columns = (db.prepare('PRAGMA table_info(mc_links)').all() as any[]).map(v => v.name); for (const name of ['dev_id', 'ino_id', 'source_dev', 'source_ino', 'revision']) assert.ok(columns.includes(name), name);
  forgeProject(f.at('mod')); put(f.at('pack'), { 'mods/.keep': '' }); const link = await f.core.minecraft.addLink({ sourceCwd: f.at('mod'), targetPath: f.at('pack'), policy: local });
  db.prepare("UPDATE mc_links SET dev_id='',ino_id='' WHERE id=?").run(link.id); assert.equal((await f.core.minecraft.listLinks(f.at('mod')))[0].status, 'relink');
  await f.core.minecraft.addLink({ sourceCwd: f.at('mod'), targetPath: f.at('pack'), policy: local }); assert.equal((await f.core.minecraft.listLinks(f.at('mod')))[0].status, 'available');
});

test('PAL-019: derived data that could not be removed is remembered and removed later', async t => {
  const f = setup(t), link = await f.mc.addLink({ sourceCwd: f.mod, targetPath: f.pack, policy: local }); await f.mc.checkParity({ modRoot: f.mod, packRoot: f.pack });
  const purge = f.mc.worker.purge.bind(f.mc.worker); (f.mc.worker as any).purge = async () => { throw new Error('disk is busy'); };
  assert.equal(await f.mc.removeLink(link.id), true); assert.equal((await f.mc.listLinks(f.mod)).length, 0, 'access ends at once');
  const waiting = await f.mc.status(); assert.deepEqual(waiting.cleanup, { pending: 1, problem: 'disk is busy' });
  (f.mc.worker as any).purge = purge; assert.equal((await f.mc.status()).cleanup!.pending, 0);
  await f.mc.worker.destroy(false); const db = new DatabaseSync(f.mc.worker.indexPath, { readOnly: true }); assert.equal(Number((db.prepare('SELECT count(*) AS n FROM jar_cache WHERE path LIKE ?').get(f.pack + '%') as any).n), 0); db.close();
});

test('PAL-022: 300 artifacts fit the default budget and the rest can be paged', () => {
  const artifacts = Array.from({ length: 300 }, (_, i) => ({ path: `/x/${'p'.repeat(40)}/${i}.jar`, fileName: `ü-${i}.jar`, sha256: 'a'.repeat(64), modIds: ['m' + i] }));
  const reports = new Reports(), report = reports.add('mc_check_parity', 'duplicate', { verdict: 'duplicate_mod_id', summary: 'x', installedArtifacts: artifacts, notes: ['why it is uncertain'] }, []);
  const shown = projectReport(report, MC_TOOL_DEFAULT_MAX_BYTES); assert.ok(Buffer.byteLength(fenceMinecraftEvidence(shown)) <= MC_TOOL_DEFAULT_MAX_BYTES);
  assert.ok(shown.truncated); assert.ok(shown.omissions.some((v: any) => v.field === 'installedArtifacts' && v.total === 300)); assert.deepEqual(shown.notes, ['why it is uncertain']); assert.deepEqual(projectReport(report, MC_TOOL_DEFAULT_MAX_BYTES), shown);
  for (const nasty of [{ a: Array(5000).fill('</pal_mc_evidence>') }, Object.fromEntries(Array.from({ length: 4000 }, (_, i) => ['k'.repeat(200) + i, { x: i }]))]) { const value = projectReport(reports.add('x', 'y', nasty, []), MC_TOOL_DEFAULT_MAX_BYTES), text = fenceMinecraftEvidence(value); assert.ok(Buffer.byteLength(text) <= MC_TOOL_DEFAULT_MAX_BYTES); assert.equal(text.split('</pal_mc_evidence>').length, 2); }
});
test('PAL-022: a report page is authorized again', async t => {
  const f = setup(t), session = f.session(f.mod), link = await f.mc.addLink({ sourceCwd: f.mod, targetPath: f.pack, policy: cloud }), first: any = await run(f, session.id, 'mc_check_parity');
  const page = () => run(f, session.id, 'mc_report_page', { reportId: first.reportId, field: 'installedArtifacts' });
  const ok: any = await page(); assert.equal(ok.payload.total, 1); f.mc.setLinkPolicy(link.id, local); assert.equal(code(await page()), 'DESTINATION_POLICY_BLOCKED');
  await f.mc.removeLink(link.id); await assert.rejects(page(), /no longer kept/);
});

test('PAL-061: only known operations exist, with one schema everywhere', async t => {
  const f = setup(t), session = f.session(f.mod);
  for (const name of ['mc_nope', '__proto__', 'constructor', '']) await assert.rejects(run(f, session.id, name), (error: any) => error.code === 'UNKNOWN_OPERATION');
  await assert.rejects(run(f, session.id, 'mc_inspect_target', { path: f.mod, extra: 1 }), (error: any) => error.code === 'INVALID_ARGUMENTS');
  assert.deepEqual(mcpMinecraftToolDefinitions.map(v => v.name).sort(), [...minecraftTools.keys(), 'mc_report_page', 'mc_gradle_run'].map(v => v.replace('_', '.')).sort());
  for (const tool of minecraftTools.values()) assert.ok(f.core.workbench.registry.has(tool.name), tool.name);
});

test('PAL-043: listing sessions probes a project once, and turning recognition off leaves links working', async t => {
  const f = setup(t); for (let i = 0; i < 50; i++) f.session(f.mod); for (let i = 0; i < 4; i++) for (const session of f.core.store.sessions()) f.mc.isMinecraftSessionSync(session.cwd);
  assert.ok(f.mc.probes <= 2, String(f.mc.probes));
  f.core.settings.minecraft = { ...f.core.settings.minecraft!, autoDetect: false }; assert.equal(f.mc.isMinecraftSessionSync(f.mod), false);
  await f.mc.addLink({ sourceCwd: f.mod, targetPath: f.pack, policy: local }); assert.equal(f.mc.isMinecraftSessionSync(f.mod), true);
});

test('PAL-017: secrets in evidence are removed, ordinary text stays', () => {
  const token = 'ghp_' + 'a1B2'.repeat(9);
  for (const text of [`https://user:${token}@github.com/x/y.git`, `--accessToken ${token}`, `Authorization: Bearer ${token}`]) assert.ok(!redactText(text, 500).includes(token), text);
  assert.ok(!redactRemote(`https://user:${token}@github.com/x/y.git`).includes(token)); assert.match(redactText('mixin example.mixins.json failed at com.example.Thing', 200), /com\.example\.Thing/);
});
