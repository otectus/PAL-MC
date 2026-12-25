/** MC-03: planning a Gradle run without starting anything, running it isolated on a copy, and the receipt it leaves. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { isolation } from '../broker/execution/runner.ts';
import { Builds } from '../broker/minecraft/builds.ts';
import { redactText } from '../broker/minecraft/redact.ts';
import type { AnalysisReport, ParityReport } from '../broker/minecraft/types.ts';
import { instance, jar, minecraftFixture, modsToml, put } from './fixtures/minecraft-project.ts';

const url = 'https://services.gradle.org/distributions/gradle-8.8-bin.zip', confined = (await isolation()).available;
const skip = confined ? false : 'Bubblewrap cannot create a sandbox here';
/** Stands in for Gradle: prints what Gradle prints and writes where a build writes, so the boundary itself is tested. */
const stand = `#!/bin/bash
for task; do :; done
echo "> Task $task"
case "$task" in
  :build|build) mkdir -p build/libs build/test-results/test src/generated/resources/data; cp made.jar build/libs/example-1.0.0.jar; cp made.jar build/libs/example-1.0.0-sources.jar
    echo '<testsuite name="a" tests="3" skipped="1" failures="1" errors="0"><testcase name="adds()" classname="a.B"><failure message="expected &lt;1&gt;"/></testcase></testsuite>' > build/test-results/test/TEST-a.xml
    echo '{"new":1}' > src/generated/resources/data/new.json; echo '{"value":2}' > src/generated/resources/data/old.json; echo done; echo "> Task :test NO-SOURCE"; echo; echo "BUILD SUCCESSFUL in 1s";;
  :fail) echo "$PWD/src/main/java/a/A.java:3: error: incompatible types: String cannot be converted to int"; echo; echo "FAILURE: Build failed with an exception."; echo; echo "* What went wrong:"; echo "Execution failed for task ':compileJava'."; echo; echo "BUILD FAILED in 1s"; exit 1;;
  :missing) echo "* What went wrong:"; echo "> No cached version of com.example:lib:1.2 available for offline mode."; echo; echo "BUILD FAILED in 1s"; exit 1;;
  :fetch) echo "* What went wrong:"; echo "> java.net.UnknownHostException: files.example.org"; echo; echo "BUILD FAILED in 1s"; exit 1;;
  :idle) echo "> Task :idle SKIPPED"; echo "BUILD SUCCESSFUL in 1s";;
  :runServer) echo "You need to agree to the EULA in order to run the server."; echo "BUILD SUCCESSFUL in 1s";;
  :quiet) echo nothing more;;
  :hang) bash -c 'exec -a pal-orphan-canary sleep 300' & sleep 300;;
  :look) env; echo "home:"; ls -A "$HOME"; echo changed > "$GRADLE_USER_HOME/caches/marker" && echo wrote-cache; cat "$GRADLE_USER_HOME/gradle.properties"; ls -A; (exec 3<>/dev/tcp/1.1.1.1/53) 2>/dev/null && echo reached; echo "BUILD SUCCESSFUL in 1s";;
esac
`;
function build(t: TestContext, name = 'my mod') {
  const f = minecraftFixture(t), root = f.at(name), home = f.at('gradle home'), java = f.at('java'), folder = join(home, 'wrapper/dists/gradle-8.8-bin', BigInt('0x' + createHash('md5').update(url).digest('hex')).toString(36));
  put(home, { 'gradle.properties': 'secretToken=canary-in-gradle-home\n', 'caches/marker': 'mine' }); put(folder, { 'gradle-8.8-bin.zip.ok': '', 'gradle-8.8/bin/gradle': stand }); chmodSync(join(folder, 'gradle-8.8/bin/gradle'), 0o755);
  put(java, { 'jdk-17/release': 'JAVA_VERSION="17.0.12"\n', 'jdk-17/bin/javac': '' }); f.core.minecraft.builds.places = { gradle: home, java: [java] };
  jar(join(root, 'made.jar'), { 'META-INF/mods.toml': modsToml('example', '1.0.0') });
  put(root, { 'settings.gradle': '', 'build.gradle': "plugins { id 'net.minecraftforge.gradle' }\njava.toolchain.languageVersion = JavaLanguageVersion.of(17)\nminecraft { runs { client { }\n server { }\n gameTestServer { }\n data { } } }\ntasks.register('checkLang') { }\n", 'gradle.properties': 'minecraft_version=1.20.1\nmod_id=example\n', 'gradle/wrapper/gradle-wrapper.properties': `distributionUrl=${url.replace(':', '\\:')}\n`, 'gradle/wrapper/gradle-wrapper.jar': 'x',
    'src/main/java/a/A.java': 'package a; class A {}', 'src/main/resources/META-INF/mods.toml': modsToml('example'), 'src/generated/resources/data/old.json': '{"value":1}\n', 'run/saves/w/level.dat': 'x', 'extra/world/level.dat': 'x', '.env': 'KEY=canary-in-env-file', '.git/config': '[core]',
    '.claude/worktrees/x/A.java': 'x', 'other/checkout/.git': 'gitdir: /somewhere/.git/worktrees/checkout\n', 'other/checkout/B.java': 'x', 'libs/part/.git': 'gitdir: ../../.git/modules/part\n', 'libs/part/C.java': 'x' });
  const session = f.session(root), { builds } = f.core.minecraft, { operations } = f.core.workbench;
  const finish = async (id: string) => { for (;;) { const operation = operations.get(id); if (['completed', 'failed', 'cancelled', 'interrupted', 'unknown'].includes(operation.state)) return operation; await new Promise(resolve => setTimeout(resolve, 15)); } };
  const run = async (tasks: string[], more = {}) => { const plan = await builds.preview(root, { tasks, ...more }), { operationId } = await builds.start(session.id, plan.digest), operation = await finish(operationId); return { plan, operation, receipt: builds.list(realpathSync(root))[0] }; };
  return { ...f, root, home, folder, java, session, builds, operations, finish, run };
}
const tree = (root: string) => readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => { const path = join(entry.parentPath, entry.name); return `${path} ${statSync(path).mtimeMs} ${readFileSync(path).toString('base64').slice(0, 200)}`; }).sort();

test('MC-03: planning lists tasks with their source and never starts the project', async t => {
  const f = build(t); writeFileSync(join(f.root, 'gradlew'), '#!/bin/sh\ntouch ran\n', { mode: 0o755 }); const before = tree(f.root);
  const report = await f.core.minecraft.inspect('mc_gradle_plan', { modRoot: f.root }) as unknown as AnalysisReport, tasks = new Map(report.tables.find(item => item.id === 'tasks')!.rows.map(row => [row[0], row]));
  assert.deepEqual([...tasks].map(([path, row]) => [path, row[1], row[2]]).sort(), [[':build', 'build', 'likely'], [':checkLang', 'other', 'declared'], [':runClient', 'client', 'declared'], [':runData', 'datagen', 'declared'], [':runGameTestServer', 'gametest', 'declared'], [':runServer', 'server', 'declared']]);
  assert.equal(tasks.get(':runData')![3], 'build.gradle:6'); assert.equal(tasks.get(':runClient')![5], 'needs a display'); assert.ok(report.findings.some(item => item.rule === 'wrapper-checksum-missing')); assert.ok(report.limitations.some(text => /execute the project/.test(text)));
  assert.deepEqual(tree(f.root), before);
});

test('MC-03: a request that cannot run is refused before anything starts', { skip }, async t => {
  const f = build(t); await assert.rejects(f.builds.preview(f.root, { tasks: [':runClient'] }), /needs a display/); await assert.rejects(f.builds.preview(f.root, { tasks: ['--init-script=x'] }), /Options are set apart/); await assert.rejects(f.builds.preview(f.root, { tasks: ['build'], properties: { apiToken: 'x' } }), /passwords/);
  writeFileSync(join(f.root, 'gradle.properties'), 'minecraft_version=1.21.1\njava_version=25\n'); writeFileSync(join(f.root, 'build.gradle'), "plugins { id 'java' }\njava.toolchain.languageVersion = JavaLanguageVersion.of(25)\n"); await assert.rejects(f.builds.preview(f.root, { tasks: ['build'] }), (error: any) => error.code === 'jdk_missing' && /needs Java 25.*Installed: 17/.test(error.message));
});

test('MC-03: a run works on a copy, keeps private data out and leaves a receipt that parity trusts until the source changes', { skip }, async t => {
  const f = build(t), before = tree(f.root), { plan, operation, receipt } = await f.run([':build']);
  assert.equal(operation.state, 'completed', JSON.stringify(operation.error)); assert.equal(receipt.state, 'passed'); assert.equal(plan.network, false); assert.ok(plan.argv.includes('--offline')); assert.match(Builds.review(plan), /my mod/); assert.equal(plan.java.label, 'jdk-17 (user)');
  assert.deepEqual(tree(f.root), before, 'the project itself is not changed'); assert.equal(readFileSync(join(f.home, 'caches/marker'), 'utf8'), 'mine');
  assert.deepEqual(receipt.artifacts.map(item => [item.fileName, item.auxiliary, item.modIds]).sort(), [['example-1.0.0-sources.jar', true, ['example']], ['example-1.0.0.jar', false, ['example']]]);
  assert.deepEqual(receipt.tests && { ...receipt.tests, failures: receipt.tests.failures.map(item => [item.name, item.text]) }, { suites: 1, tests: 3, failed: 1, skipped: 1, failures: [['a.B.adds()', 'expected <1>']] });
  assert.deepEqual(receipt.changed.map(item => [item.path, item.change]).sort(), [['src/generated/resources/data/new.json', 'added'], ['src/generated/resources/data/old.json', 'changed']]);
  for (const name of ['run/', '.git/', '.claude/', 'extra/world/ (a world)', 'other/checkout/ (another checkout)']) assert.ok(receipt.excluded.includes(name), name); assert.ok(!receipt.excluded.some(name => name.startsWith('libs/'))); assert.ok(receipt.skipped.some(item => item.path === '.env')); assert.equal(readdirSync(f.at('state/minecraft-builds')).some(name => name.startsWith('work-')), false);
  // The same bytes in an instance: the file is the build, and the build is this source.
  const pack = f.at('pack'); put(pack, { 'minecraftinstance.json': instance('P', '1.20.1', 'forge-47.4.10') }); put(join(pack, 'mods'), { 'example.jar': readFileSync(join(f.root, 'made.jar')) }); put(join(f.root, 'build/libs'), { 'example-1.0.0.jar': readFileSync(join(f.root, 'made.jar')) });
  const parity = async () => (await f.core.minecraft.checkParity({ modRoot: f.root, packRoot: pack }) as ParityReport).checks!.buildMatchesSource;
  const fresh = await parity(); assert.equal(fresh.result, 'yes', JSON.stringify(fresh)); assert.match(JSON.stringify(fresh), /1 failed/); writeFileSync(join(f.root, 'src/main/java/a/A.java'), 'package a; class A { int edited; }'); assert.notEqual((await parity()).result, 'yes');
  const report = await f.core.minecraft.inspect('mc_gradle_plan', { modRoot: f.root }) as unknown as AnalysisReport; assert.match(JSON.stringify(report.tables.find(item => item.id === 'runs')!.rows[0]), /changed since/);
});

test('MC-03: a folder brought back into the copy is not reported as removed', { skip }, async t => {
  const f = build(t); put(f.root, { 'run/config/a.toml': 'a=1' }); const { receipt } = await f.run([':build'], { include: ['run'] });
  assert.equal(receipt.state, 'passed'); assert.ok(!receipt.excluded.includes('run/')); assert.ok(receipt.excluded.some(name => /run\/saves\/w.*world/.test(name) || name === 'run/saves/')); assert.deepEqual(receipt.changed.filter(item => item.change === 'removed'), []);
});

test('MC-03: the run sees no home folder, no account, no inherited secret and no network', { skip }, async t => {
  process.env.PAL_TEST_SECRET_TOKEN = 'canary-inherited'; t.after(() => { delete process.env.PAL_TEST_SECRET_TOKEN; });
  const f = build(t), { receipt, operation } = await f.run([':look']), everything = JSON.stringify([receipt, operation]);
  assert.equal(receipt.state, 'passed', receipt.output); assert.match(receipt.output, /wrote-cache/, 'the probe itself ran'); assert.doesNotMatch(everything, /canary/); assert.doesNotMatch(receipt.output, /reached|^\.env$|\.ssh/m); assert.equal(readFileSync(join(f.home, 'caches/marker'), 'utf8'), 'mine', 'the user’s Gradle cache is only read');
});

test('MC-03: outcomes are told apart', { skip }, async t => {
  const f = build(t), states: Record<string, string> = {};
  for (const task of [':fail', ':missing', ':fetch', ':idle', ':runServer', ':quiet']) {
    const { receipt, operation } = await f.run([task]); states[task] = `${receipt.state} ${operation.state}`;
    if (task === ':fail') { assert.deepEqual(receipt.diagnostics, [{ severity: 'error', path: 'src/main/java/a/A.java', line: 3, text: 'incompatible types: String cannot be converted to int' }]); assert.match(receipt.summary, /A\.java:3/); }
    if (task === ':missing') { assert.deepEqual(receipt.missing, ['com.example:lib:1.2']); assert.match(receipt.summary, /not in the Gradle cache/); }
    if (task === ':fetch') assert.match(receipt.summary, /files\.example\.org.*no network access/);
  }
  assert.deepEqual(states, { ':fail': 'failed failed', ':missing': 'missing_dependency failed', ':fetch': 'missing_dependency failed', ':idle': 'skipped completed', ':runServer': 'needs_eula failed', ':quiet': 'unconfirmed unknown' });
});

test('MC-03: a changed distribution is refused, and a missing one is never fetched on its own', { skip }, async t => {
  const f = build(t), wrapper = join(f.root, 'gradle/wrapper/gradle-wrapper.properties'), text = readFileSync(wrapper, 'utf8'), zip = join(f.folder, 'gradle-8.8-bin.zip'); writeFileSync(zip, 'the distribution');
  writeFileSync(wrapper, text + `distributionSha256Sum=${createHash('sha256').update('the distribution').digest('hex')}\n`); assert.equal((await f.builds.preview(f.root, { tasks: ['build'] })).gradle.checksum, 'matches');
  writeFileSync(zip, 'something else'); await assert.rejects(f.builds.preview(f.root, { tasks: ['build'] }), (error: any) => error.code === 'checksum_mismatch'); assert.equal((await f.core.minecraft.inspect('mc_gradle_plan', { modRoot: f.root }) as any).verdict, 'blocked');
  writeFileSync(wrapper, text.replace('8.8', '8.9')); await assert.rejects(f.builds.preview(f.root, { tasks: ['build'] }), (error: any) => error.code === 'distribution_missing'); await assert.rejects(f.builds.preview(f.root, { tasks: ['build'], network: true }), /no checksum/);
});

test('MC-03: stopping a run ends what it started, and nothing it wrote is kept', { skip }, async t => {
  const f = build(t), plan = await f.builds.preview(f.root, { tasks: [':hang'] }), { operationId } = await f.builds.start(f.session.id, plan.digest), running = () => { try { return execFileSync('pgrep', ['-f', '^pal-orphan-canary'], { encoding: 'utf8' }).trim(); } catch { return ''; } };
  for (let i = 0; i < 300 && !running(); i++) await new Promise(resolve => setTimeout(resolve, 20)); assert.ok(running()); await f.core.rpc('operations.cancel', { id: operationId, sessionId: f.session.id });
  const operation = await f.finish(operationId); assert.equal(operation.state, 'cancelled'); for (let i = 0; i < 50 && running(); i++) await new Promise(resolve => setTimeout(resolve, 20)); assert.equal(running(), '');
  await f.builds.stop(); assert.deepEqual(readdirSync(f.at('state/minecraft-builds')).filter(name => name.startsWith('work-')), []); assert.deepEqual(f.builds.list(realpathSync(f.root)).map(item => [item.state, item.artifacts.length]), [['cancelled', 0]]);
});

test('MC-03: two runs of one project do not write into each other', { skip }, async t => {
  const f = build(t), plans = [await f.builds.preview(f.root, { tasks: [':build'] }), await f.builds.preview(f.root, { tasks: ['build'] })], ids = await Promise.all(plans.map(plan => f.builds.start(f.session.id, plan.digest))), operations = await Promise.all(ids.map(item => f.finish(item.operationId)));
  assert.deepEqual(operations.map(item => item.state), ['completed', 'completed']); const receipts = f.builds.list(realpathSync(f.root)); assert.equal(new Set(receipts.map(item => item.id)).size, 2); assert.deepEqual(receipts[0]!.artifacts, receipts[1]!.artifacts); assert.equal(existsSync(join(f.root, 'build')), false);
});

test('MC-03: a conversation’s run waits for a review that no standing permission answers, and a changed computer ends it', { skip }, async t => {
  const f = build(t); f.core.tokens.set('t', f.session.id);
  const ask = async (choice: string, meanwhile = () => {}) => {
    const pending = f.core.rpc('mcp.call', { token: 't', name: 'mc.gradle_run', args: { tasks: [':build'], purpose: 'check the fix' } }) as Promise<any>; pending.catch(() => {});
    let approval: any; for (let i = 0; i < 500 && !approval; i++) { approval = [...f.core.approvals.values()][0]?.value; await new Promise(resolve => setTimeout(resolve, 10)); }
    if (!approval) return await pending; assert.equal(approval.kind, 'execution'); assert.match(approval.detail, /disposable copy/); meanwhile(); await f.core.rpc('approval.answer', { id: approval.id, choice }); return await pending;
  };
  assert.equal((await ask('deny')).status, 'declined'); assert.equal(f.builds.list(realpathSync(f.root)).length, 0);
  await assert.rejects(ask('allow', () => writeFileSync(join(f.java, 'jdk-17/release'), 'JAVA_VERSION="21.0.1"\n')), /Java 17/); writeFileSync(join(f.java, 'jdk-17/release'), 'JAVA_VERSION="17.0.12"\n');
  const result = await ask('allow'); assert.equal(result.state, 'passed'); assert.match(result.reportId, /^mcr-/); assert.ok(!JSON.stringify(result).includes(f.directory));
});

test('MC-03: generated files and a built JAR reach real folders only as change sets to review', { skip }, async t => {
  const f = build(t), { receipt } = await f.run([':build']), pack = f.at('test instance'); await assert.rejects(f.builds.propose(f.session.id, receipt.id, { kind: 'generated' }), (error: any) => error.code === 'no_root');
  const add = async (path: string) => (await f.core.workbench.roots.add(f.session.id, path, { write: true, organize: true })).id; await add(f.root);
  const { set } = await f.builds.propose(f.session.id, receipt.id, { kind: 'generated' }); assert.equal(set.status, 'pending'); assert.equal(readFileSync(join(f.root, 'src/generated/resources/data/old.json'), 'utf8'), '{"value":1}\n'); assert.deepEqual(f.core.workbench.changes.operations(set.id).filter(item => item.operation.kind !== 'mkdir').map(item => [item.operation.kind, item.operation.path]).sort(), [['create_text', 'src/generated/resources/data/new.json'], ['patch_text', 'src/generated/resources/data/old.json']]);
  mkdirSync(join(pack, 'mods'), { recursive: true }); jar(join(pack, 'mods/example-0.9.jar'), { 'META-INF/mods.toml': modsToml('example', '0.9') }); const rootId = await add(pack), main = receipt.artifacts.find(item => !item.auxiliary)!;
  const install = await f.builds.propose(f.session.id, receipt.id, { kind: 'jar', sha256: main.sha256, rootId }); assert.deepEqual(f.core.workbench.changes.operations(install.set.id).map(item => [item.operation.kind, item.operation.path]), [['trash', 'mods/example-0.9.jar'], ['export', 'mods/example-1.0.0.jar']]); assert.equal(existsSync(join(pack, 'mods/example-1.0.0.jar')), false);
  writeFileSync(join(f.root, 'src/main/java/a/A.java'), 'package a; class A { int later; }'); await assert.rejects(f.builds.propose(f.session.id, receipt.id, { kind: 'generated' }), (error: any) => error.code === 'STALE_RECEIPT');
});

const real = join(homedir(), '.gradle/wrapper/dists/gradle-8.8-bin/dl7vupf4psengwqhwktix4v1/gradle-8.8/bin/gradle');
test('MC-03: a real Gradle compiles the copy and reports a compiler error', { skip: skip || (existsSync(real) && existsSync('/usr/lib/jvm/java-17-openjdk') ? false : 'Gradle 8.8 and Java 17 are not on this computer') }, async t => {
  const f = build(t, 'real mod'); f.builds.places = { gradle: join(homedir(), '.gradle'), java: ['/usr/lib/jvm'] }; writeFileSync(join(f.root, 'build.gradle'), "plugins { id 'java' }\nversion = '1.0.0'\nbase.archivesName = 'example'\njava.toolchain.languageVersion = JavaLanguageVersion.of(17)\n");
  const good = await f.run([':build']); assert.equal(good.receipt.state, 'passed', good.receipt.summary + good.receipt.output); assert.deepEqual(good.receipt.artifacts.map(item => [item.fileName, item.modIds]), [['example-1.0.0.jar', ['example']]]); assert.ok(good.receipt.tasks.some(item => item.path === ':compileJava' && item.outcome === 'EXECUTED'));
  writeFileSync(join(f.root, 'src/main/java/a/A.java'), 'package a;\nclass A { int x = "s"; }\n'); const bad = await f.run([':compileJava']); assert.equal(bad.receipt.state, 'failed'); assert.deepEqual(bad.receipt.diagnostics.map(item => [item.path, item.line]), [['src/main/java/a/A.java', 2]]);
});

test('MC-03: forgetting everything also removes the shared cache, whose layer folders nobody may read', async t => {
  const f = minecraftFixture(t), folder = f.at('state', 'minecraft-builds'), locked = join(folder, 'cache/caches.work/work'); mkdirSync(locked, { recursive: true }); mkdirSync(join(folder, 'cache/caches/modules-2'), { recursive: true });
  t.after(() => { if (existsSync(locked)) chmodSync(locked, 0o700); }); writeFileSync(join(locked, '#1'), ''); chmodSync(locked, 0); // As the kernel leaves it after a run with network access.
  await f.core.minecraft.builds.clear(); assert.equal(existsSync(folder), false);
});

test('MC-03: hiding chat and the account leaves code, hints and packages in build output alone', () => {
  assert.equal(redactText('[12:00:00] [Server thread/INFO]: <Steve> meet me at the base'), '[12:00:00] [Server thread/INFO]: <player> [chat hidden]'); assert.equal(redactText('[Not Secure] <Steve> hello there'), '[Not Secure] <player> [chat hidden]');
  assert.equal(redactText('incompatible types: List<String> cannot be converted'), 'incompatible types: List<String> cannot be converted'); assert.equal(redactText('pass -PapiJar=<path> instead'), 'pass -PapiJar=<path> instead');
  const { username } = userInfo(); if (username.length < 4 || username === 'root') return;
  assert.equal(redactText(`at com.${username}.mod.A.run`), `at com.${username}.mod.A.run`); assert.equal(redactText(`java/com/${username}/A.java`), `java/com/${username}/A.java`); assert.ok(!redactText(`github.com/${username}/mod and /mnt/${username}/x and user ${username}`).includes(username));
});
