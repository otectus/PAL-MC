// PAL-034: projects share the workers that read code, and one that stops takes back only its own work.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Parsers, ParserUnavailable } from '../broker/code-context/parsers.ts';
import { Core } from '../broker/core.ts';
import { Store } from '../broker/store.ts';

const entry = new URL('./fixtures/slow-parser.ts', import.meta.url), pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const code = (name: string, more = '') => `${more}\nexport function ${name}() { return 1; }\n`;

test('PAL-034: the queue is fair, cancels by owner, retries a lost worker and gives up only the file that hangs', async t => {
  const parsers = new Parsers(entry); t.after(() => parsers.close()); parsers.limits = { ...parsers.limits, workers: 1, parseMs: 600 };
  const order: string[] = [], one = (owner: string, name: string, more = '') => parsers.parse(owner, name + '.ts', code(name, more)).then(parsed => { order.push(name); return parsed!.symbols[0].name; });
  const big = [1, 2, 3, 4].map(n => one('big', 'big' + n, '// wait 20')), small = one('small', 'small1'); assert.equal(await small, 'small1'); await Promise.all(big); assert.ok(order.indexOf('small1') <= 1, order.join(' '));
  const kept = [1, 2, 3].map(n => one('kept', 'kept' + n, '// wait 20')), gone = [1, 2].map(n => one('gone', 'gone' + n, '// wait 20')), ended = Promise.allSettled(gone); await pause(10); parsers.cancel('gone');
  for (const item of await ended) assert.ok(item.status === 'rejected' && item.reason instanceof ParserUnavailable); assert.deepEqual(await Promise.all(kept), ['kept1', 'kept2', 'kept3']);
  const dir = await mkdtemp(join(tmpdir(), 'pal-parsers-')); t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal(await one('a', 'again', `// crash once ${join(dir, 'crashed')}`), 'again'); await assert.rejects(one('a', 'never', '// crash'), ParserUnavailable);
  const hung = one('a', 'hung', '// hang'), after = one('b', 'after'); await assert.rejects(hung, (error: Error) => /too long/.test(error.message) && !(error instanceof ParserUnavailable)); assert.equal(await after, 'after');
  parsers.limits.idleMs = 30; assert.equal(await one('a', 'last'), 'last'); for (let i = 0; i < 100 && parsers.workers; i++) await pause(10); assert.equal(parsers.workers, 0, 'idle workers go away');
});

async function fixture(t: TestContext) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pal-code-'))), core = new Core(new Store(join(base, 'state')), () => ({ async send() {}, async interrupt() {}, async close() {} }) as any), jobs: { sessionId: string; cwd: string }[] = [];
  core.credentials.update('openai', 'test-key'); Object.assign(core.code, { parsers: new Parsers(entry) }); t.after(async () => { await core.close(); await rm(base, { recursive: true, force: true }); });
  for (const [name, wait] of [['quick', 2], ['slow', 25]] as const) {
    const cwd = join(base, name); await mkdir(cwd); for (let i = 0; i < 12; i++) await writeFile(join(cwd, `f${i}.ts`), code(name + i, `import './f0.ts'; // wait ${wait}`));
    jobs.push({ cwd, sessionId: (await core.create({ provider: 'openai', model: 'm', cwd, trusted: true, title: name } as any)).id });
  }
  return { core, base, quick: jobs[0], slow: jobs[1], state: (sessionId: string) => core.rpc('code.status', { sessionId }) as Promise<any>, on: (sessionId: string) => core.rpc('code.configure', { sessionId, enabled: true }) };
}

test('PAL-034: a project that finishes or is switched off leaves the other one’s index complete', async t => {
  const f = await fixture(t); await Promise.all([f.on(f.quick.sessionId), f.on(f.slow.sessionId)]); const both = await Promise.all([f.state(f.quick.sessionId), f.state(f.slow.sessionId)]); assert.ok(both.every(item => item.job), 'each project says how far it is');
  await f.core.code.refresh(f.quick.cwd); assert.ok((await f.state(f.slow.sessionId)).job, 'the slow one goes on'); await f.core.code.refresh(f.slow.cwd);
  for (const item of [f.quick, f.slow]) { const state = await f.state(item.sessionId); assert.deepEqual([state.files, state.symbols, state.problems, state.job], [12, 12, 0, null]); assert.equal(f.core.code.index.imports(item.cwd, 'f3.ts').length, 1); }
  for (let i = 0; i < 12; i++) { await writeFile(join(f.quick.cwd, `f${i}.ts`), code('again' + i, '// wait 20')); await writeFile(join(f.slow.cwd, `f${i}.ts`), code('later' + i, '// wait 20')); }
  const off = f.core.code.refresh(f.quick.cwd), on = f.core.code.refresh(f.slow.cwd); await pause(60); await f.core.rpc('code.configure', { sessionId: f.quick.sessionId, enabled: false }); await assert.rejects(off); await on;
  const slow = await f.state(f.slow.sessionId); assert.deepEqual([slow.files, slow.symbols, slow.problems], [12, 12, 0]); assert.equal(f.core.code.index.named(f.slow.cwd, 'later7').length, 1); assert.equal((await f.state(f.quick.sessionId)).enabled, false);
});

test('PAL-034: a file whose reader died is read again at the next look, although the file did not change', async t => {
  const f = await fixture(t), path = join(f.quick.cwd, 'f1.ts'); await writeFile(path, code('fixed', '// crash')); await f.on(f.quick.sessionId); await f.core.code.refresh(f.quick.cwd); assert.equal((await f.state(f.quick.sessionId)).problems, 1);
  f.core.code.parsers.close(); Object.assign(f.core.code, { parsers: new Parsers() }); await f.core.code.refresh(f.quick.cwd); const state = await f.state(f.quick.sessionId); assert.deepEqual([state.problems, state.symbols], [0, 12]);
});
