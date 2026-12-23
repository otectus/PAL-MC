import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { getPriority, tmpdir } from 'node:os';
import { Core } from '../broker/core.ts';
import { Store } from '../broker/store.ts';
import { getEventListeners } from 'node:events';
import { BackgroundJobs, jobLimits } from '../broker/jobs.ts';
import { abortableDelay } from '../broker/abortable.ts';

const idle = () => ({ async send() {}, async interrupt() {}, async close() {} });
async function broker(t: any) {
  const root = await mkdtemp(join(tmpdir(), 'pal-jobs-'));
  const core = new Core(new Store(join(root, 'state')), idle);
  t.after(async () => { await core.close(); await rm(root, { recursive: true, force: true }); });
  return { root, core };
}
const until = async (check: () => boolean) => { for (let index = 0; index < 400 && !check(); index++) await new Promise(resolve => setTimeout(resolve, 10)); };

test('A04 background work is listed together, cancels through the list, and yields to a reply for a bounded time', async t => {
  const { root, core } = await broker(t);
  let cancelled = 0;
  const done = core.jobs.add('collection-index', 'Indexing docs', () => { cancelled++; }, () => ({ done: 1, total: 4 }));
  const [job] = core.snapshot().jobs;
  assert.deepEqual([job.kind, job.label, job.progress], ['collection-index', 'Indexing docs', { done: 1, total: 4 }]);
  assert.equal(await core.rpc('jobs.cancel', { id: job.id }), true); assert.equal(cancelled, 1);
  done(); assert.deepEqual(core.snapshot().jobs, []);
  await assert.rejects(core.rpc('jobs.cancel', { id: job.id }), /already ended/);
  // A reply in progress holds background work back; it resumes when the reply ends, or after the limit.
  const session = await core.create({ provider: 'codex', cwd: root, trusted: true });
  core.updateSession(session.id, { status: 'working' });
  const waiting = core.jobs.yieldToForeground(new AbortController().signal);
  setTimeout(() => core.updateSession(session.id, { status: 'idle' }), 300);
  assert.ok(await waiting >= 250);
  core.updateSession(session.id, { status: 'working' });
  assert.ok(await core.jobs.yieldToForeground(new AbortController().signal, 100) < 1000, 'bounded: work is never starved');
  const controller = new AbortController(); setTimeout(() => controller.abort(new Error('Indexing cancelled')), 50);
  await assert.rejects(core.jobs.yieldToForeground(controller.signal), /Indexing cancelled/);
});

// The review's reproduction left 31 abort listeners on the job's signal after one short wait with fast
// polling; a normal 120-second wait could leave hundreds. Every path now returns to the baseline.
test('waiting for a reply leaves no abort listener behind, whether it ends by the reply, the limit or cancellation', async t => {
  const pollMs = jobLimits.pollMs; jobLimits.pollMs = 1; t.after(() => { jobLimits.pollMs = pollMs; });
  let working = true;
  const jobs = new BackgroundJobs({ store: { sessions: () => [{ status: working ? 'working' : 'idle' }] } } as any);
  const listeners = (signal: AbortSignal) => getEventListeners(signal, 'abort').length;
  const keepAlive = setInterval(() => {}, 1000); t.after(() => clearInterval(keepAlive)); // the polls are unref'd
  const controller = new AbortController(), baseline = listeners(controller.signal);
  for (let round = 0; round < 5; round++) await jobs.yieldToForeground(controller.signal, 25);
  assert.equal(listeners(controller.signal), baseline, 'a wait that reached its limit five times left nothing behind');
  setTimeout(() => { working = false; }, 30);
  await jobs.yieldToForeground(controller.signal);
  assert.equal(listeners(controller.signal), baseline, 'a wait ended by the reply left nothing behind');
  working = true;
  const cancelled = new AbortController(), cancelledBaseline = listeners(cancelled.signal), started = Date.now();
  setTimeout(() => cancelled.abort(new Error('Indexing cancelled')), 20);
  await assert.rejects(jobs.yieldToForeground(cancelled.signal), /Indexing cancelled/);
  assert.ok(Date.now() - started < 1000, 'cancellation wakes the wait at once');
  assert.equal(listeners(cancelled.signal), cancelledBaseline);
  await assert.rejects(jobs.yieldToForeground(cancelled.signal), /Indexing cancelled/, 'an already cancelled signal ends the wait before it starts');
});

test('the abortable delay settles once, clears its timer and removes its listener', async () => {
  const controller = new AbortController();
  await abortableDelay(1, controller.signal);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  const pending = abortableDelay(60_000, controller.signal);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 1);
  controller.abort(new Error('stop'));
  await assert.rejects(pending, /stop/);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  await assert.rejects(abortableDelay(60_000, controller.signal), /stop/, 'an aborted signal rejects without waiting');
  await abortableDelay(1);
});

test('A04 indexing waits while a reply is generated, and a download is listed and cancelled from the list', async t => {
  const { root, core } = await broker(t);
  await core.updateSettings({ ollama: { host: 'http://127.0.0.1:9' } });
  await core.memory.ready;
  const docs = join(root, 'docs'); await mkdir(docs);
  for (const name of ['a.md', 'b.md', 'c.md']) await writeFile(join(docs, name), `# ${name}\n\nSome notes about ${name}.`);
  let collection = await core.rpc('collections.create', { name: 'Docs' });
  collection = await core.rpc('collections.addSource', { id: collection.id, expectedRevision: collection.revision, path: docs });
  const session = await core.create({ provider: 'codex', cwd: root, trusted: true });
  core.updateSession(session.id, { status: 'working' });
  await core.rpc('collections.index', { id: collection.id });
  await until(() => (core.collections.job?.total || 0) === 3);
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(core.collections.job!.processed, 0, 'no file was indexed while the reply was being generated');
  assert.deepEqual(core.snapshot().jobs.map((job: any) => [job.kind, job.progress]), [['collection-index', { done: 0, total: 3 }]]);
  core.updateSession(session.id, { status: 'idle' });
  await until(() => !!core.collections.job?.done);
  assert.deepEqual([core.collections.snapshot()!.processed, core.collections.snapshot()!.error], [3, '']);
  assert.deepEqual(core.snapshot().jobs, [], 'a finished job leaves the list');
  // A model download that never finishes on its own is cancelled from the list.
  const server = createServer((req, res) => {
    if (req.url === '/api/pull') { res.setHeader('Content-Type', 'application/x-ndjson'); res.write(JSON.stringify({ status: 'pulling', completed: 10, total: 100 }) + '\n'); return; }
    res.end(JSON.stringify({ models: [] }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => { server.closeAllConnections(); server.close(); });
  await core.updateSettings({ ollama: { host: `http://127.0.0.1:${(server.address() as any).port}` } });
  await core.rpc('models.pull', { model: 'tiny-model' });
  await until(() => core.snapshot().jobs.some((job: any) => job.kind === 'model-pull' && job.progress?.done === 10));
  const pull = core.snapshot().jobs.find((job: any) => job.kind === 'model-pull')!;
  assert.equal(pull.label, 'Downloading tiny-model');
  await core.rpc('jobs.cancel', { id: pull.id });
  await until(() => core.localModels.snapshot()?.done === true);
  assert.equal(core.localModels.snapshot()!.status, 'cancelled');
  assert.deepEqual(core.snapshot().jobs, []);
});
