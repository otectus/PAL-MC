// PAL-057 and PAL-058: an error a provider sends is told safely, and a model list costs what it may and no more.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apiModels, catalogLimits } from '../broker/api-providers.ts';
import { Core } from '../broker/core.ts';
import { HttpStatusError } from '../broker/http-retry.ts';
import { ollamaJson } from '../broker/ollama.ts';
import { errorText } from '../broker/provider-http.ts';
import { Store } from '../broker/store.ts';

const canary = 'sk-canary0123456789abcdef', prompt = 'The altar of the seventh moon opens for nobody but Mira.';
async function server(t: any) {
  const state = { status: 400, body: '', headers: {} as Record<string, string> };
  const web = createServer((req, res) => { req.resume(); req.on('end', () => { res.writeHead(state.status, state.headers); res.end(state.body); }); });
  await new Promise<void>(done => web.listen(0, '127.0.0.1', done)); t.after(() => { web.closeAllConnections(); web.close(); });
  return { state, host: `http://127.0.0.1:${(web.address() as any).port}` };
}

test('PAL-057 every shape of error keeps the status, and gives away neither a secret nor what was sent', async t => {
  const { state, host } = await server(t);
  const said = async (body: unknown, more: Partial<typeof state> = {}) => {
    Object.assign(state, { status: 400, headers: {} }, more, { body: typeof body === 'string' ? body : JSON.stringify(body) });
    const error: any = await ollamaJson(host, 'show', { model: 'a-model-with-a-long-name:70b-instruct', messages: [{ role: 'user', content: prompt }] }).then(() => assert.fail('it must fail'), error => error);
    if (state.status !== 200) { assert.ok(error instanceof HttpStatusError, String(error)); assert.equal(error.status, state.status); assert.match(error.message, new RegExp(`^Ollama \\(${state.status}\\): `)); }
    assert.ok(!error.message.includes('canary0123') && !error.message.includes('seventh moon') && error.message.length < 420, error.message); return error.message;
  };
  assert.match(await said({ error: 'model "a-model-with-a-long-name:70b-instruct" not found' }), /not found/);
  assert.match(await said({ error: { message: 'context too small', type: 'invalid' } }), /context too small/);
  assert.match(await said({ error: { error: { message: 'nested' } } }), /nested/); assert.match(await said([{ error: { message: 'in a list' } }]), /in a list/); assert.match(await said({ error: ['first', 'second'] }), /first/);
  for (const nothing of ['', '<html><body>nginx 400 ' + canary + '</body></html>', 'plain words with ' + canary, { error: { code: 7 } }, { error: true }, { error: '<b>bad</b> gateway' }, 'null', '[]', '{"error"']) assert.match(await said(nothing), /without a usable reason/);
  assert.match(await said({ error: `api_key: ${canary} is wrong, token="${canary}", Authorization: Bearer ${canary}` }), /REDACTED/);
  assert.match(await said({ error: `invalid prompt: ${prompt}` }), /without a usable reason/);
  assert.match(await said({ error: 'busy' }, { headers: { 'x-request-id': 'req_12345' } }), /busy · Request req_12345/); assert.doesNotMatch(await said({ error: 'busy' }, { headers: { 'x-request-id': 'req 1; ' + canary } }), /Request/);
  assert.ok((await said({ error: 'long '.repeat(5000) })).endsWith('…')); assert.match(await said('x'.repeat(300_000)), /without a usable reason/);
  // A refusal inside a successful answer goes the same way.
  assert.match(await said({ error: { message: 'model is gone' } }, { status: 200 }), /model is gone/); assert.match(await said({ error: { x: 1 } }, { status: 200 }), /without a usable reason/);
  assert.equal(errorText({ error: 'the key abcdefgh is wrong' }, '', ['abcdefgh']).includes('abcdefgh'), false);
});

const catalog = (pages: (page: number, signal?: AbortSignal | null) => unknown | Promise<unknown>) => { let page = 0; const seen = { get pages() { return page; } }; return { seen, access: { key: () => 'k', fetch: (async (_url: any, init: any) => { const value = await pages(++page, init?.signal); return value instanceof Response ? value : Response.json(value); }) as typeof fetch } }; };
const chat = (id: unknown) => ({ name: typeof id === 'string' ? 'models/' + id : id, supportedGenerationMethods: ['generateContent'] });
const waits = (signal: AbortSignal | null | undefined, ms: number, value: unknown) => new Promise((resolve, reject) => { const timer = setTimeout(() => resolve(value), ms); signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true }); });

test('PAL-058 malformed, repeated and foreign entries do not end or spoil a model list', async () => {
  const f = catalog(page => page === 1 ? { models: [null, 7, 'x', [], {}, chat(12), chat({}), { ...chat('gemini-a'), displayName: { a: 1 }, description: 5 }, chat('gemini-a'), chat('x'.repeat(600))], nextPageToken: 'n' } : { models: [chat('gemini-a'), chat('gemini-é漢')] });
  const models = await apiModels('google', f.access); assert.deepEqual(models.map(model => model.id), ['gemini-a', 'gemini-é漢']); assert.equal(typeof models[0].displayName, 'string');
  for (const page of [null, [], 'text', { models: {} }, { models: [], nextPageToken: { a: 1 } }]) await assert.rejects(apiModels('google', catalog(() => page).access), /Invalid API model catalog|invalid pagination cursor/);
  const many = Array.from({ length: 15_000 }, (_, i) => chat('gemini-' + i)), started = performance.now(); assert.equal((await apiModels('google', catalog(() => ({ models: many })).access)).length, 15_000); assert.ok(performance.now() - started < 5000);
});

test('PAL-058 a list is bounded in bytes on the wire, records, pages and time as a whole', async () => {
  const limits = { ...catalogLimits, bytes: 3000, pageBytes: 2000, records: 50, wholeMs: 300, pageMs: 250 }, page = (n: number, more = {}) => ({ models: [chat('gemini-' + n)], nextPageToken: 'p' + n, ...more });
  // 700 characters of three bytes each are 2,100 bytes.
  await assert.rejects(apiModels('google', catalog(() => ({ models: [], note: '漢'.repeat(700) })).access, 'chat', undefined, limits), /size limit/);
  await assert.rejects(apiModels('google', catalog(n => page(n, { note: 'x'.repeat(1200) })).access, 'chat', undefined, limits), /size limit/);
  await assert.rejects(apiModels('google', catalog(n => ({ ...page(n), models: Array(30).fill(null) })).access, 'chat', undefined, { ...limits, pageBytes: 4000, bytes: 9000 }), /more than 50/);
  const slow = catalog((n, signal) => waits(signal, 60, page(n))), started = performance.now(); await assert.rejects(apiModels('google', slow.access, 'chat', undefined, limits), /took longer than/); assert.ok(performance.now() - started < 1500 && slow.seen.pages < 12);
  await assert.rejects(apiModels('google', catalog(n => page(n)).access, 'chat', undefined, { ...limits, pages: 4 }), /page limit/);
});

test('PAL-058 whoever asked can stop a list on its second page', async () => {
  const stop = new AbortController(), f = catalog((n, signal) => { if (n === 2) setTimeout(() => stop.abort(new Error('No longer wanted')), 10); return n === 1 ? { models: [chat('gemini-a')], nextPageToken: 'n' } : waits(signal, 30_000, {}); });
  await assert.rejects(apiModels('google', f.access, 'chat', stop.signal), /No longer wanted/); assert.equal(f.seen.pages, 2);
});

test('PAL-058 the last usable list stays, says how old it is, and a newer request ends an older one', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pal-lists-')), core = new Core(new Store(directory)); t.after(async () => { await core.close(); await rm(directory, { recursive: true, force: true }); });
  const model = { id: 'a', displayName: 'A', description: '', efforts: [], defaultEffort: '', isDefault: true }, signals: AbortSignal[] = []; let next: () => Promise<any> = async () => [model];
  core.modelLoader = (_provider, _host, signal) => { signals.push(signal!); return next(); };
  await core.refreshProviderModels('codex'); assert.equal(core.capabilities.codex.modelsStale, undefined);
  next = async () => { throw new Error('offline'); }; await assert.rejects(core.refreshProviderModels('codex'), /^Error: offline$/);
  assert.equal(core.capabilities.codex.models[0].id, 'a'); assert.equal(core.capabilities.codex.modelsStale, true); assert.match(core.capabilities.codex.modelsError, /offline The list from .+ is still shown/);
  next = () => new Promise((_resolve, reject) => signals.at(-1)!.addEventListener('abort', () => reject(signals.at(-1)!.reason), { once: true }));
  const first = core.refreshProviderModels('codex').catch(() => {}); next = async () => [{ ...model, id: 'b' }]; await core.refreshProviderModels('codex'); assert.equal(signals[2].aborted, true); await first;
  assert.equal(core.capabilities.codex.models[0].id, 'b'); assert.equal(core.capabilities.codex.modelsStatus, 'ready'); assert.equal(core.capabilities.codex.modelsStale, undefined);
});
