import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiExtractionAdapter } from '../broker/graph-memory/adapters/api.ts';
import { taskProviderAdapters } from '../broker/graph-memory/task-providers.ts';
import { z } from 'zod';
import { assessmentSchema } from '../broker/graph-memory/assessment.ts';
import { claimSchema, parse } from '../broker/graph-memory/contracts.ts';
import { extractionProposals } from '../broker/graph-memory/proposals.ts';
import { Canonical } from '../broker/graph-memory/canonical.ts';
import { MemoryService } from '../broker/graph-memory/service.ts';
import { HttpStatusError } from '../broker/http-retry.ts';

// Since desktop 0.1.6 every Claude extraction request carried PAL's raw schema, which Claude's structured outputs reject
// (lengths, numeric bounds, a recursive JSON value, a record). Nothing was extracted, and every run said only
// MODEL_UNAVAILABLE_OR_INVALID. These fixtures hold PAL to the limits Claude documents, so a rejected schema fails here.

/** Claude's documented structured-output limits: "JSON Schema limitations" and "Schema complexity limits". */
function claudeSchemaProblems(schema: any): string[] {
  const problems: string[] = [], defs = { ...(schema?.$defs ?? {}), ...(schema?.definitions ?? {}) };
  const formats = new Set(['date-time', 'time', 'date', 'duration', 'email', 'hostname', 'uri', 'ipv4', 'ipv6', 'uuid']);
  const unsupported = ['oneOf', 'not', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minLength', 'maxLength', 'maxItems', 'uniqueItems',
    'contains', 'minContains', 'maxContains', 'prefixItems', 'propertyNames', 'patternProperties', 'minProperties', 'maxProperties', 'if', 'then', 'else'];
  let optional = 0, unions = 0;
  const resolving: string[] = [];
  const visit = (node: any, path: string) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach((item, index) => visit(item, `${path}/${index}`)); return; }
    for (const key of unsupported) if (key in node) problems.push(`${path}: ${key}`);
    if ('minItems' in node && node.minItems > 1) problems.push(`${path}: minItems ${node.minItems}`);
    if ('format' in node && !formats.has(node.format)) problems.push(`${path}: format ${node.format}`);
    if ('additionalProperties' in node && node.additionalProperties !== false) problems.push(`${path}: additionalProperties other than false`);
    else if ((node.type === 'object' || node.properties) && node.additionalProperties !== false) problems.push(`${path}: object without additionalProperties false`);
    if (node.anyOf && ('type' in node || 'properties' in node)) problems.push(`${path}: anyOf beside type or properties`);
    if (typeof node.$ref === 'string') {
      const name = node.$ref.split('/').pop();
      if (!node.$ref.startsWith('#/')) problems.push(`${path}: external $ref`);
      else if (resolving.includes(name)) problems.push(`${path}: recursive schema`);
      else { resolving.push(name); visit(defs[name], `${path}->${name}`); resolving.pop(); }
    }
    if (node.properties) {
      const required = new Set(node.required ?? []);
      for (const [name, value] of Object.entries<any>(node.properties)) {
        if (!required.has(name)) optional++;
        if (value?.anyOf || Array.isArray(value?.type)) unions++;
        visit(value, `${path}/${name}`);
      }
    }
    for (const key of ['items', 'anyOf', 'allOf']) if (key in node) visit(node[key], `${path}/${key}`);
  };
  visit(schema, '#');
  if (optional > 24) problems.push(`${optional} optional properties (at most 24)`);
  if (unions > 16) problems.push(`${unions} properties with union types (at most 16)`);
  return problems;
}
/** OpenAI strict mode: every object closed, every property required. */
function strictProblems(schema: any, path = '#'): string[] {
  if (!schema || typeof schema !== 'object') return [];
  if (Array.isArray(schema)) return schema.flatMap((item, index) => strictProblems(item, `${path}/${index}`));
  const problems: string[] = [];
  if (schema.properties) {
    if (schema.additionalProperties !== false) problems.push(`${path}: open object`);
    const required = new Set(schema.required ?? []);
    for (const name of Object.keys(schema.properties)) if (!required.has(name)) problems.push(`${path}/${name}: not required`);
  }
  for (const [key, value] of Object.entries(schema)) if (key !== 'enum' && key !== 'required') problems.push(...strictProblems(value, `${path}/${key}`));
  return problems;
}

const text = 'I prefer pytest for project Atlas.';
const source = { sourceRecordId: 'source:1', sourceRevision: 1, sourceRole: 'user' as const, modelRoute: 'cloud_allowed' as const, text };
// What a model constrained by PAL's schema returns: every qualifier present, null where it does not apply.
const output = { entities: [{ temporaryRef: 'me', kind: 'USER', aliases: ['I'] }, { temporaryRef: 'tool', kind: 'TOOL', aliases: ['pytest'] }],
  assertions: [{ subjectRef: 'me', predicate: 'PREFERS_TOOL', object: { entityRef: 'tool' }, qualifiers: { purpose: null, category: null, device: null, dimension: null }, polarity: 'positive',
    modality: 'actual', epistemicType: 'explicit_user', operation: 'asserts', temporal: { expression: null, interpretation: null, uncertain: true },
    quotes: [{ sourceRecordId: source.sourceRecordId, quote: text, occurrenceIndex: 0 }], durabilityHint: 0.8, importanceHint: 0.6 }], statements: [] };
const rejected = (problems: string[]) => Response.json({ type: 'error', error: { type: 'invalid_request_error', message: problems.join('; ') } }, { status: 400 });
const claude = (body: unknown) => Response.json({ model: 'claude-fixture', stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: JSON.stringify(body) }] });
const access = (fetch: typeof globalThis.fetch) => ({ key: () => 'fixture-secret', fetch });

test('a Claude extraction request carries a schema within Claude\'s documented limits, with room for thinking', async () => {
  const sent: any[] = [];
  const adapter = new ApiExtractionAdapter({ provider: 'anthropic', model: 'claude-opus-5-5', allowCloud: true }, access((async (_url, init) => {
    const body = JSON.parse(String(init?.body)); sent.push(body);
    const problems = claudeSchemaProblems(body.output_config?.format?.schema);
    return problems.length ? rejected(problems) : claude(output);
  }) as typeof fetch));
  const run = await adapter.extract(source);
  assert.equal(sent.length, 1, 'accepted the first time');
  assert.deepEqual(claudeSchemaProblems(sent[0].output_config.format.schema), []);
  assert.ok(sent[0].max_tokens >= 16_000, 'thinking counts toward max_tokens on current Claude models');
  const [proposal] = extractionProposals(run, source.sourceRecordId);
  assert.deepEqual(proposal.claim.qualifiers, {}, 'a qualifier left null is not a qualifier');
  assert.equal(proposal.claim.predicate, 'PREFERS_TOOL');
});

test('OpenAI and Gemini extraction schemas are closed, fully required and within the same limits', async () => {
  for (const provider of ['openai', 'google'] as const) {
    const sent: any[] = [];
    const adapter = new ApiExtractionAdapter({ provider, model: 'fixture-model', allowCloud: true }, access((async (_url, init) => {
      const body = JSON.parse(String(init?.body)); sent.push(body);
      const reply = JSON.stringify(output);
      return Response.json(provider === 'openai'
        ? { status: 'completed', model: 'fixture-model', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: reply }] }] }
        : { modelVersion: 'fixture-model', candidates: [{ finishReason: 'STOP', content: { parts: [{ text: reply }] } }] });
    }) as typeof fetch));
    await adapter.extract(source);
    const schema = provider === 'openai' ? sent[0].text.format.schema : sent[0].generationConfig.responseJsonSchema;
    assert.deepEqual(strictProblems(schema), [], provider);
    assert.deepEqual(claudeSchemaProblems(schema), [], provider);
  }
});

test('a provider that refuses the schema gets the request PAL sent before 0.1.6, and keeps getting it', async () => {
  for (const provider of ['anthropic', 'google'] as const) {
    const sent: any[] = [];
    const adapter = new ApiExtractionAdapter({ provider, model: 'fixture-model', allowCloud: true }, access((async (_url, init) => {
      const body = JSON.parse(String(init?.body)); sent.push(body);
      if (body.output_config || body.generationConfig?.responseJsonSchema) return rejected(['schema refused']);
      return provider === 'anthropic' ? claude(output) : Response.json({ modelVersion: 'fixture-model', candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(output) }] } }] });
    }) as typeof fetch));
    const run = await adapter.extract(source);
    assert.equal(run.proposals.assertions.length, 1, provider);
    assert.equal(sent.length, 2, `${provider}: one refusal, then the plain request`);
    if (provider === 'anthropic') assert.equal(sent[1].output_config, undefined);
    else assert.deepEqual(sent[1].generationConfig, { responseMimeType: 'application/json', maxOutputTokens: 16384 });
    await adapter.extract(source);
    assert.equal(sent.length, 3, `${provider}: the refusal is remembered`);
  }
  // A request refused for another reason is not mistaken for a schema problem: it fails, and says how.
  const adapter = new ApiExtractionAdapter({ provider: 'anthropic', model: 'claude-fixture', allowCloud: true }, access((async () => rejected(['bad model'])) as typeof fetch));
  await assert.rejects(adapter.extract(source), { code: 'PROVIDER_REJECTED_REQUEST' });
});

test('Gemini 3/4 extraction uses the full thinking output budget with low thinkingLevel and falls back if thinkingConfig is rejected', async () => {
  const sent: any[] = [];
  const adapter = new ApiExtractionAdapter({ provider: 'google', model: 'gemini-4-helium', allowCloud: true }, access((async (_url, init) => {
    const body = JSON.parse(String(init?.body)); sent.push(body);
    return Response.json({ modelVersion: 'gemini-4-helium', candidates: [{ finishReason: 'STOP', content: { parts: [{ thought: true, text: 'reasoning' }, { text: JSON.stringify(output) }] } }] });
  }) as typeof fetch));
  const run = await adapter.extract(source);
  assert.equal(run.proposals.assertions.length, 1);
  assert.equal(sent[0].generationConfig.maxOutputTokens, ApiExtractionAdapter.outputTokens);
  assert.deepEqual(sent[0].generationConfig.thinkingConfig, { thinkingLevel: 'low' });
  assert.ok(sent[0].generationConfig.responseJsonSchema);

  const fallbackBodies: any[] = [];
  const fallback = new ApiExtractionAdapter({ provider: 'google', model: 'gemini-4-helium', allowCloud: true }, access((async (_url, init) => {
    const body = JSON.parse(String(init?.body)); fallbackBodies.push(body);
    if (body.generationConfig?.thinkingConfig) return new Response(JSON.stringify({ error: { message: 'thinkingConfig is not supported for this model' } }), { status: 400 });
    return Response.json({ modelVersion: 'gemini-4-helium', candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(output) }] } }] });
  }) as typeof fetch));
  const fallbackRun = await fallback.extract(source);
  assert.equal(fallbackRun.proposals.assertions.length, 1);
  assert.equal(fallbackBodies.length, 2);
  assert.equal(fallbackBodies[1].generationConfig.thinkingConfig, undefined);
  assert.ok(fallbackBodies[1].generationConfig.responseJsonSchema, 'thinkingConfig fallback keeps structured schema');
});

test('an extraction that ran out of tokens, was refused or timed out says which', async () => {
  const reply = (stop: string) => access((async () => Response.json({ model: 'claude-fixture', stop_reason: stop, content: [{ type: 'text', text: '{"entities":' }] })) as typeof fetch);
  await assert.rejects(new ApiExtractionAdapter({ provider: 'anthropic', model: 'm', allowCloud: true }, reply('max_tokens')).extract(source), { code: 'OUTPUT_LIMIT' });
  await assert.rejects(new ApiExtractionAdapter({ provider: 'anthropic', model: 'm', allowCloud: true }, reply('refusal')).extract(source), { code: 'REFUSED' });
  const status = (code: number) => access((async () => new Response('', { status: code })) as typeof fetch);
  for (const [code, expected] of [[401, 'PROVIDER_AUTH'], [404, 'MODEL_UNAVAILABLE'], [400, 'PROVIDER_REJECTED_REQUEST']] as const)
    await assert.rejects(new ApiExtractionAdapter({ provider: 'anthropic', model: 'm', allowCloud: true }, status(code)).extract(source), { code: expected }, String(code));
  const invalid = access((async () => claude({ entities: 'none' })) as typeof fetch);
  await assert.rejects(new ApiExtractionAdapter({ provider: 'anthropic', model: 'm', allowCloud: true }, invalid).extract(source), { code: 'INVALID_OUTPUT' });
  const limit = ApiExtractionAdapter.timeoutMs;
  ApiExtractionAdapter.timeoutMs = 50;
  try {
    const silent = access((async (_url, init) => new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)))) as typeof fetch);
    await assert.rejects(new ApiExtractionAdapter({ provider: 'anthropic', model: 'm', allowCloud: true }, silent).extract(source), { code: 'TIMEOUT' });
  } finally { ApiExtractionAdapter.timeoutMs = limit; }
  // Stopping the memory service is not a failure of the provider.
  const stop = new AbortController(); stop.abort();
  await assert.rejects(new ApiExtractionAdapter({ provider: 'anthropic', model: 'm', allowCloud: true }, invalid).extract(source, stop.signal), { name: 'AbortError' });
});

test('memory review sends Claude a schema it accepts and still validates the full contract locally', async t => {
  const previous = globalThis.fetch; t.after(() => { globalThis.fetch = previous; });
  const bodies: any[] = [];
  globalThis.fetch = (async (_input, init = {}) => {
    const body = JSON.parse(String(init.body)); bodies.push(body);
    const schema = body.output_config?.format?.schema ?? body.tools?.[0]?.input_schema;
    const problems = claudeSchemaProblems(schema);
    return problems.length ? rejected(problems) : Response.json({ model: 'claude-fixture', stop_reason: 'end_turn', content: [{ type: 'text', text: '{}' }] });
  }) as typeof fetch;
  const adapter = taskProviderAdapters().find(value => value.id === 'anthropic')!;
  const route: any = { connectionRef: 'native:anthropic', connectionRevision: 1, credentialRef: 'provider:anthropic', credentialRevision: 'r', adapterId: 'anthropic', endpoint: 'https://api.anthropic.com/v1',
    modelId: 'claude-opus-5-5', processing: 'cloud', capabilities: adapter.describe({ processing: 'cloud' }), fingerprint: 'f', key: () => 'secret' };
  const assessmentJsonSchema = z.toJSONSchema(assessmentSchema);
  const request: any = { task: 'assess', sourcePolicy: 'cloud_allowed', allowCloud: true, schemaName: 'assessment', schema: assessmentSchema, jsonSchema: assessmentJsonSchema, system: 'Assess.', input: '{}', maxOutputTokens: 2000 };
  for (const mode of ['json_schema', 'tool'] as const) {
    const result = await adapter.generate(route, request, mode, false, new AbortController().signal, async () => {});
    assert.equal(result.finish, 'complete', mode);
  }
  assert.ok(claudeSchemaProblems(assessmentJsonSchema).length > 0, 'the contract itself keeps its bounds for local validation');
});

function store(t: any) {
  const directory = mkdtempSync(join(tmpdir(), 'pal-extraction-'));
  const c = new Canonical(directory);
  t.after(() => { try { c.close(); } catch {} rmSync(directory, { recursive: true, force: true }); });
  const scope = c.registerScope({ key: 'fixture', label: 'Fixture' }).id;
  c.policyUpdate({ policy: { enabled: true } });
  const claimed = (body: string) => {
    const o = c.observeText({ scope_id: scope, text: body, role: 'user' });
    let run = c.extractionNext();
    while (run && run.observation_id !== o.id) run = c.extractionNext();
    return { o, run: run! };
  };
  return { c, scope, claimed };
}

test('one proposal that breaks the ontology does not discard the rest of the message', (t) => {
  const { c, claimed } = store(t);
  const body = 'Atlas uses Ruff for formatting. Ruff works on Atlas.';
  const { o, run } = claimed(body);
  const witness = (quote: string) => ({ observation_id: o.id, quote, occurrence: 0 });
  const results = c.applyExtraction({ id: run.id, identity: { model: 'fixture' }, proposals: [
    { claim: { subject: { type: 'Project', name: 'Atlas' }, predicate: 'USES_TOOL', object: { type: 'Tool', name: 'Ruff' } }, witness: witness('Atlas uses Ruff for formatting.') },
    // WORKS_ON takes a User subject: the worker refuses this one.
    { claim: { subject: { type: 'Tool', name: 'Ruff' }, predicate: 'WORKS_ON', object: { type: 'Project', name: 'Atlas' } }, witness: witness('Ruff works on Atlas.') },
  ] });
  assert.equal(results.length, 1, 'the valid proposal is kept');
  const stored = c.one('SELECT status, error_code FROM extraction_runs WHERE id=?', run.id);
  assert.deepEqual([stored.status, stored.error_code], ['complete', 'PROPOSALS_SKIPPED']);
  assert.equal(c.one("SELECT COUNT(*) AS n FROM assertion_versions WHERE extraction_run_id=? AND predicate='USES_TOOL'", run.id).n, 1);
  assert.deepEqual(c.health().queues.extraction_errors, { PROPOSALS_SKIPPED: 1 });
  // A stale run is still refused as a whole.
  const other = claimed('Atlas uses Black.');
  assert.throws(() => c.applyExtraction({ id: other.run.id, proposals: [{ claim: { subject: { type: 'Project', name: 'Atlas' }, predicate: 'USES_TOOL', object: { type: 'Tool', name: 'Black' } }, witness: witness('Atlas uses Ruff for formatting.') }] }), /differs from source/);
});

test('a run an earlier version left validated is extracted again', (t) => {
  const { c, claimed } = store(t);
  const { o, run } = claimed('Atlas uses Ruff.');
  // Before 0.1.6 a run was marked validated before its proposals were applied; one that failed there stayed so.
  c.run("UPDATE extraction_runs SET status='validated' WHERE id=?", run.id);
  assert.equal(c.extractionNext(), null);
  assert.equal(c.reconcileExtraction().rescheduled, 1);
  assert.equal(c.extractionNext()?.observation_id, o.id);
  assert.equal(c.one('SELECT status FROM extraction_runs WHERE id=?', run.id).status, 'superseded');
});

test('a self-reference must be a word, and a user\'s own "I" names the user however the model labels them', (t) => {
  const { c, scope } = store(t);
  const propose = (body: string, name: string, predicate: string, object: { type: string; name: string }) => {
    const o = c.observeText({ scope_id: scope, text: body, role: 'user' });
    const claim = { subject: { type: 'User', name }, predicate, object };
    const result = c.remember({ scope_id: scope, claim, witness: { observation_id: o.id, quote: body }, model_proposal: true });
    return { status: result.status as string, reasons: c.holdReasons(c.support(result.id)[0], parse(claimSchema, claim), true) };
  };
  // "I" is not in "Build": an instruction is not the user saying they work on PAL.
  assert.deepEqual(propose('Build the docs for PAL.', 'I', 'WORKS_ON', { type: 'Project', name: 'PAL' }), { status: 'candidate', reasons: ['ungrounded: subject not in the quoted span'] });
  assert.deepEqual(propose('Implement it in PAL, then work on the docs.', 'me', 'WORKS_ON', { type: 'Project', name: 'PAL' }).status, 'candidate');
  // The same first-hand statement is accepted whether the model calls the speaker "I" or "user".
  assert.equal(propose('I prefer pytest for project Atlas.', 'user', 'PREFERS_TOOL', { type: 'Tool', name: 'pytest' }).status, 'accepted');
  assert.equal(propose('I prefer Ruff for project Relay.', 'I', 'PREFERS_TOOL', { type: 'Tool', name: 'Ruff' }).status, 'accepted');
  // "The user" in someone's own message is usually somebody else.
  assert.equal(propose('The user prefers Black.', 'the user', 'PREFERS_TOOL', { type: 'Tool', name: 'Black' }).status, 'candidate');
  // A user named in the quote is grounded as before.
  assert.equal(propose('Jade prefers Helix.', 'Jade', 'PREFERS_TOOL', { type: 'Tool', name: 'Helix' }).status, 'accepted');
});

test('the memory service records why extraction failed and clears the error once it works again', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pal-extraction-service-'));
  const service = new MemoryService(directory); clearInterval(service.timer);
  t.after(async () => { await service.close(); await rm(directory, { recursive: true, force: true }); });
  service.credentials.key = () => 'fixture-key';
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url, init) => { const body = JSON.parse(String(init?.body)); return Response.json({ embeddings: (body.requests ?? []).map(() => ({ values: [3, 4] })) }); }) as typeof fetch;
  t.after(() => { globalThis.fetch = original; });
  await service.configure({ ...service.configuration, enabled: true, embedding_provider: 'google', embedding_model: 'gemini-embedding-001', extraction_provider: 'anthropic', extraction_model: 'claude-opus-5-5', allow_cloud_extraction: true, allow_cloud_embedding: true });
  const scope = await service.call('scope', { key: JSON.stringify([service.configuration.host, '/project']), label: 'Test' });
  await service.call('observe_text', { scope_id: scope.id, source_event_id: 'one', role: 'user', text: 'Atlas uses Ruff.', sensitivity: 'cloud_allowed' });
  let failure: Error | null = new HttpStatusError(400, 'Anthropic (HTTP 400). The selected model rejected this request.');
  service.extractor = { probe: async () => ({ model: 'm', digest: 'd', capabilities: [] }), extract: async (): Promise<any> => {
    if (failure) throw failure;
    return { proposals: { entities: [], assertions: [], statements: [] }, model: 'claude-opus-5-5', modelDigest: 'd', endpointClass: 'anthropic_api', promptVersion: 'p', schemaVersion: 1, parserVersion: 'v' };
  } } as unknown as ApiExtractionAdapter;
  await service.extraction();
  let health = await service.call('health', {});
  assert.equal(health.extraction_error, 'PROVIDER_REJECTED_REQUEST');
  assert.deepEqual(health.queues.extraction_errors, { PROVIDER_REJECTED_REQUEST: 1 });
  failure = null;
  await service.canonical.call('retry', {});
  await service.extraction();
  health = await service.call('health', {});
  assert.equal(health.extraction_error, '', 'a later success clears the error');
  assert.deepEqual(health.queues.extraction_errors, {});
});
