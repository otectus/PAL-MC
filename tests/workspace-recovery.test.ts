/**
 * Change-set safety: PAL-001 (uncertain trash moves), PAL-030 (permission changes while queued), PAL-031
 * (physical locks), PAL-032 (world protection) and PAL-063 (Linux names). Lost helper replies are produced by a
 * wrapper around the real pal-workspacefs that performs the operation and then loses the acknowledgment.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Core } from '../broker/core.ts';
import { Store } from '../broker/store.ts';
import { resetHelperPath } from '../broker/workspace/fsclient.ts';
import { normalizePath, isInside } from '../broker/workspace/policy.ts';
import { PathLocks } from '../broker/workspace/locks.ts';
import { skipWithoutHelper, workbenchFixture, workspaceHelper } from './fixtures/workbench.ts';

const opts = { skip: skipWithoutHelper };
/** Installs a helper that runs `op` for real (or not at all) and then loses its reply in the given way. */
async function faultyHelper(t: any, directory: string, op: string, when: 'before' | 'after', reply = 'exit 9') {
  const real = workspaceHelper()!, script = join(directory, 'faulty-helper.sh');
  await writeFile(script, `#!/bin/bash\nif [ "$1" = "${op}" ] && [ -e "${directory}/armed" ]; then\n${when === 'after' ? `"${real}" "$@" >/dev/null\n` : ''}${reply}\nfi\nexec "${real}" "$@"\n`);
  await chmod(script, 0o755);
  process.env.PAL_WORKSPACEFS = script; resetHelperPath();
  t.after(() => { process.env.PAL_WORKSPACEFS = real; resetHelperPath(); });
  return { arm: () => writeFile(join(directory, 'armed'), ''), disarm: () => rm(join(directory, 'armed'), { force: true }) };
}
const trashReview = (f: any, sessionId: string, rootId: string, path: string) => f.core.rpc('changes.propose', { sessionId, operations: [{ kind: 'trash', rootId, path }] });

for (const kind of ['file', 'folder'] as const) for (const reply of ['exit 9', 'echo "{\\"ok\\":"', 'sleep 30']) {
  test(`PAL-001 a ${kind} whose trash move lost its reply (${reply}) stays recoverable`, opts, async t => {
    const f = await workbenchFixture(t);
    if (kind === 'file') await writeFile(join(f.project, 'item'), 'only copy\n');
    else { await mkdir(join(f.project, 'item/deep'), { recursive: true }); await writeFile(join(f.project, 'item/deep/a.txt'), 'only copy\n'); }
    const { session, root } = await f.session();
    const fault = await faultyHelper(t, f.directory, 'rename', 'after', reply);
    f.core.workbench.changes.renameTimeoutMs = 600;
    const review = await trashReview(f, session.id, root.id, 'item');
    await fault.arm();
    const outcome = await f.core.rpc('changes.apply', { id: review.id, digest: review.digest });
    await fault.disarm();
    const items = await f.core.rpc('changes.trash', { sessionId: session.id });
    assert.equal(items.length, 1, 'the trash record survives');
    const kept = join(f.state, 'workspace/trash', items[0].id, 'item', kind === 'file' ? '' : 'deep/a.txt').replace(/\/$/, '');
    assert.equal(await readFile(kept, 'utf8'), 'only copy\n', 'the moved copy is never deleted by cleanup');
    assert.equal(items[0].state, 'trashed', 'verified identity and content settle the lost reply');
    assert.equal(outcome.status, 'applied');
    const undo = await f.core.rpc('changes.undo', { id: review.id });
    assert.equal((await f.core.rpc('changes.apply', { id: undo.id, digest: undo.digest })).status, 'applied');
    assert.equal(await readFile(join(f.project, kind === 'file' ? 'item' : 'item/deep/a.txt'), 'utf8'), 'only copy\n');
  });
}

for (const [name, step, code, message] of [['the drive of the trash is full', 'copy', 'no-space', 'No space left for The copy'], ['the copy cannot be flushed', 'copy', 'io', 'The copy: Input/output error'], ['the original cannot be removed', 'unlink', 'denied', 'Permission denied']] as const) {
  test(`PAL-001 on another drive, when ${name}, the original stays`, opts, async t => {
    const f = await workbenchFixture(t); await writeFile(join(f.project, 'item'), 'only copy\n');
    const { session, root } = await f.session(), real = workspaceHelper()!, script = join(f.directory, 'other-drive.sh');
    // The trash is on another drive for this helper, and the named step is refused as the real one refuses it.
    await writeFile(script, `#!/bin/bash\nif [ "$1" = rename ]; then echo '{"ok":false,"code":"cross-device","message":"another filesystem"}'; exit 0; fi\nif [ "$1" = ${step} ]; then echo '{"ok":false,"code":"${code}","message":"${message}"}'; exit 0; fi\nexec "${real}" "$@"\n`);
    await chmod(script, 0o755); const review = await trashReview(f, session.id, root.id, 'item');
    process.env.PAL_WORKSPACEFS = script; resetHelperPath(); t.after(() => { process.env.PAL_WORKSPACEFS = real; resetHelperPath(); });
    const outcome = await f.core.rpc('changes.apply', { id: review.id, digest: review.digest }), items = await f.core.rpc('changes.trash', { sessionId: session.id });
    assert.equal(await readFile(join(f.project, 'item'), 'utf8'), 'only copy\n'); assert.notEqual(outcome.status, 'applied');
    if (step === 'copy') { assert.equal(outcome.results[0].outcome.state, 'failed'); assert.equal(outcome.results[0].outcome.code, code); assert.deepEqual(items, [], 'no record of a copy that does not exist'); return; }
    assert.equal(outcome.results[0].outcome.state, 'partial', JSON.stringify([outcome.results[0], items])); assert.equal(items[0].state, 'duplicate');
    assert.equal(await readFile(join(f.state, 'workspace/trash', items[0].id, 'item'), 'utf8'), 'only copy\n');
    await f.core.rpc('changes.purge', { sessionId: session.id, trashId: items[0].id, confirmed: true });
    assert.equal(await readFile(join(f.project, 'item'), 'utf8'), 'only copy\n', 'clearing the spare copy leaves the original');
  });
}

test('PAL-001 a reply lost before the move leaves the original and no purgeable record', opts, async t => {
  const f = await workbenchFixture(t);
  await writeFile(join(f.project, 'item'), 'only copy\n');
  const { session, root } = await f.session();
  const fault = await faultyHelper(t, f.directory, 'rename', 'before');
  const review = await trashReview(f, session.id, root.id, 'item');
  await fault.arm();
  const outcome = await f.core.rpc('changes.apply', { id: review.id, digest: review.digest });
  await fault.disarm();
  assert.equal(await readFile(join(f.project, 'item'), 'utf8'), 'only copy\n');
  assert.equal(outcome.status, 'failed'); assert.match(outcome.results[0].outcome.message, /still in place/);
  assert.deepEqual(await f.core.rpc('changes.trash', { sessionId: session.id }), []);
});

test('PAL-001 an unresolved record blocks purge, survives restart and is reconciled once', opts, async t => {
  const f = await workbenchFixture(t);
  await writeFile(join(f.project, 'item'), 'only copy\n');
  const { session, root } = await f.session();
  const review = await trashReview(f, session.id, root.id, 'item');
  assert.equal((await f.core.rpc('changes.apply', { id: review.id, digest: review.digest })).status, 'applied');
  const [item] = await f.core.rpc('changes.trash', { sessionId: session.id });
  // As if PAL stopped after the move but before the record said so, and something else changed the trashed copy.
  const record = join(f.state, 'workspace/trash', item.id + '.json'), copy = join(f.state, 'workspace/trash', item.id, 'item');
  await writeFile(record, JSON.stringify({ ...JSON.parse(await readFile(record, 'utf8')), state: 'trashing' }));
  await writeFile(copy, 'altered\n');
  await assert.rejects(f.core.rpc('changes.purge', { sessionId: session.id, trashId: item.id, confirmed: true }), /not confirmed/);
  assert.equal(await readFile(copy, 'utf8'), 'altered\n');
  await writeFile(copy, 'only copy\n');
  const store = f.core.store;
  store.db.prepare("UPDATE change_sets SET status='applying', data=json_set(data,'$.status','applying') WHERE id=?").run(review.id);
  store.db.prepare("UPDATE change_operations SET outcome='{\"state\":\"committing\"}' WHERE change_set_id=? AND idx=0").run(review.id);
  await f.core.close();
  const reopened = new Core(new Store(f.state)); t.after(() => reopened.close());
  await reopened.workbench.changes.reconcileTrash(); await reopened.workbench.changes.reconcileTrash();
  const after = reopened.workbench.changes.review(review.id);
  assert.equal(after.operations[0].outcome.state, 'committed'); assert.equal(after.status, 'applied');
  assert.equal(JSON.parse(await readFile(record, 'utf8')).state, 'trashed');
  assert.equal(await readFile(copy, 'utf8'), 'only copy\n');
  assert.equal(await reopened.rpc('changes.purge', { sessionId: session.id, trashId: item.id, confirmed: true }), true, 'a confirmed item can be purged');
  assert.ok(!existsSync(copy));
});

test('PAL-030 narrowing a permission while an edit waits for a lock, or between two operations, stops it', opts, async t => {
  const f = await workbenchFixture(t);
  const { session, root } = await f.session();
  const changes = f.core.workbench.changes;
  const propose = (paths: string[]) => f.core.rpc('changes.propose', { sessionId: session.id, operations: paths.map(path => ({ kind: 'create_text', rootId: root.id, path, content: 'x\n' })) });
  const queued = await propose(['held.txt']);
  const release = await changes.locks.acquire([join(f.project, 'held.txt')]);
  const applying = f.core.rpc('changes.apply', { id: queued.id, digest: queued.digest });
  await f.core.rpc('workspace.updateRoot', { sessionId: session.id, rootId: root.id, policy: { write: false } });
  release();
  await assert.rejects(applying, /permissions changed/);
  assert.equal(changes.get(queued.id).status, 'revoked'); assert.ok(!existsSync(join(f.project, 'held.txt')));
  await f.core.rpc('workspace.updateRoot', { sessionId: session.id, rootId: root.id, policy: { write: true } });
  const two = await propose(['one.txt', 'two.txt']);
  let calls = 0;
  const result = await changes.apply(two.id, { digest: two.digest, decidedBy: 'user', authorize: () => { if (existsSync(join(f.project, 'one.txt')) && !calls++) f.core.workbench.roots.update(session.id, root.id, { organize: false }); } });
  assert.equal(result.status, 'partial'); assert.deepEqual(result.results.map((entry: any) => entry.outcome.state), ['committed', 'failed']);
  assert.ok(!existsSync(join(f.project, 'two.txt')), 'the second operation never ran under the changed permission');
});

test('PAL-031 one folder under two root IDs, nested roots and bind-like aliases share locks', opts, async t => {
  const locks = new PathLocks(), f = await workbenchFixture(t);
  await mkdir(join(f.project, 'a/b'), { recursive: true }); await symlink(f.project, join(f.directory, 'alias'));
  const order: string[] = [], hold = await locks.acquire([join(f.project, 'a')]);
  const waiters = [join(f.project, 'a/b/c.txt'), join(f.directory, 'alias/a/b')].map((path, index) => locks.acquire([path]).then(release => { order.push(String(index)); release(); }));
  const unrelated = await locks.acquire([join(f.project, 'z.txt')]); unrelated();
  await new Promise(resolve => setTimeout(resolve, 20)); assert.deepEqual(order, [], 'descendants and aliases wait');
  const controller = new AbortController(), cancelled = locks.acquire([join(f.project, 'a')], controller.signal);
  controller.abort(new Error('Stopped')); await assert.rejects(cancelled, /Stopped/);
  hold(); await Promise.all(waiters); assert.deepEqual(order.sort(), ['0', '1']); assert.equal(locks.size, 0);
  await writeFile(join(f.project, 'a/b/n.txt'), 'one\ntwo\n');
  const first = await f.session(), second = await f.core.create({ provider: 'ollama', model: 'chat:latest', cwd: f.project, capabilities: { files: true } });
  const nested = await f.core.rpc('workspace.addRoot', { sessionId: second.id, path: join(f.project, 'a'), policy: { write: true } });
  const edit = (sessionId: string, rootId: string, path: string, newText: string) => f.core.rpc('changes.propose', { sessionId, operations: [{ kind: 'patch_text', rootId, path, edits: [{ oldText: 'two', newText }] }] });
  const [left, right] = [await edit(first.session.id, first.root.id, 'a/b/n.txt', 'left'), await edit(second.id, nested.id, 'b/n.txt', 'right')];
  const done = await Promise.all([left, right].map(set => f.core.rpc('changes.apply', { id: set.id, digest: set.digest })));
  assert.deepEqual(done.map(item => item.status).sort(), ['applied', 'failed'], 'exactly one of two conflicting edits applies');
});

test('PAL-032 worlds and the folders that hold them are refused at proposal and commit; live instances need their own review', opts, async t => {
  const f = await workbenchFixture(t);
  const pack = join(f.project, 'pack'); await mkdir(join(pack, 'saves/My World/region'), { recursive: true }); await mkdir(join(pack, 'mods')); await mkdir(join(pack, 'config'));
  await writeFile(join(pack, 'saves/My World/level.dat'), 'x'); await writeFile(join(pack, 'options.txt'), 'version:1\n'); await writeFile(join(pack, 'config/a.toml'), 'a = 1\n');
  await mkdir(join(f.project, 'odd/world-elsewhere'), { recursive: true }); await writeFile(join(f.project, 'odd/world-elsewhere/level.dat'), 'x');
  const { session, root } = await f.session();
  const propose = (operations: any[], origin?: string) => origin ? f.core.workbench.changes.propose(session.id, operations.map(op => ({ rootId: root.id, ...op })), { origin: origin as any }) : f.core.rpc('changes.propose', { sessionId: session.id, operations: operations.map(op => ({ rootId: root.id, ...op })) });
  await assert.rejects(propose([{ kind: 'create_text', path: 'pack/saves/My World/datapacks/x.txt', content: 'x' }]), /world/);
  await assert.rejects(propose([{ kind: 'trash', path: 'pack/saves' }]), /world/); await assert.rejects(propose([{ kind: 'trash', path: 'odd' }]), /world/);
  await assert.rejects(propose([{ kind: 'move', from: 'pack', to: 'moved' }]), /world/);
  await assert.rejects(propose([{ kind: 'trash', path: 'odd/world-elsewhere/level.dat' }]), /world/);
  // A world that appears after review stops the commit too.
  await mkdir(join(f.project, 'later')); await writeFile(join(f.project, 'later/a.txt'), 'a');
  const review = await propose([{ kind: 'create_text', path: 'later/new.txt', content: 'n' }]);
  await writeFile(join(f.project, 'later/level.dat'), 'x');
  const applied = await f.core.rpc('changes.apply', { id: review.id, digest: review.digest });
  assert.equal(applied.status, 'failed'); assert.equal(applied.results[0].outcome.code, 'protected-world'); assert.ok(!existsSync(join(f.project, 'later/new.txt')));
  await assert.rejects(propose([{ kind: 'patch_text', path: 'pack/config/a.toml', content: 'a = 2\n' }, { kind: 'create_text', path: 'README.md', content: 'x' }], 'model'), /on their own/);
  f.core.workbench.grantEdits({ sessionId: session.id, rootId: root.id });
  const live = await propose([{ kind: 'patch_text', path: 'pack/config/a.toml', content: 'a = 2\n' }], 'model') as any;
  assert.equal(f.core.workbench.grantFor(session.id, live), undefined, 'a broad edit permission never covers a live instance');
  const ordinary = await propose([{ kind: 'create_text', path: 'src.txt', content: 'x' }], 'model') as any;
  assert.ok(f.core.workbench.grantFor(session.id, ordinary));
});

test('PAL-063 Linux names keep their meaning', opts, async t => {
  assert.equal(normalizePath('..notes/a.txt'), '..notes/a.txt'); assert.equal(normalizePath('/r/..notes', '/r'), '..notes');
  assert.equal(normalizePath('a\\b.txt'), 'a\\b.txt'); assert.equal(normalizePath(' lead /trail .txt'), ' lead /trail .txt');
  for (const bad of ['../x', 'a/../b', 'a\nb', '/other/x']) assert.throws(() => normalizePath(bad, '/r'));
  assert.ok(isInside('/r', '/r/..notes')); assert.ok(!isInside('/r', '/r2')); assert.ok(!isInside('/r', '/')); assert.ok(isInside('/r', '/r'));
  const f = await workbenchFixture(t), { session, root } = await f.session();
  for (const name of ['..notes', 'back\\slash.txt', 'Case.txt', 'case.txt', ' spaced name ', 'ünï.txt']) {
    const review = await f.core.rpc('changes.propose', { sessionId: session.id, operations: [{ kind: 'create_text', rootId: root.id, path: name, content: name }] });
    assert.equal(review.operations[0].path, name); await f.core.rpc('changes.apply', { id: review.id, digest: review.digest });
    assert.equal(await readFile(join(f.project, name), 'utf8'), name);
    assert.equal((await f.core.rpc('files.read', { sessionId: session.id, rootId: root.id, path: join(f.project, name) })).path, name);
  }
  assert.equal((await readdir(f.project)).length, 6);
});
void rename; void stat;
