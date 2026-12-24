import { createHash } from 'node:crypto';
import { apiJson, type ApiAccess } from '../../api-providers.ts';
import { ExtractionFailure, ExtractionPolicyError, MutationProposalBatchSchema, SYSTEM_PROMPT, exactOccurrence, extractionFailure, EXTRACTION_PROMPT_VERSION, EXTRACTION_SCHEMA_VERSION, EXTRACTION_PARSER_VERSION } from './ollama.ts';
import { EXTRACTION_OUTPUT_SCHEMA } from '../structured-output.ts';
import { HttpStatusError } from '../../http-retry.ts';
import type { ExtractionAdapter, ExtractionSource, ExtractionRun } from './contracts.ts';
import type { ApiProvider } from '../../provider-catalog.ts';
import type { ProcessingClass, TaskModelBinding } from '../task-models.ts';
import type { TaskModelRouter } from '../task-router.ts';

export class ApiExtractionAdapter implements ExtractionAdapter {
  readonly config: { provider: ApiProvider; model: string; allowCloud: boolean; processing?: ProcessingClass; dialect?: 'chat_completions' | 'responses' };
  readonly access: ApiAccess;
  constructor(config: ApiExtractionAdapter['config'], access: ApiAccess) { this.config = config; this.access = access; }
  /** Room for a thinking model's reasoning as well as up to 32 proposals; a cap, not a charge. */
  static outputTokens = 16_384;
  /** How long one request may take: a thinking model answers a long chunk in well over a minute. */
  static timeoutMs = 120_000;
  private processing(): ProcessingClass {
    const declared = this.config.processing ?? (this.config.provider === 'compatible' ? 'unknown' : 'cloud');
    if (this.config.provider !== 'compatible' || declared !== 'local') return declared;
    const base = this.access.endpoint?.().baseUrl;
    if (!base) return 'unknown';
    const hostname = new URL(base).hostname.replace(/^\[|\]$/gu, '');
    return ['localhost', '127.0.0.1', '::1'].includes(hostname) ? 'local' : 'unknown';
  }
  private authorize() {
    const processing = this.processing();
    if (processing === 'unknown') throw new Error('Declare where the compatible endpoint processes requests before using it for memory');
    if (processing === 'cloud' && !this.config.allowCloud) throw new ExtractionPolicyError('CLOUD_EXTRACTION_DISABLED', 'Enable cloud memory extraction before using this API');
  }
  /** False once a provider refused the structured request and took the plain one: kept for this adapter's life. */
  private structured = true;
  /** False once a Gemini route refused thinkingConfig with HTTP 400: kept for this adapter's life. */
  private thinking = true;
  /**
   * Sends the request with the extraction schema. A provider that refuses it (HTTP 400) is asked again without one,
   * as PAL asked before desktop 0.1.6, and is not sent the schema again while the plain request works. When the plain
   * request is refused as well, the schema was not the problem: that refusal stands.
   */
  private async withSchema<T>(send: (schema: boolean) => Promise<T>): Promise<T> {
    if (!this.structured) return send(false);
    try { return await send(true); }
    catch (error) {
      if (!(error instanceof HttpStatusError && error.status === 400)) throw error;
      const result = await send(false);
      this.structured = false;
      return result;
    }
  }
  private async generate(content: string, signal?: AbortSignal) {
    this.authorize();
    // Current models think before they answer, inside the output limit and the time limit alike.
    const guard = AbortSignal.any([AbortSignal.timeout(ApiExtractionAdapter.timeoutMs), ...(signal ? [signal] : [])]);
    const { provider, model } = this.config;
    if (provider === 'anthropic') {
      const body = { model, max_tokens: ApiExtractionAdapter.outputTokens, system: SYSTEM_PROMPT, messages: [{ role: 'user', content }] };
      const result = await this.withSchema(schema => apiJson(provider, this.access, 'messages', schema ? { ...body, output_config: { format: { type: 'json_schema', schema: EXTRACTION_OUTPUT_SCHEMA } } } : body, guard));
      if (result.stop_reason === 'max_tokens') throw new ExtractionFailure('OUTPUT_LIMIT', 'Claude memory extraction reached its output limit');
      if (result.stop_reason === 'refusal') throw new ExtractionFailure('REFUSED', 'Claude declined to extract memory from this source');
      if (result.stop_reason !== 'end_turn') throw new ExtractionFailure('INCOMPLETE', 'Claude memory extraction did not finish');
      return { text: (result.content || []).filter((p: any) => p.type === 'text').map((p: any) => p.text).join(''), model: result.model || model };
    }
    if (provider === 'openai' || provider === 'compatible') {
      const responses = provider === 'openai' || this.config.dialect === 'responses';
      if (responses) {
        // A compatible server keeps the output limit it had; OpenAI's own models reason within this one.
        const body = { model, instructions: SYSTEM_PROMPT, input: content, max_output_tokens: provider === 'openai' ? ApiExtractionAdapter.outputTokens : 4096, store: false };
        const result = await this.withSchema(schema => apiJson(provider, this.access, 'responses', schema ? { ...body, text: { format: { type: 'json_schema', name: 'memory_extraction', strict: true, schema: EXTRACTION_OUTPUT_SCHEMA } } } : body, guard));
        if (result.status === 'incomplete') throw new ExtractionFailure(result.incomplete_details?.reason === 'max_output_tokens' ? 'OUTPUT_LIMIT' : 'INCOMPLETE', 'Memory extraction did not finish');
        if (result.status !== 'completed') throw new ExtractionFailure('INCOMPLETE', 'Memory extraction did not finish');
        const parts = (result.output || []).filter((item: any) => item.type === 'message' && item.role === 'assistant').flatMap((item: any) => item.content || []);
        if (parts.some((part: any) => part.type === 'refusal')) throw new ExtractionFailure('REFUSED', 'Memory extraction was refused');
        return { text: parts.filter((part: any) => part.type === 'output_text').map((part: any) => part.text || '').join(''), model: result.model || model };
      }
      // A compatible server can be a small local model: its own output limit stays as it was.
      const body = { model, stream: false, max_tokens: 4096, messages: [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content }] };
      const result = await this.withSchema(schema => apiJson(provider, this.access, 'chat/completions', schema ? { ...body, response_format: { type: 'json_schema', json_schema: { name: 'memory_extraction', strict: true, schema: EXTRACTION_OUTPUT_SCHEMA } } } : body, guard));
      const choice = result.choices?.[0];
      if (choice?.message?.refusal) throw new ExtractionFailure('REFUSED', 'Memory extraction was refused');
      if (choice?.finish_reason === 'length') throw new ExtractionFailure('OUTPUT_LIMIT', 'Memory extraction reached its output limit');
      if (choice?.finish_reason !== 'stop') throw new ExtractionFailure('INCOMPLETE', 'Memory extraction did not finish');
      return { text: typeof choice.message?.content === 'string' ? choice.message.content : '', model: result.model || model };
    }
    const modelName = model.replace(/^models\//, '');
    const useThinking = this.thinking && /^gemini-[34](?:[.-]|$)/iu.test(modelName);
    const sendGoogle = (schema: boolean, withThinking: boolean) => {
      const generationConfig: Record<string, unknown> = {
        responseMimeType: 'application/json',
        maxOutputTokens: ApiExtractionAdapter.outputTokens,
        ...(withThinking ? { thinkingConfig: { thinkingLevel: 'low' } } : {}),
        ...(schema ? { responseJsonSchema: EXTRACTION_OUTPUT_SCHEMA } : {}),
      };
      return apiJson('google', this.access, `models/${encodeURIComponent(modelName)}:generateContent`, {
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] }, contents: [{ role: 'user', parts: [{ text: content }] }],
        generationConfig,
      }, guard);
    };
    const result = await this.withSchema(async schema => {
      try { return await sendGoogle(schema, useThinking); }
      catch (error) {
        if (!(useThinking && error instanceof HttpStatusError && error.status === 400)) throw error;
        const plain = await sendGoogle(schema, false);
        this.thinking = false;
        return plain;
      }
    });
    const candidate = result.candidates?.[0];
    if (candidate?.finishReason === 'MAX_TOKENS') throw new ExtractionFailure('OUTPUT_LIMIT', 'Gemini memory extraction reached its output limit');
    if (['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'RECITATION'].includes(candidate?.finishReason)) throw new ExtractionFailure('REFUSED', 'Gemini declined to extract memory from this source');
    if (candidate?.finishReason !== 'STOP') throw new ExtractionFailure('INCOMPLETE', 'Gemini memory extraction did not finish');
    return { text: (candidate.content?.parts || []).filter((p: any) => !p.thought).map((p: any) => p.text || '').join(''), model: result.modelVersion || model };
  }
  private identity(model: string) {
    // API vendors expose model IDs, not weight digests. This identifies the route/version only.
    return createHash('sha256').update(JSON.stringify(['api-model-identity-v1', this.config.provider, model])).digest('hex');
  }
  async probe(signal?: AbortSignal) {
    const response = await this.generate('Return exactly {"entities":[],"assertions":[],"statements":[]}.', signal);
    const result = MutationProposalBatchSchema.parse(JSON.parse(response.text));
    if (result.entities.length || result.assertions.length) throw new Error('Extraction capability probe failed');
    return { model: response.model, digest: this.identity(response.model), capabilities: ['completion'] };
  }
  async extract(source: ExtractionSource, signal?: AbortSignal): Promise<ExtractionRun> {
    try { return await this.extractOnce(source, signal); }
    catch (error) { throw extractionFailure(error); }
  }
  private async extractOnce(source: ExtractionSource, signal?: AbortSignal): Promise<ExtractionRun> {
    this.authorize();
    const processing = this.processing();
    if (source.modelRoute !== 'cloud_allowed' && processing !== 'local') throw new ExtractionPolicyError('LOCAL_ONLY_CLOUD_ROUTE', 'Local-only source cannot be sent to this API');
    if ([...source.text].length > 32768) throw new TypeError('Extraction source exceeds the configured input bound');
    const input = JSON.stringify({ sourceRecordId: source.sourceRecordId, sourceRole: source.sourceRole, sourceText: source.text });
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await this.generate(input + (attempt ? '\nReturn a fresh JSON object matching the schema exactly, with exact source quotations.' : ''), signal);
      if (response.text.length > 64000) throw new Error('Extraction response exceeded the configured output bound');
      let parsed: unknown;
      try { parsed = JSON.parse(response.text); } catch { continue; }
      const result = MutationProposalBatchSchema.safeParse(parsed);
      if (!result.success) continue;
      for (const assertion of result.data.assertions) for (const quote of assertion.quotes) {
        if (quote.sourceRecordId !== source.sourceRecordId || !exactOccurrence(source.text, quote.quote, quote.occurrenceIndex)) throw new Error('Extraction model returned a fabricated or mismatched evidence quotation');
      }
      for (const statement of result.data.statements ?? []) if (statement.quote.sourceRecordId !== source.sourceRecordId || !exactOccurrence(source.text, statement.quote.quote, statement.quote.occurrenceIndex)) throw new Error('Extraction model returned a fabricated or mismatched evidence quotation');
      const endpointClass = this.config.provider === 'google' ? 'google_api' : this.config.provider === 'anthropic' ? 'anthropic_api' : this.config.provider === 'openai' ? 'openai_api' : 'compatible_api';
      return { proposals: result.data, model: response.model, modelDigest: this.identity(response.model), endpointClass, promptVersion: EXTRACTION_PROMPT_VERSION, schemaVersion: EXTRACTION_SCHEMA_VERSION, parserVersion: EXTRACTION_PARSER_VERSION };
    }
    throw new Error('Extraction model returned invalid structured proposals after one repair attempt');
  }
}


/** Extraction compatibility wrapper for the generic task router used by the background service. */
export class RoutedExtractionAdapter implements ExtractionAdapter {
  readonly router: TaskModelRouter;
  readonly binding: TaskModelBinding;
  readonly allowCloud: boolean;
  constructor(router: TaskModelRouter, binding: TaskModelBinding, allowCloud: boolean) { this.router = router; this.binding = binding; this.allowCloud = allowCloud; }
  async probe(signal?: AbortSignal) {
    const result = await this.router.probe(this.binding, this.allowCloud ? 'cloud_allowed' : 'local_only', this.allowCloud, signal ?? AbortSignal.timeout(30_000));
    return { model: result.model, digest: result.modelDigest ?? result.route.fingerprint, capabilities: ['completion', result.outputMode] };
  }
  async extract(source: ExtractionSource, signal?: AbortSignal): Promise<ExtractionRun> {
    const input = JSON.stringify({ sourceRecordId: source.sourceRecordId, sourceRole: source.sourceRole, sourceText: source.text });
    const result = await this.router.generate(this.binding, { task: 'extract', sourcePolicy: source.modelRoute, allowCloud: this.allowCloud,
      schemaName: 'pal_memory_extraction_v1', schema: MutationProposalBatchSchema, jsonSchema: EXTRACTION_OUTPUT_SCHEMA,
      system: SYSTEM_PROMPT, input, maxOutputTokens: ApiExtractionAdapter.outputTokens, maxInputCodePoints: 32_768, maxOutputCharacters: 64_000 }, signal ?? AbortSignal.timeout(ApiExtractionAdapter.timeoutMs));
    for (const assertion of result.value.assertions) for (const quote of assertion.quotes) if (quote.sourceRecordId !== source.sourceRecordId || !exactOccurrence(source.text, quote.quote, quote.occurrenceIndex)) throw new Error('Extraction model returned a fabricated or mismatched evidence quotation');
    for (const statement of result.value.statements ?? []) if (statement.quote.sourceRecordId !== source.sourceRecordId || !exactOccurrence(source.text, statement.quote.quote, statement.quote.occurrenceIndex)) throw new Error('Extraction model returned a fabricated or mismatched evidence quotation');
    const endpointClass = result.route.adapterId === 'ollama' ? result.route.processing === 'cloud' ? 'ollama_cloud' : result.route.processing === 'remote' ? 'remote' : 'local'
      : result.route.adapterId === 'openai' ? 'openai_api' : result.route.adapterId === 'google' ? 'google_api' : result.route.adapterId === 'anthropic' ? 'anthropic_api' : 'compatible_api';
    return { proposals: result.value,taskRoute:result.route,outputMode:result.outputMode, model: result.model, modelDigest: result.modelDigest ?? result.route.fingerprint, endpointClass,
      promptVersion: EXTRACTION_PROMPT_VERSION, schemaVersion: EXTRACTION_SCHEMA_VERSION, parserVersion: EXTRACTION_PARSER_VERSION };
  }
}

/** Fixed Gemini endpoint; callers must enforce source eligibility before supplying text. */
export async function googleEmbeddings(access: ApiAccess, model: string, texts: string[], kind: 'query' | 'document', signal: AbortSignal, dimensions?:number): Promise<number[][]> {
  const id = model.replace(/^models\//, '');
  const response = await apiJson('google', access, `models/${encodeURIComponent(id)}:batchEmbedContents`, {
    requests: texts.map(text => ({ model: `models/${id}`, content: { parts: [{ text }] }, taskType: kind === 'query' ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT', ...(dimensions?{outputDimensionality:dimensions}:{}) })),
  }, AbortSignal.any([signal, AbortSignal.timeout(30000)]), {}, 8 * 1024 * 1024);
  return response.embeddings?.map((e: any) => e.values);
}
