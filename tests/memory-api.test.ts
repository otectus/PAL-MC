import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiExtractionAdapter, googleEmbeddings } from '../broker/graph-memory/adapters/api.ts';
import { MemoryService } from '../broker/graph-memory/service.ts';

const source = { sourceRecordId: 'source:1', sourceRevision: 1, sourceRole: 'user' as const, modelRoute: 'cloud_allowed' as const, text: 'Use Ruff.' };
const empty = { entities: [], assertions: [] };
const response = (value: unknown) => new Response(JSON.stringify(value));
for (const provider of ['google', 'anthropic'] as const) test(`${provider} extraction gates, repair, evidence validation and credentials`, async () => {
  const calls: any[] = [];
  let output: unknown = empty, malformed = true;
  const access = { key: () => 'fixture-secret', fetch: (async (url, init) => {
    calls.push({ url: String(url), ...init, body: JSON.parse(String(init?.body)) });
    const text = malformed ? 'invalid' : JSON.stringify(output); malformed = false;
    return response(provider === 'google' ? { modelVersion: 'resolved-model', candidates: [{ finishReason: 'STOP', content: { parts: [{ text }] } }] } : { model: 'resolved-model', stop_reason: 'end_turn', content: [{ type: 'text', text }] });
  }) as typeof fetch };
  const adapter = new ApiExtractionAdapter({ provider, model: 'test-model', allowCloud: false }, access);
  await assert.rejects(adapter.extract(source), { code: 'CLOUD_EXTRACTION_DISABLED' });
  adapter.config.allowCloud = true;
  await assert.rejects(adapter.extract({ ...source, modelRoute: 'local_only' }), { code: 'LOCAL_ONLY_CLOUD_ROUTE' });
  assert.equal(calls.length, 0);
  const result = await adapter.extract(source);
  assert.equal(calls.length, 2); assert.equal(result.model, 'resolved-model');
  assert.equal(result.endpointClass, provider === 'google' ? 'google_api' : 'anthropic_api');
  assert.equal(calls[0].headers[provider === 'google' ? 'x-goog-api-key' : 'x-api-key'], 'fixture-secret');
  assert.equal(calls[0].redirect, 'error');
  output = { entities: [], assertions: [{ subjectRef: 'user', predicate: 'PREFERS_TOOL', object: { entityRef: 'tool' }, qualifiers: {}, polarity: 'positive', modality: 'actual', epistemicType: 'explicit_user', operation: 'asserts', temporal: { expression: null, interpretation: null, uncertain: true }, quotes: [{ sourceRecordId: source.sourceRecordId, quote: 'invented', occurrenceIndex: 0 }], durabilityHint: 0.8, importanceHint: 0.7 }] };
  await assert.rejects(adapter.extract(source), /fabricated/);
  const abort = new AbortController(); abort.abort();
  await assert.rejects(adapter.extract(source, abort.signal), { name: 'AbortError' });
  const missing = new ApiExtractionAdapter(adapter.config, { ...access, key: () => '' });
  await assert.rejects(missing.extract(source), /key/);
});

test('Gemini embedding request uses retrieval tasks and fixed authenticated endpoint', async () => {
  const calls: any[] = [];
  const access = { key: () => 'fixture-key', fetch: (async (url, init) => { calls.push({ url: String(url), ...init, body: JSON.parse(String(init?.body)) }); return response({ embeddings: [{ values: [3, 4] }] }); }) as typeof fetch };
  assert.deepEqual(await googleEmbeddings(access, 'models/gemini-embedding-001', ['hello'], 'query', new AbortController().signal), [[3, 4]]);
  assert.equal(calls[0].url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:batchEmbedContents');
  assert.equal(calls[0].body.requests[0].taskType, 'RETRIEVAL_QUERY');
  await googleEmbeddings(access, 'gemini-embedding-001', ['hello'], 'document', new AbortController().signal);
  assert.equal(calls[1].body.requests[0].taskType, 'RETRIEVAL_DOCUMENT');
});

test('API memory service works without Ollama and excludes local-only embedding backlog', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pal-api-memory-'));
  const service = new MemoryService(dir); clearInterval(service.timer);
  t.after(async () => { await service.close(); await rm(dir, { recursive: true, force: true }); });
  service.credentials.key = () => 'fixture-key';
  const original = globalThis.fetch, sent: any[] = [];
  globalThis.fetch = (async (url, init) => {
    assert.ok(String(url).startsWith('https://generativelanguage.googleapis.com/'));
    const body = JSON.parse(String(init?.body)); sent.push(body);
    if (String(url).endsWith(':batchEmbedContents')) return response({ embeddings: body.requests.map(() => ({ values: [3, 4] })) });
    return response({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(empty) }] } }] });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = original; });
  await service.configure({ ...service.configuration, enabled: true, embedding_provider: 'google', embedding_model: 'gemini-embedding-001', extraction_provider: 'google', extraction_model: 'gemini-2.5-flash', allow_cloud_embedding: false });
  await assert.rejects(service.embed('http://127.0.0.1:1', ['secret'], 'query', new AbortController().signal), /Enable cloud/);
  assert.equal(sent.length, 0);
  await service.configure({ ...service.configuration, allow_cloud_embedding: true });
  assert.deepEqual(await service.embed('http://127.0.0.1:1', ['query'], 'query', new AbortController().signal), [[0.6, 0.8]]);
  const scope = await service.call('scope', { key: JSON.stringify([service.configuration.host, '/project']), label: 'Test' });
  for (const sensitivity of ['local_only', 'cloud_allowed']) await service.call('observe_text', { scope_id: scope.id, source_event_id: sensitivity, role: 'user', text: sensitivity, sensitivity });
  const backlog = await service.canonical.call('vector_backlog', { host: service.configuration.host, fingerprint: 'new', cloud: true });
  assert.ok(backlog.length > 0); assert.ok(backlog.every((a: any) => a.text !== 'local_only'));
  const pending = await service.canonical.call('pending_artifacts', { scope_id: scope.id, fingerprint: 'new', cloud: true });
  assert.ok(pending.length > 0); assert.ok(pending.every((a: any) => a.sensitivity === 'cloud_allowed'));
  await service.extraction(); await service.extraction();
  assert.ok(service.extractor instanceof ApiExtractionAdapter);
  assert.ok(sent.every(body => !JSON.stringify(body).includes('local_only')));
});

test('expiry waits while a turn recalls, but not for longer than ten minutes', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pal-retention-yield-'));
  const service = new MemoryService(directory);
  clearInterval(service.timer);
  t.after(async () => { await service.close(); await rm(directory, { recursive: true, force: true, maxRetries: 10 }).catch(() => {}); });
  service.configuration = { ...service.configuration, enabled: true, host: 'http://127.0.0.1:9' };
  const calls: string[] = [], call = service.canonical.call.bind(service.canonical);
  service.canonical.call = (async (method: string, params?: any, signal?: AbortSignal) => {
    calls.push(method);
    if (method === 'maintenance') return { expired: 0 };
    return call(method, params, signal);
  }) as typeof service.canonical.call;
  const tick = async () => { await service.maintain(); await service.retentionWork; };
  service.foreground = 1; service.lastMaintenance = Date.now() - 120_000;
  await tick();
  assert.equal(calls.includes('maintenance'), false, 'a turn that is recalling is not queued behind expiry');
  service.foreground = 0;
  await tick();
  assert.equal(calls.filter(method => method === 'maintenance').length, 1, 'expiry runs once the turn is done');
  service.foreground = 1; service.lastMaintenance = Date.now() - 11 * 60_000;
  await tick();
  assert.equal(calls.filter(method => method === 'maintenance').length, 2, 'foreground work that never ends cannot hold expiry off for good');
});

test('local SQLite mode drains graph/vector outbox, embeds cloud-allowed memories without Qdrant, and reports local-only skips cleanly', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pal-local-sqlite-embed-'));
  const service = new MemoryService(dir);
  clearInterval(service.timer);
  t.after(async () => { await service.close(); await rm(dir, { recursive: true, force: true }); });
  service.credentials.key = () => 'fixture-key';
  const original = globalThis.fetch;
  globalThis.fetch = (async (url, init) => {
    assert.ok(String(url).startsWith('https://generativelanguage.googleapis.com/'));
    const body = JSON.parse(String(init?.body));
    if (String(url).endsWith(':batchEmbedContents')) {
      return response({ embeddings: body.requests.map((r: any) => ({ values: /orchid/i.test(r.content.parts[0].text) ? [1, 0, 0] : [0, 1, 0] })) });
    }
    return response({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(empty) }] } }] });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = original; });

  await service.configure({
    ...service.configuration,
    enabled: true,
    embedding_provider: 'google',
    embedding_model: 'gemini-embedding-2',
    extraction_provider: 'google',
    extraction_model: '',
    allow_cloud_embedding: true,
    allow_cloud_memory: true,
  });

  // Create a local-only document collection scope and a conversation scope on another Ollama host.
  const collectionScope = await service.call('scope', {
    key: JSON.stringify([service.configuration.host, 'collection:mc-docs']),
    label: 'Collection · Docs',
  });
  await service.call('observe_text', {
    scope_id: collectionScope.id,
    source_event_id: 'doc-1',
    role: 'document',
    kind: 'document',
    text: 'DeferredHolder replaces RegistryObject in NeoForge.',
    sensitivity: 'local_only',
  });

  // Simulate a stale embedding error before a healthy empty-backlog tick.
  service.embeddingError = 'EMBEDDING_UNAVAILABLE';
  service.embeddingRetryAt = 0;
  await service.maintain();

  let health = await service.call('health');
  assert.equal(health.queues.outbox, 0, 'graph and vector outbox both drain without Neo4j or Qdrant');
  assert.equal(health.projection_errors.graph, '');
  assert.equal(health.projection_errors.vector, '');
  assert.equal(health.embedding_error, '', 'empty backlog clears stale embedding_error once space probe succeeds');
  assert.equal(health.counts.documents, 1);
  assert.equal(health.counts.local_only, 1);
  assert.equal(health.embedding.eligible, 0);
  assert.equal(health.embedding.embedded, 0);
  assert.equal(health.embedding.unembedded, 0);
  assert.equal(health.embedding.local_only_skipped, 1);

  // Allowing cloud access on the collection resets retry backoff and embeds its document into SQLite.
  service.embeddingRetryAt = Date.now() + 60_000;
  await service.call('collection_sensitivity', { scope_id: collectionScope.id, sensitivity: 'cloud_allowed' });
  assert.equal(service.embeddingRetryAt, 0, 'allowing cloud access wakes backlog embedding immediately');
  await service.maintain();

  health = await service.call('health');
  assert.equal(health.embedding.eligible, 1);
  assert.equal(health.embedding.embedded, 1);
  assert.equal(health.embedding.unembedded, 0);
  assert.equal(health.embedding.local_only_skipped, 0);

  // A cloud_allowed memory in a scope registered under another Ollama host embeds cleanly via cloud embeddings
  // and recalls semantically without Qdrant or false semantic_projection_unavailable degradation.
  const otherHostScope = await service.call('scope', {
    key: JSON.stringify(['http://127.0.0.1:22434', '/mod-project']),
    label: 'Mod Project',
  });
  await service.call('observe_text', {
    scope_id: otherHostScope.id,
    source_event_id: 'msg-1',
    role: 'user',
    text: 'The orchid shader pack targets Iris.',
    sensitivity: 'cloud_allowed',
  });
  await service.maintain();
  health = await service.call('health');
  assert.equal(health.queues.outbox, 0);
  assert.equal(health.projection_errors.vector, '');
  assert.equal(health.embedding.eligible, 2);
  assert.equal(health.embedding.embedded, 2);
  assert.equal(health.embedding.unembedded, 0);

  const recalled = await service.call('retrieve', {
    scope_id: otherHostScope.id,
    text: 'orchid',
    model_route: 'cloud',
  });
  assert.equal(recalled.mode, 'semantic');
  assert.ok(!recalled.coverage.includes('semantic_projection_unavailable'), `unexpected coverage: ${JSON.stringify(recalled.coverage)}`);
});

test('googleEmbeddings accepts large multi-megabyte high-dimensional batch responses', async () => {
  const largeValues = Array.from({ length: 3072 }, (_, i) => Number((-(i % 100) / 1000 - 0.0001234567891234).toFixed(16)));
  const payload = JSON.stringify({ embeddings: Array.from({ length: 32 }, () => ({ values: largeValues })) }, null, 2);
  assert.ok(payload.length > 2 * 1024 * 1024, `expected >2MB fixture payload, got ${payload.length}`);
  const access = {
    key: () => 'fixture-key',
    fetch: (async () => new Response(payload, { status: 200 })) as typeof fetch,
  };
  const vectors = await googleEmbeddings(access, 'gemini-embedding-2', Array(32).fill('chunk'), 'document', new AbortController().signal);
  assert.equal(vectors.length, 32);
  assert.equal(vectors[0].length, 3072);
});

test('automatic turn recall with cloud embeddings clears local SQLite watermarks, skips excluded turns, and survives >500ms HTTPS latency', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pal-cloud-recall-clean-'));
  const service = new MemoryService(dir);
  clearInterval(service.timer);
  t.after(async () => { await service.close(); await rm(dir, { recursive: true, force: true }); });
  service.credentials.key = () => 'fixture-key';
  const embedCalls: Array<{ taskType: string; text: string }> = [];
  let delayMs = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async (url, init) => {
    assert.ok(String(url).endsWith(':batchEmbedContents'));
    if (delayMs > 0) await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, delayMs);
      init?.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(init.signal?.reason); }, { once: true });
    });
    const body = JSON.parse(String(init?.body));
    for (const r of body.requests) embedCalls.push({ taskType: r.taskType, text: r.content.parts[0].text });
    return response({
      embeddings: body.requests.map((r: any) => ({
        values: /caffeine|espresso/i.test(r.content.parts[0].text) ? [1, 0, 0] : [0, 1, 0],
      })),
    });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = original; });

  await service.configure({
    ...service.configuration,
    enabled: true,
    embedding_provider: 'google',
    embedding_model: 'gemini-embedding-2',
    extraction_provider: 'google',
    extraction_model: '',
    allow_cloud_embedding: true,
    allow_cloud_memory: true,
  });

  const scope = await service.call('scope', {
    key: JSON.stringify([service.configuration.host, '/mod-project']),
    label: 'Mod Project',
  });
  const saved = await service.call('save_text', {
    scope_id: scope.id,
    text: 'Espresso is the preferred drink for build nights.',
    source_role: 'user',
    sensitivity: 'cloud_allowed',
  });
  await service.maintain();

  // Simulate an active turn: foreground=1 pauses background projection while observe_text bumps revision,
  // and cloud HTTPS embedding takes 650 ms (> local 500 ms policy.deadline_ms).
  embedCalls.length = 0;
  delayMs = 650;
  await service.call('foreground', { active: true });
  try {
    const turn = await service.call('observe_text', {
      scope_id: scope.id,
      role: 'user',
      session_id: 'session-1',
      source_event_id: 'turn-1',
      text: 'Which caffeine drink is preferred?',
      sensitivity: 'cloud_allowed',
    });
    const recalled = await service.call('retrieve', {
      scope_id: scope.id,
      text: 'Which caffeine drink is preferred?',
      model_route: 'cloud',
      intent: 'automatic',
      relevance_floor: true,
      exclude_observation_ids: [turn.id],
      recent_session_id: 'session-1',
    });
    assert.equal(recalled.mode, 'semantic');
    assert.deepEqual(recalled.coverage, [], `expected clean coverage, got ${JSON.stringify(recalled.coverage)}`);
    assert.ok(recalled.results.some((r: any) => r.id === saved.id), 'semantic match cleared automatic recall');
    assert.deepEqual(embedCalls.map(c => c.taskType), ['RETRIEVAL_QUERY'], 'current excluded turn is not synchronously embedded during recall');
  } finally {
    await service.call('foreground', { active: false });
  }
});

test('a failed foreground pending_artifacts embed still runs embedding_search with the already-computed query vector', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pal-pending-embed-isolated-'));
  const service = new MemoryService(dir);
  clearInterval(service.timer);
  t.after(async () => { await service.close(); await rm(dir, { recursive: true, force: true }); });
  service.credentials.key = () => 'fixture-key';
  let failDocuments = false;
  const original = globalThis.fetch;
  globalThis.fetch = (async (url, init) => {
    assert.ok(String(url).endsWith(':batchEmbedContents'));
    const body = JSON.parse(String(init?.body));
    if (failDocuments && body.requests.some((r: any) => r.taskType === 'RETRIEVAL_DOCUMENT')) {
      return new Response('upstream timeout', { status: 503 });
    }
    return response({
      embeddings: body.requests.map((r: any) => ({
        values: /caffeine|espresso/i.test(r.content.parts[0].text) ? [1, 0, 0] : [0, 1, 0],
      })),
    });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = original; });

  await service.configure({
    ...service.configuration,
    enabled: true,
    embedding_provider: 'google',
    embedding_model: 'gemini-embedding-2',
    extraction_provider: 'google',
    extraction_model: '',
    allow_cloud_embedding: true,
    allow_cloud_memory: true,
  });
  const scope = await service.call('scope', {
    key: JSON.stringify([service.configuration.host, '/mod-project']),
    label: 'Mod Project',
  });
  const embedded = await service.call('save_text', {
    scope_id: scope.id,
    text: 'Espresso is the preferred drink for build nights.',
    source_role: 'user',
    sensitivity: 'cloud_allowed',
  });
  await service.maintain();

  // Add an unembedded saved note from another turn; failing its foreground document embed must not drop already-embedded hits.
  await service.call('save_text', {
    scope_id: scope.id,
    text: 'Unrelated build note awaiting background embedding.',
    source_role: 'user',
    sensitivity: 'cloud_allowed',
  });
  failDocuments = true;
  const recalled = await service.call('retrieve', {
    scope_id: scope.id,
    text: 'caffeine',
    model_route: 'cloud',
  });
  assert.equal(recalled.mode, 'semantic');
  assert.ok(recalled.results.some((r: any) => r.id === embedded.id), 'already-embedded semantic hit is preserved');
  assert.ok(recalled.coverage.includes('semantic_degraded'), 'reports that pending artifacts could not be embedded');
});
