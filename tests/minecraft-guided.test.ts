/** MC-09: the five starting questions. Each says yes only where everything was shown, and keeps the reports it rests on. */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { askInstalled, type StepRunner } from '../broker/minecraft/guided.ts';
import { projectInputs } from '../broker/minecraft/gradle.ts';
import { ConfinedRoot, scopeOf } from '../broker/minecraft/reader.ts';
import type { AnalysisReport } from '../broker/minecraft/types.ts';
import { forgeJar, forgeProject, instance, jar, minecraftFixture, modsToml, put } from './fixtures/minecraft-project.ts';
import { profile, server, slow } from './fixtures/spark-profile.ts';
import { call, skipWithoutHelper, workbenchFixture } from './fixtures/workbench.ts';

const questions = ['mc_ask_installed', 'mc_ask_port', 'mc_ask_quest', 'mc_ask_failure', 'mc_ask_release'];
const rows = (report: AnalysisReport, id: string) => report.tables.find(item => item.id === id)?.rows || [], steps = (report: AnalysisReport) => (report.data!.steps as { tool: string; reportId: string; verdict: string }[]);
const line = (time: string, text: string, level = 'INFO', from = 'main') => `[${time}] [${from}/${level}] [net.minecraftforge.fml.loading.LoadingModList/LOADING]: ${text}\n`, start = '[12:00:00] [main/INFO] [cpw.mods.modlauncher.Launcher/MODLAUNCHER]: ModLauncher running: args [--fml.forgeVersion, 47.3.0, --fml.mcVersion, 1.20.1]\n';
function fixture(t: TestContext) {
  const f = minecraftFixture(t), mod = f.at('my mod'), pack = f.at('My Pack'); forgeProject(mod, 'example'); put(pack, { 'minecraftinstance.json': instance('My Pack', '1.20.1', 'forge-47.3.0'), 'mods/.keep': '' });
  const ask = async (name: string, args: Record<string, unknown> = {}) => await f.core.minecraft.inspect(name, args, { cwd: mod }) as unknown as AnalysisReport & { reportId: string };
  return { ...f, mod, pack, ask, log: (text: string) => { put(pack, { 'logs/latest.log': start + text }); const later = Date.now() / 1000 + 5; utimesSync(join(pack, 'logs/latest.log'), later, later); } };
}

test('MC-09: the questions are listed for every client, but not offered by default, and each has a small form', async t => {
  const f = fixture(t), listed = f.core.minecraft.catalog().filter(item => item.group === 'Questions'); assert.deepEqual(listed.map(item => item.name), questions);
  for (const item of listed) { assert.equal(item.core, false); assert.match(item.title, /\?$/); assert.ok(Object.keys((item.input as any).properties).length <= 12, item.name); }
  assert.deepEqual(f.core.minecraft.catalog().filter(item => item.core).map(item => item.name), ['mc_inspect_target', 'mc_check_parity', 'mc_resolve_resource'], 'the three quick tools stay first');
});

test('MC-09: “is my fix installed” goes from not built to loaded, with one next check at a time', async t => {
  const f = fixture(t), args = { packRoot: f.pack }, built = join(f.mod, 'build/libs/example-1.0.0.jar'), one = async () => { const report = await f.ask('mc_ask_installed', args); assert.equal(report.next.length, 1, report.next.join(' | ')); return report; };
  assert.equal((await one()).verdict, 'not_built'); forgeJar(built, 'example'); const missing = await one(); assert.equal(missing.verdict, 'no'); assert.match(missing.next[0], /Put example-1.0.0.jar into the mods folder of My Pack/);
  forgeJar(join(f.pack, 'mods/example-1.0.0.jar'), 'example', '1.0.0', { 'a.txt': 'an older build' }); assert.match((await one()).findings[0].title, /another build of example/);
  forgeJar(join(f.pack, 'mods/example-1.0.0.jar'), 'example'); const unproven = await one(); assert.equal(unproven.verdict, 'unproven'); assert.equal(unproven.data!.positive, false); assert.match(unproven.summary, /not established that this build contains the fix/);
  const root = await ConfinedRoot.open(await scopeOf(f.mod)), { digest } = await projectInputs(root, {}).finally(() => root.close()), sha = unproven.findings[0].evidence[0].digest!, facts = (sourceDigest: string) => { f.core.minecraft.builds.facts = () => [{ artifactSha256: sha, sourceDigest, currentDigest: digest, at: Date.now() }]; };
  facts('0'.repeat(64)); const old = await one(); assert.equal(old.verdict, 'no'); assert.match(old.summary, /source changed after/); facts(digest);
  assert.equal((await one()).verdict, 'not_started_yet'); f.log(line('12:00:01', 'Found valid mod file example-1.0.0.jar with {example} mods - versions {1.0.0}')); const yes = await one();
  assert.equal(yes.verdict, 'installed_and_loaded', yes.summary); assert.equal(yes.data!.positive, true); assert.match(yes.next[0], /not about whether the fix works/);
  // The full report stays in PAL and can be opened from the answer.
  const [step] = steps(yes); assert.equal(step.tool, 'mc_check_parity'); assert.equal(f.core.minecraft.reports.get(step.reportId)!.payload.verdict, 'exact_match');
  assert.deepEqual((yes.data!.observed as any).targets, [{ role: 'mod', label: 'my mod' }, { role: 'pack', label: 'My Pack' }]);
});

test('MC-09: an answer about another mod is never a yes', async t => {
  const f = fixture(t), targets = Object.fromEntries(await Promise.all([['mod', f.mod], ['pack', f.pack]].map(async ([role, path]) => [role, { scope: await scopeOf(path) } as any]))), yes = { result: 'yes', reason: '' }, file = (root: string, id: string) => ({ path: `${root}/mods/${id}.jar`, fileName: id + '.jar', size: 1, mtimeMs: 1, sha256: 'a'.repeat(64), modIds: [id], version: '1', loader: 'forge', module: ':' });
  const run = (modId: string, installed: string): StepRunner => async () => ({ title: '', reportId: 'mcr-x', payload: { verdict: 'exact_match', summary: 'Exact match', confidence: 'verified', modId, notes: [], checks: { installedMatchesBuild: yes, buildMatchesSource: yes, testedHashMatches: yes, launchLoaded: yes }, builtArtifacts: [file(f.mod, modId)], installedArtifacts: [file(f.pack, installed)] } });
  assert.equal((await askInstalled(run('example', 'example'), targets, { modId: 'Example' })).verdict, 'installed_and_loaded');
  for (const [matched, installed] of [['other', 'other'], ['example', 'other']]) { const report = await askInstalled(run(matched, installed), targets, { modId: 'example' }); assert.equal(report.verdict, 'other_mod'); assert.equal(report.data!.positive, false); assert.match(report.summary, /^No answer for example: .*belong to other/); }
  assert.equal((await askInstalled(run('example', 'example'), targets, { modId: 'example', module: ':neoforge' })).verdict, 'other_mod');
  const real = await f.ask('mc_ask_installed', { packRoot: f.pack, modId: 'something_else' }); assert.equal(real.data!.positive, false);
});

test('MC-09: the port question ranks what has no match and never says that both behave the same', async t => {
  const f = fixture(t), needs = (id: string, mandatory: string) => `[[dependencies.chores]]\nmodId="${id}"\n${mandatory}\nversionRange="[1,)"\nordering="NONE"\nside="BOTH"\n`, java = (loader: string, more = '') => `package dev.chores;\nimport net.${loader === 'forge' ? 'minecraftforge' : 'neoforged.neoforge'}.registries.DeferredRegister;\npublic class Chores {\n  public static final DeferredRegister<Item> ITEMS = DeferredRegister.create(Registries.ITEM, "chores");\n  static final Object BROOM = ITEMS.register("broom", () -> new Item(new Item.Properties()));\n  ${more}\n}\n`;
  const root = f.at('two editions'), ask = async () => await f.ask('mc_ask_port', { modRoot: root }); put(root, { 'settings.gradle': "include 'forge', 'neoforge'\n",
    'forge/build.gradle': "plugins { id 'net.minecraftforge.gradle' }\n", 'forge/gradle.properties': 'minecraft_version=1.20.1\nforge_version=47.4.10\n', 'forge/src/main/resources/META-INF/mods.toml': modsToml('chores', '1.0.0', needs('jei', 'mandatory=false') + needs('gecko', 'mandatory=true')), 'forge/src/main/java/dev/chores/Chores.java': java('forge', 'static final Object BUCKET = ITEMS.register("old_bucket", () -> new Item(new Item.Properties()));'),
    'neoforge/build.gradle': "plugins { id 'net.neoforged.moddev' version '2.0.78' }\n", 'neoforge/gradle.properties': 'minecraft_version=1.21.1\nneo_version=21.1.148\n', 'neoforge/src/main/resources/META-INF/neoforge.mods.toml': modsToml('chores', '1.0.0', needs('jei', 'type="optional"')), 'neoforge/src/main/java/dev/chores/Chores.java': java('neoforge') });
  const report = await ask(); assert.equal(report.data!.proven, false); assert.ok(rows(report, 'unmatched').some(row => /old_bucket/.test(row[2])), report.summary); assert.deepEqual(rows(report, 'needs').map(row => [row[0], row[3]]), [['gecko', 'only here'], ['jei', 'both']]);
  assert.ok(report.findings.some(item => item.rule === 'dependency-one-sided' && item.severity === 'warning')); assert.equal(rows(report, 'verification')[0][0], 'Start'); assert.match(report.limitations.join(' '), /never that two editions behave the same/); assert.ok(report.next.some(text => /mc_gradle_run/.test(text)));
  assert.deepEqual(steps(report).map(step => step.tool), ['mc_port_review', 'mc_module_map', 'mc_module_map']);
  put(root, { 'forge/src/main/java/dev/chores/Chores.java': java('forge'), 'forge/src/main/resources/META-INF/mods.toml': modsToml('chores', '1.0.0', needs('jei', 'mandatory=false')) }); const equal = await ask(); assert.equal(equal.data!.unmatched, 0); assert.match(equal.summary, /has to be shown by running both/); assert.doesNotMatch(equal.verdict + equal.summary, /same_|identical|equivalent/);
});

const id = (n: number) => n.toString(16).toUpperCase().padStart(16, '0');
const chapter = (quests: { id: number; title: string; deps?: number[]; task?: string; reward?: string }[]) => `{ id: "${id(0xF0)}", filename: "a", title: "Chapter", quests: [${quests.map(quest => `\n{ id: "${id(quest.id)}", title: "${quest.title}"${quest.deps ? `, dependencies: [${quest.deps.map(dep => `"${id(dep)}"`).join(', ')}]` : ''},\ntasks: [{ id: "${id(quest.id + 0x100)}", ${quest.task ? `type: "item", item: "${quest.task}"` : 'type: "checkmark"'} }], rewards: [${quest.reward ? `{ id: "${id(quest.id + 0x200)}", type: "item", item: "${quest.reward}" }` : ''}] }`).join('')}\n] }`;
test('MC-09: a blocked quest names the missing prerequisite, one smallest correction with its place, and what stays open', async t => {
  const f = fixture(t), shapeless = (out: string, ...from: string[]) => ({ type: 'minecraft:crafting_shapeless', ingredients: from.map(item => ({ item })), result: { item: out } }), model = (name: string) => ({ [`assets/gear/models/item/${name}.json`]: {} });
  forgeJar(join(f.pack, 'mods/gear.jar'), 'gear', '1.0.0', { ...model('cog'), ...model('key'), ...model('idle'), ...model('a'), ...model('b'), 'data/gear/recipes/cog.json': shapeless('gear:cog', 'minecraft:stick'), 'data/gear/recipes/a.json': shapeless('gear:a', 'gear:b'), 'data/gear/recipes/b.json': shapeless('gear:b', 'gear:a') });
  put(f.pack, { 'kubejs/server_scripts/a.js': "ServerEvents.recipes(event => {\n  event.remove({ output: 'gear:cog' })\n})\n", 'kubejs/assets/pack/lang/en_us.json': { 'pack.cog': 'Make a &6Cog' },
    'config/ftbquests/quests/chapters/a.snbt': chapter([{ id: 1, title: '{pack.cog}', task: 'gear:cog' }, { id: 2, title: 'After', deps: [1] }, { id: 3, title: 'Give key', deps: [4], reward: 'gear:key' }, { id: 4, title: 'Open door', task: 'gear:key' }, { id: 5, title: 'Typo', task: 'gear:cgo' }, { id: 6, title: 'Free' }, { id: 7, title: 'Loop', task: 'gear:a' }, { id: 8, title: 'One', deps: [9] }, { id: 9, title: 'Two', deps: [8] }]) });
  const ask = async (quest: string, more = {}) => await f.ask('mc_ask_quest', { targetRoot: f.pack, quest, ...more }), fix = (report: AnalysisReport) => (report.data!.corrections as { change: string; path?: string; line?: number; open: string }[])[0];
  const after = await ask('After'); assert.equal(after.verdict, 'blocked'); assert.deepEqual(rows(after, 'missing').map(row => row[1]), ['Make a Cog'], 'titles read as players see them'); assert.match(fix(after).change, /Keep one recipe for gear:cog/); assert.deepEqual([fix(after).path, fix(after).line], ['kubejs/server_scripts/a.js', 2]); assert.match(fix(after).open, /on purpose/); assert.match(after.next[0], /a\.js:2/);
  assert.equal((await ask('make a cog')).verdict, 'blocked'); assert.equal((await ask('#')).verdict, 'not_a_quest');
  assert.match(fix(await ask('Typo')).change, /an item that exists in place of gear:cgo/); assert.match(fix(await ask(id(4))).change, /Open door|gear:key/); assert.match(fix(await ask('One')).change, /Take one prerequisite out of the circle/);
  const loop = await ask('Loop'); assert.equal(loop.verdict, 'no_known_way', 'two recipes of a mod that need each other are not proof'); assert.ok(loop.findings.every(item => item.severity !== 'error'));
  const fine = await ask('Free'); assert.equal(fine.verdict, 'completable'); assert.match(fine.summary, /1 task can only be checked in the game/); assert.equal((await ask('gear:cog')).verdict, 'not_a_quest'); assert.equal((await ask('Nothing like this')).data!.positive, false);
  // The proposed correction can be tried before anything is written.
  assert.equal((await ask('After', { draft: [{ path: 'kubejs/server_scripts/a.js', content: '' }] })).verdict, 'completable');
});

test('MC-09: a crash gives one controlled retest; a slow run needs its own profile, and says when it is another run’s', async t => {
  const f = fixture(t), report = (what: string) => `---- Minecraft Crash Report ----\n\nTime: 2026-12-24 12:00:30\nDescription: ${what}\n\njava.lang.IllegalStateException: bad gear\n\tat com.slow.Brain.think(Brain.java:12) ~[slowmod-1.0.jar%23100!/:1.0]\n\n-- System Details --\nDetails:\n\tMinecraft Version: 1.20.1\n`;
  jar(join(f.pack, 'mods/slowmod-1.0.jar'), { 'META-INF/mods.toml': modsToml('slowmod', '1.0'), 'com/slow/Brain.class': 'x' }); put(f.pack, { 'crash-reports/crash-2026-12-24_12.00.30-server.txt': report('Ticking entity') });
  const crash = await f.ask('mc_ask_failure', { targetRoot: f.pack }); assert.ok(['cause_found', 'cause_unclear'].includes(crash.verdict), crash.verdict); assert.equal(rows(crash, 'retest').filter(row => row[0] === 'Change only').length, 1); assert.equal(rows(crash, 'retest').find(row => row[0] === 'Change only')![1], crash.data!.factor); assert.deepEqual(steps(crash).map(step => step.tool), ['mc_triage_run'], 'a crash does not need a profile');
  const g = fixture(t); g.log(line('12:00:01', 'Found valid mod file slowmod-1.0.jar with {slowmod} mods - versions {1.0}') + line('12:00:09', 'Done (3.1s)! For help, type "help"', 'INFO', 'Server thread')); const none = await g.ask('mc_ask_failure', { targetRoot: g.pack }); assert.equal(none.verdict, 'nothing_found'); assert.match(none.limitations.join(' '), /No Spark profile is saved/); assert.equal(none.data!.factor, null);
  await assert.rejects(g.ask('mc_ask_failure', { targetRoot: g.pack, profile: 'config/spark/missing.sparkprofile' }), 'a profile that was asked for must be there');
  put(g.pack, { 'config/spark/slow.sparkprofile': profile({ mspt: [70, 90, 140] }, [server(8000)], slow) }); const slowly = await g.ask('mc_ask_failure', { targetRoot: g.pack }); assert.equal(slowly.verdict, 'slow'); assert.equal(slowly.data!.profile, 'config/spark/slow.sparkprofile'); assert.match(String(slowly.data!.factor), /slowmod/); assert.match(slowly.limitations.join(' '), /from another run|not established that the profile/);
  assert.deepEqual(steps(slowly).map(step => step.tool), ['mc_triage_run', 'mc_compare_profiles']); assert.doesNotMatch(JSON.stringify(slowly), /SecretPlayer|hunter2/);
});

test('MC-09: “what can I ship” answers per edition and changes nothing', async t => {
  const f = fixture(t), before = () => readdirSync(f.mod, { recursive: true, encoding: 'utf8' }).sort().map(name => name + statSync(join(f.mod, name)).mtimeMs).join(); const state = before(), blocked = await f.ask('mc_ask_release'); assert.equal(blocked.verdict, 'blocked'); assert.match(blocked.summary, /^Blocked: forge/); assert.equal(before(), state);
  forgeJar(join(f.mod, 'build/libs/example-1.0.0.jar'), 'example'); const open = await f.ask('mc_ask_release'), [edition] = open.data!.editions as any[]; assert.equal(edition.state, 'open points', open.summary); assert.equal(edition.file, 'example-1.0.0.jar'); assert.equal(open.data!.published, false); assert.match(open.next.at(-1)!, /Publishing starts only there/);
  assert.deepEqual(steps(open).map(step => step.tool), ['mc_release_review']);
});

test('MC-09: a question runs under the conversation’s permissions, and its kept steps do too', async t => {
  const f = fixture(t); forgeJar(join(f.mod, 'build/libs/example-1.0.0.jar'), 'example'); const session = f.session(f.mod), run = async (name: string, args: unknown) => await f.core.minecraft.runTool(session.id, name, args) as any;
  assert.equal((await run('mc_ask_installed', { packRoot: f.pack })).ok, false, 'an unlinked instance is not read'); const link = await f.core.minecraft.addLink({ sourceCwd: f.mod, targetPath: f.pack, policy: { remote: true, cloud: true } });
  const answer = await run('mc_ask_installed', { linkId: link.id }); assert.equal(answer.ok, true); const step = answer.payload.data.steps[0].reportId; assert.equal((await run('mc_report_page', { reportId: step, field: 'builtArtifacts' })).ok, true); await f.core.minecraft.removeLink(link.id); await assert.rejects(run('mc_report_page', { reportId: step, field: 'builtArtifacts' }), /no longer kept/);
});

test('MC-09: a recipe pins the question, its inputs and its targets, and the run is held to them', { skip: skipWithoutHelper }, async t => {
  const f = await workbenchFixture(t, [() => call('mc_ask_installed', { modId: 'other' }), () => call('mc_ask_installed', {}), () => ({ content: 'Done.' })], { contextWindow: 32768 }), mc = f.core.minecraft, at = (name: string) => join(f.directory, name), signal = new AbortController().signal;
  forgeProject(f.project, 'example'); forgeJar(join(f.project, 'build/libs/example-1.0.0.jar'), 'example'); for (const name of ['My Pack', 'Other Pack']) put(at(name), { 'minecraftinstance.json': instance(name, '1.20.1', 'forge-47.3.0'), 'mods/.keep': '' }); mc.isMinecraftSessionSync(f.project);
  const { session, root } = await f.session({ write: false }, { model: 'text-tools:latest' }), policy = { remote: true, cloud: false }, prepare = async (inputs: Record<string, unknown> = {}) => await f.core.rpc('recipes.prepare', { sessionId: session.id, recipeId: 'mc-ask-installed', inputs });
  await assert.rejects(prepare(), /Link the Minecraft instance/); const link = await mc.addLink({ sourceCwd: f.project, targetPath: at('My Pack'), policy }), second = await mc.addLink({ sourceCwd: f.project, targetPath: at('Other Pack'), policy });
  await assert.rejects(prepare(), /Several linked instances fit: My Pack, Other Pack/); await assert.rejects(prepare({ instanceLink: '/etc' }), /not linked to this project/); assert.equal((await prepare({ instanceLink: 'my pack' })).minecraft.links[0].id, link.id);
  mc.selectLink(link.id); const preview = await prepare({ modId: 'example' }); assert.equal(preview.minecraft.links[0].id, link.id); assert.deepEqual(preview.minecraft.args, { modId: 'example' });
  for (const part of ['Target:', 'Allowed effects:', 'Evidence:', 'Uncertainty:', 'Conflicting evidence:', 'Stop:', 'Permission digest', 'this computer and your own servers', '"My Pack"']) assert.ok(preview.prompt.includes(part), part); assert.ok(!preview.prompt.includes(f.directory), 'no folder path goes into the prompt');
  const draft = async () => { const made = await prepare({ modId: 'example', instanceLink: link.id }), id = (await f.core.rpc('recipes.createDraft', { previewToken: made.token, reviewed: true })).session.id as string; if (!f.core.workbench.roots.list(id).length) await f.core.workbench.roots.add(id, root.path, root.policy); return { id, prompt: made.prompt as string }; };
  const run = await draft(), later = await draft(), direct = async (name: string, args: unknown) => await mc.runTool(run.id, name, args, signal) as any;
  // Choosing another pack afterwards does not move a run that was already reviewed.
  mc.selectLink(second.id); await f.core.send({ id: run.id, text: run.prompt }); await f.finished(run.id); assert.equal(f.requests.length, 3, f.core.store.session(run.id).error || '');
  assert.ok(f.requests[0].tools!.some((tool: any) => tool.function.name === 'mc_ask_installed'), 'the question is offered from the first request'); assert.match(JSON.stringify(f.requests[1].messages.at(-1)), /reviewed with modId/); const got = JSON.stringify(f.requests[2].messages.at(-1)); assert.match(got, /My Pack/); assert.doesNotMatch(got, /Other Pack/); assert.match(got, /not installed in My Pack/);
  await assert.rejects(direct('mc_ask_installed', { linkId: second.id }), /reviewed with linkId/); assert.equal((await direct('mc_inspect_target', { path: at('Other Pack') })).denied.code, 'UNAUTHORIZED_TARGET'); assert.equal((await direct('mc_inspect_target', { path: at('My Pack') })).ok, true);
  mc.setLinkPolicy(link.id, { remote: true, cloud: true }); assert.equal((await direct('mc_ask_installed', {})).denied.code, 'ACCESS_CHANGED'); await assert.rejects(f.core.send({ id: later.id, text: later.prompt }), /or where it may be processed, changed since .* Prepare and review it again/);
});

test('MC-09: the command palette opens analyses that exist, under the names they have in the pane', t => {
  const f = fixture(t), listed = new Map(f.core.minecraft.catalog().map(item => [item.name, item.title])), palette = readFileSync(new URL('../qml/CommandPalette.qml', import.meta.url), 'utf8');
  const entries = [...palette.matchAll(/title:"([^"]+)"[^\n]*value:"(mc_[a-z_]+)"/g)].map(([, title, name]) => ({ title, name })); assert.deepEqual(entries.map(item => item.name).slice(0, 5), questions);
  const titles = new Map<string, string>(listed); for (const { title, name } of entries) { assert.ok(titles.has(name), name); if (questions.includes(name)) assert.equal(title, titles.get(name)); }
});
