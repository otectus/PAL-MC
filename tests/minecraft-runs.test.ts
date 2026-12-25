/** MC-06: a linked instance whose runs are checked as they end. The game here is a small process that holds the log open. */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { heldOpen } from '../broker/minecraft/runs.ts';
import { instance, minecraftFixture, put } from './fixtures/minecraft-project.ts';

const until = async (check: () => unknown, what: string, ms = 15_000) => { const end = Date.now() + ms; while (!(await check())) { if (Date.now() > end) throw new Error('timed out: ' + what); await new Promise(r => setTimeout(r, 20)); } };
const failed = (id: string) => `[24Dec2026 10:00:00.100] [main/INFO] [cpw.mods.modlauncher.Launcher/MODLAUNCHER]: ModLauncher running: args [--launchTarget, forgeclient, --fml.forgeVersion, 47.3.0, --fml.mcVersion, 1.20.1]
[24Dec2026 10:00:03.100] [main/ERROR] [net.minecraftforge.fml.loading.ModSorter/LOADING]: Missing or unsupported mandatory dependencies:
\tMod ID: '${id}', Requested by: 'runic', Expected range: '[1.0,)', Actual version: '[MISSING]'
`;
/** Writes the log as a game would and keeps it open until told to stop. */
function game(t: TestContext, log: string, text: string) {
  const child = spawn(process.execPath, ['-e', 'const fs=require("fs");const f=fs.openSync(process.argv[1],"w");fs.writeSync(f,process.argv[2]);process.stdout.write("up");process.stdin.resume();process.stdin.on("end",()=>process.exit())', log, text], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => { child.kill(); }); return { up: new Promise(resolve => child.stdout!.once('data', resolve)), stop: () => new Promise(resolve => { child.once('exit', resolve); child.stdin!.end(); }) };
}
async function linked(t: TestContext) {
  const f = await minecraftFixture(t), pack = f.at('My Pack'), project = f.at('mod'); put(project, { 'readme.txt': 'x' });
  put(pack, { 'minecraftinstance.json': instance('My Pack', '1.20.1', 'forge-47.3.0'), 'mods/.keep': '', 'logs/latest.log': failed('older') });
  const link = await f.core.rpc('mc.link.add', { sourceCwd: project, targetPath: pack }), notices: any[] = []; f.core.on('notice', (notice: any) => { if (notice.kind === 'minecraft_run') notices.push(notice); });
  Object.assign(f.core.minecraft.runs.timing, { quietMs: 60, runningMs: 40, longestMs: 80 });
  return { ...f, pack, project, link, notices, log: join(pack, 'logs/latest.log'), view: () => f.core.minecraft.runs.view()[0], choose: (on: boolean) => f.core.rpc('mc.link.checkRuns', { id: link.id, on }) };
}

test('MC-06 nothing is watched until chosen; then a run is read once when its game has stopped, and nothing is attached', async t => {
  const f = await linked(t), session = await f.session(f.project); writeFileSync(f.log, failed('before')); await new Promise(r => setTimeout(r, 200)); assert.deepEqual(f.core.minecraft.runs.view(), []);
  await f.choose(true); await until(() => f.view()?.state === 'waiting', 'watching'); await new Promise(r => setTimeout(r, 200)); assert.equal(f.view().last, null, 'a run that ended before is not reported');
  const run = game(t, f.log, failed('guards')); await run.up; await until(() => f.view().state === 'running', 'running'); assert.equal(await heldOpen(f.log), true);
  await new Promise(r => setTimeout(r, 300)); assert.equal(f.notices.length, 0, 'the game still runs'); await run.stop();
  await until(() => f.view().last, 'the check'); const { last } = f.view(); assert.equal(last!.problem, ''); assert.match(last!.summary, /guards/); assert.equal(f.notices.length, 1); assert.match(f.notices[0].text, /^My Pack: /);
  const report = await f.core.rpc('mc.report', { reportId: last!.reportId, cwd: f.project }); assert.equal(report.operation, 'mc_triage_run'); assert.ok(report.findings.length);
  await new Promise(r => setTimeout(r, 300)); assert.equal(f.notices.length, 1); assert.equal(f.sent.length, 0); assert.equal(f.core.store.db.prepare('SELECT count(*) AS n FROM messages WHERE session_id=?').get(session.id)!.n, 0);
  // The next start rotates the log, as the game does.
  renameSync(f.log, join(f.pack, 'logs/2026-12-24-1.log')); const next = game(t, f.log, failed('curios')); await next.up; await next.stop(); await until(() => /curios/.test(f.view().last?.summary || ''), 'the second run'); assert.equal(f.notices.length, 2);
});

test('MC-06 a game already running is read when it stops, and turning the choice, the tools or the link off ends it', async t => {
  const f = await linked(t), run = game(t, f.log, failed('guards')); await run.up; await f.choose(true); await until(() => f.view()?.state === 'running', 'running'); await run.stop(); await until(() => f.view().last, 'the check');
  await f.core.rpc('settings.update', { minecraft: { enabled: false } }); assert.deepEqual(f.core.minecraft.runs.view(), []); await f.core.rpc('settings.update', { minecraft: { enabled: true } }); assert.equal(f.core.minecraft.runs.view().length, 1, 'the choice is kept');
  await f.choose(false); assert.deepEqual(f.core.minecraft.runs.view(), []); writeFileSync(f.log, failed('later')); await new Promise(r => setTimeout(r, 250)); assert.equal(f.notices.length, 1);
  await f.choose(true); await f.core.rpc('mc.link.remove', { id: f.link.id }); assert.deepEqual(f.core.minecraft.runs.view(), []); assert.deepEqual(f.core.store.get('mcRunWatch', null), []);
});

test('MC-06 what cannot be watched is said: no logs folder yet, one that leads elsewhere, and a target that is no instance', async t => {
  const f = await linked(t); rmSync(join(f.pack, 'logs'), { recursive: true }); await f.choose(true); await until(() => f.view()?.state === 'unavailable', 'unavailable'); assert.match(f.view().reason, /no logs folder/); await f.choose(false);
  const away = f.at('away'); mkdirSync(away); symlinkSync(away, join(f.pack, 'logs')); await f.choose(true); assert.equal(f.view().state, 'unavailable'); assert.match(f.view().reason, /leads out/); await f.choose(false); assert.ok(existsSync(away));
  const other = f.at('other mod'); put(other, { 'src/main/resources/META-INF/mods.toml': 'modLoader="javafml"\nloaderVersion="[47,)"\nlicense="MIT"\n[[mods]]\nmodId="other"\nversion="1"\n', 'build.gradle': '' });
  const project = await f.core.rpc('mc.link.add', { sourceCwd: f.project, targetPath: other }); await assert.rejects(f.core.rpc('mc.link.checkRuns', { id: project.id, on: true }), /installed instance/);
});
