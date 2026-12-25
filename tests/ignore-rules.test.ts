// PAL-055: one .palignore means the same to everything in PAL that reads a project.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { Core } from '../broker/core.ts';
import { FilesystemMetadataCollector } from '../broker/graph-memory/adapters/workspace.ts';
import { ignoreFrom, ignoreLimits } from '../broker/ignore-rules.ts';
import { JarIndex } from '../broker/minecraft/index.ts';
import { runOperation } from '../broker/minecraft/operations.ts';
import { ConfinedRoot, ReadRefusal, scopeOf } from '../broker/minecraft/reader.ts';
import { Store } from '../broker/store.ts';
import { Files } from '../broker/telemetry/files.ts';
import { telemetryDefaults } from '../broker/telemetry/protocol.ts';
import { TelemetryState } from '../broker/telemetry/state.ts';
import { find, search } from '../broker/workspace/files.ts';
import { forgeProject, jar, modsToml } from './fixtures/minecraft-project.ts';
import { skipWithoutHelper, workbenchFixture } from './fixtures/workbench.ts';

const until = async (check: () => unknown, ms = 5000) => { const end = Date.now() + ms; while (!(await check())) { if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 10)); } };
const write = async (root: string, path: string, text: string) => { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), text); };
const rules = '# Never read\n*.secret.java\nprivate/\n/src/Top.java\n!keep.secret.java\n!private/\n';
const nested = '/Hidden.java\ndeep/\n';
/** Whether each file may be seen. The names after `src/nested` are counted from that folder. */
const tree: Record<string, boolean> = {
  'src/Seen.java': true, 'src/Top.java': false, 'src/other/Top.java': true, 'src/a.secret.java': false, 'src/keep.secret.java': false,
  'private/In.java': false, 'src/private/In.java': false, 'src/Hidden.java': true,
  'src/nested/Hidden.java': false, 'src/nested/more/Hidden.java': true, 'src/nested/deep/In.java': false, 'src/nested/Seen.java': true, 'src/deep/In.java': true,
};
const shown = Object.keys(tree).filter(path => tree[path]).sort();
const source = (path: string) => `public class C${path.replace(/\W/g, '_')} { String canary = "palignore-canary"; }\n`;
async function project(root: string) {
  await write(root, '.palignore', rules); await write(root, 'src/nested/.palignore', nested);
  for (const path of Object.keys(tree)) await write(root, path, source(path));
}
const ours = (paths: string[]) => [...new Set(paths)].filter(path => path in tree).sort();
async function folder(t: any) { const path = await realpath(await mkdtemp(join(tmpdir(), 'pal ignore-'))); t.after(async () => { await chmod(join(path, '.palignore'), 0o600).catch(() => {}); await rm(path, { recursive: true, force: true }); }); return path; }
async function code(t: any, cwd: string) {
  const state = await folder(t), core = new Core(new Store(state), () => ({ async send() {}, async interrupt() {}, async close() {} }) as any); t.after(() => core.close());
  core.credentials.update('openai', 'test-key'); const session = await core.create({ provider: 'openai', model: 'm', cwd, trusted: true, title: 'Ignore' } as any);
  await core.rpc('code.configure', { sessionId: session.id, enabled: true }); return Object.assign(core, { status: async () => await core.rpc('code.status', { sessionId: session.id }) as any });
}
async function confined(t: any, root: string) { const opened = await ConfinedRoot.open(await scopeOf(root)); t.after(() => opened.close()); return opened; }
async function listed(root: ConfinedRoot, at = ''): Promise<string[]> {
  const found: string[] = []; for (const entry of (await root.list(at)).entries) if (entry.kind === 'folder') found.push(...await listed(root, entry.path)); else found.push(entry.path); return found;
}
const refused = (code: string) => (error: any) => error instanceof ReadRefusal && error.code === code;

test('PAL-055 file search, by name, by words and by pattern, leaves out what .palignore names', { skip: skipWithoutHelper }, async t => {
  const f = await workbenchFixture(t); await project(f.project); const { session, root } = await f.session({}), at = f.core.workbench.roots.get(session.id, root.id);
  assert.deepEqual(ours((await find(at, '', '*.java')).matches.map((file: any) => file.path)), shown);
  for (const mode of ['literal', 'regex'] as const) assert.deepEqual(ours((await search(at, '', mode === 'regex' ? 'palignore-c[a]nary' : 'palignore-canary', { mode })).files.map((file: any) => file.path)), shown, mode);
});

test('PAL-055 the code index holds the same files, and forgets one as soon as a rule names it', async t => {
  const root = await folder(t); await project(root); const core = await code(t, root); await core.code.refresh(root);
  const files = () => ours([...core.code.index.files(root).keys()]); assert.deepEqual(files(), shown);
  await write(root, 'src/other/.palignore', 'Top.java\n'); (core.code as any).looked.clear(); await core.code.refresh(root); assert.deepEqual(files(), shown.filter(path => path !== 'src/other/Top.java'));
});

test('PAL-055 a Minecraft check lists and opens the same files, and says only how many were left out', async t => {
  const root = await folder(t); forgeProject(root); await project(root); const opened = await confined(t, root);
  assert.deepEqual(ours(await listed(opened)), shown); assert.ok(opened.leftOut > 0);
  for (const [path, visible] of Object.entries(tree)) if (visible) assert.match(await opened.text(path), /palignore-canary/); else await assert.rejects(opened.text(path), refused('ignored'), path);
  // A link is judged by what it leads to.
  await symlink(join(root, 'private/In.java'), join(root, 'src/Link.java')); await assert.rejects(opened.text('src/Link.java'), refused('ignored'));
  const index = new JarIndex(join(await folder(t), 'index.sqlite')); t.after(() => index.close());
  const told = JSON.stringify(await runOperation(index, 'moduleMap', { mod: await scopeOf(root) }, new AbortController().signal));
  assert.match(told, /\.palignore/); assert.doesNotMatch(told, /secret\.java|private\/|Top\.java/);
});

test('PAL-055 a Minecraft check still reads the logs it was asked about, and built and installed JARs', async t => {
  const root = await folder(t); await write(root, '.palignore', 'logs/\nbuild/\n*.jar\nmods/\n'); await write(root, 'logs/latest.log', 'a line'); const mod = { 'META-INF/mods.toml': modsToml('demo') };
  jar(join(root, 'build/libs/demo.jar'), mod); jar(join(root, 'mods/demo.jar'), mod); await write(root, 'mods/notes.txt', 'mine');
  const opened = await confined(t, root), jars = (name: string) => name.endsWith('.jar');
  assert.equal((await opened.inventory('build/libs', jars)).files.length, 1); assert.equal((await opened.inventory('mods', jars)).files.length, 1);
  await assert.rejects(opened.text('mods/notes.txt'), refused('ignored')); await assert.rejects(opened.text('logs/latest.log'), refused('ignored'));
  opened.ask('logs'); assert.equal(await opened.text('logs/latest.log'), 'a line'); await assert.rejects(opened.text('mods/notes.txt'), refused('ignored'));
});

test('PAL-055 observed files and activity follow the same rules, also when a rule changes', async t => {
  const root = await folder(t); await project(root); const met: string[] = [], edited: string[] = [];
  const collector = new FilesystemMetadataCollector({ approvedRoots: [root] }); t.after(() => collector.stop()); await collector.start(item => met.push(relative(root, String(item.properties.path))));
  const state = new TelemetryState({ ...telemetryDefaults, roots: [root] }), files = new Files(state); state.onEdit = (_owner, path) => edited.push(path); await files.start(); t.after(() => files.stop());
  const edit = async (last: string) => { met.length = edited.length = 0; for (const path of Object.keys(tree)) await writeFile(join(root, path), source(path) + '// again\n'); await write(root, last, 'x'); await until(() => met.includes(last) && edited.includes(last)); await new Promise(r => setTimeout(r, 300)); };
  await edit('src/last1.txt'); assert.deepEqual(ours(met), shown, 'observed files'); assert.deepEqual(ours(edited), shown, 'activity');
  await write(root, 'src/nested/.palignore', nested + 'more/\n'); await until(() => files.ignore(root, join(root, 'src/nested/more/Hidden.java')));
  await edit('src/last2.txt'); const fewer = shown.filter(path => path !== 'src/nested/more/Hidden.java'); assert.deepEqual(ours(met), fewer); assert.deepEqual(ours(edited), fewer);
  // Not even that an ignored folder went away is observed.
  met.length = 0; await rm(join(root, 'private'), { recursive: true }); await write(root, 'src/last3.txt', 'x'); await until(() => met.includes('src/last3.txt')); assert.ok(!met.some(path => path.startsWith('private')), met.join());
});

test('PAL-055 a .palignore that cannot be used as a whole leaves everything below it out, for every reader', async t => {
  const root = await folder(t); await project(root); const nestedToo = shown.filter(path => !path.startsWith('src/nested/')), big = 'x\n'.repeat(ignoreLimits.bytes);
  await writeFile(join(root, 'src/nested/.palignore'), big);
  const opened = await confined(t, root); assert.deepEqual(ours(await listed(opened)), nestedToo);
  const core = await code(t, root); await core.code.refresh(root); assert.deepEqual(ours([...core.code.index.files(root).keys()]), nestedToo);
  const files = new Files(new TelemetryState({ ...telemetryDefaults, roots: [root] })); t.after(() => files.stop()); await files.start(); assert.ok(files.ignore(root, join(root, 'src/nested/Seen.java'))); assert.ok(!files.ignore(root, join(root, 'src/Seen.java')));
  // At the top, and when it is a link: nothing of the project is read.
  await unlink(join(root, '.palignore')); await symlink(join(root, 'src/nested/.palignore'), join(root, '.palignore'));
  const links = ignoreFrom(root); assert.equal(await links.hides('src/Seen.java', false), true); assert.deepEqual([...links.unusable], ['']);
  const again = await confined(t, root); assert.deepEqual(ours(await listed(again).catch(() => [])), []);
  await assert.rejects(core.code.refresh(root), /\.palignore could not be read/); assert.equal(core.code.index.files(root).size, 0);
  assert.match(String((await core.status()).partial), /\.palignore could not be read/);
});
