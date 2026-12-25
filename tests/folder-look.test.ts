// PAL-060: what a command changed is told as far as it was seen, and no further.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isolation } from '../broker/execution/runner.ts';
import { compareLooks, lookAt, lookLimits, walkOrder } from '../broker/workspace/look.ts';
import { editedAfter, checklist } from '../broker/output-contracts.ts';
import { skipWithoutHelper, workbenchFixture } from './fixtures/workbench.ts';

const opts = { skip: skipWithoutHelper };
async function folder(t: any) { const f = await workbenchFixture(t), { session, root } = await f.session({ write: true, execute: true }), at = (path: string) => join(f.project, path), look = (more = {}) => lookAt(f.core.workbench.roots.handle(f.core.workbench.roots.get(session.id, root.id)), undefined, { ...lookLimits, ...more }); return { f, session, root: f.core.workbench.roots.get(session.id, root.id), at, look }; }
const told = (before: any, after: any, limits?: any) => { const found = compareLooks(before, after, limits); return { ...found, list: found.changes.map(item => `${item.kind}${item.verified ? '' : '?'} ${item.path}`) }; };

test('PAL-060 created, changed and deleted files, and a change that keeps size and time', opts, async t => {
  const { at, look } = await folder(t); await mkdir(at('src')); for (const name of ['src/a', 'src/b', 'src/c', 'src/same']) await writeFile(at(name), 'one'); const before = await look(), time = await stat(at('src/a'));
  await writeFile(at('src/a'), 'two'); await utimes(at('src/a'), time.atime, time.mtime); await writeFile(at('src/b'), 'longer'); await rm(at('src/c')); await writeFile(at('src/new'), ''); await utimes(at('src/same'), new Date(), new Date());
  const found = told(before, await look()); assert.deepEqual(found.list, ['modified src/a', 'modified src/b', 'deleted src/c', 'created src/new'], 'a file only touched is not changed'); assert.equal(found.coverage, 'whole'); assert.match(found.note, /Every file was compared/);
  // Without a digest a change of time alone is told apart.
  const small = { digestBytes: 0 }, plain = await look(small); await writeFile(at('src/a'), 'six'); assert.deepEqual(told(plain, await look(small)).list, ['modified? src/a']); assert.match(told(plain, await look(small)).note, /too large to compare/);
});

test('PAL-060 a look that failed says that nothing is known, not that everything came or went', opts, async t => {
  const { at, look, f } = await folder(t); await writeFile(at('a'), 'a'); const before = await look(); await rename(f.project, f.project + '-away'); const failed = await look(); await rename(f.project + '-away', f.project);
  assert.equal(failed.stopped, 'failed'); for (const [pair, when] of [[[before, failed], /after the command/], [[failed, before], /before the command/]] as const) { const found = told(pair[0], pair[1]); assert.deepEqual(found.list, []); assert.equal(found.coverage, 'none'); assert.match(found.note, when); }
});

test('PAL-060 a tree that grows past the limit, or a folder that cannot be read, invents no change', opts, async t => {
  const { at, look } = await folder(t); for (const name of ['a', 'm', 'z']) { await mkdir(at(name)); for (let i = 0; i < 10; i++) await writeFile(at(`${name}/f${i}`), 'x'); } const limits = { entries: 40 };
  const before = await look(limits); assert.equal(before.stopped, ''); for (let i = 0; i < 15; i++) await writeFile(at(`b${i}`), 'new'); await writeFile(at('a/f0'), 'changed');
  const after = await look(limits), found = told(before, after, { ...lookLimits, ...limits }); assert.equal(after.stopped, 'entries'); assert.equal(found.coverage, 'part'); assert.match(found.note, /first 40 files/);
  assert.equal(found.list.filter(line => line.startsWith('created b')).length, 15); assert.ok(found.list.includes('modified a/f0')); assert.ok(!found.list.some(line => line.startsWith('deleted')), found.list.join('\n')); assert.ok(found.uncompared > 0);
  if (process.getuid?.() !== 0) { const whole = await look(); await chmod(at('z'), 0); t.after(() => chmod(at('z'), 0o700).catch(() => {})); const shut = told(whole, await look()); assert.deepEqual(shut.list, []); assert.match(shut.note, /1 folder could not be read/); assert.equal(shut.uncompared, 10); }
  const deep = 'd/'.repeat(14); await mkdir(at(deep), { recursive: true }); await writeFile(at(deep + 'x'), ''); await writeFile(at('zz'), ''); const seen = await look(); assert.equal(seen.stopped, ''); assert.equal(seen.deeper, 1); assert.ok(seen.files.has('zz'), 'one deep folder does not end the look');
  assert.deepEqual(['b', 'a/z', 'a-b', 'a', 'a/b/c'].sort(walkOrder), ['a', 'a/b/c', 'a/z', 'a-b', 'b']);
});

test('PAL-060 an unverified change does not leave an earlier check counted as passed', () => {
  const required = [{ scriptId: 's', label: 'Tests' }] as any, run = { id: 'x', kind: 'broker-observed', name: 'script.run', args: { id: 's', definition: 1 }, exitCode: 0, paths: [], observedAt: 1000, verification: 'reviewed-check', label: 'Tests' } as any, ask = (source?: string) => checklist(required, [run], [], () => ({ definitionDigest: '1', label: 'Tests' }), String, { observable: true, ...(source ? { last: { at: 60_000, source } } : {}) });
  assert.equal(ask().gate, 'passed'); assert.equal(ask('workspace').rows[0].reason, 'files changed after this check'); assert.equal(ask('unverified').rows[0].reason, 'files may have changed after this check'); assert.equal(ask('unverified').gate, 'incomplete'); assert.ok(editedAfter({ observable: true, last: { at: 60_000, source: 'unverified' } }, 1000));
});

const status = await isolation();
test('PAL-060 a real command lists 200 changed files and says how many more there are', { skip: skipWithoutHelper || (status.available ? false : status.problem) }, async t => {
  const { f, session, root, at } = await folder(t); await writeFile(at('old'), 'x');
  const done = await f.core.workbench.execution.command(session.id, root, { argv: ['/bin/sh', '-c', 'rm old; for i in $(seq 201); do echo $i > file$i; done'], origin: 'user' }), d = done.details as any;
  assert.equal(done.state, 'completed', JSON.stringify(done.error)); assert.equal(d.changedFiles.length, 200); assert.equal(d.changesOmitted, 2); assert.deepEqual(d.changeCounts, { created: 201, modified: 0, deleted: 1 }); assert.equal(d.changeCoverage, 'whole');
  assert.equal(f.core.workflows.editEvidence(f.project).last?.source, 'workspace');
  const quiet = (await f.core.workbench.execution.command(session.id, root, { argv: ['/bin/true'], origin: 'user' })).details as any; assert.deepEqual(quiet.changedFiles, []); assert.equal(quiet.changesOmitted, undefined);
});
