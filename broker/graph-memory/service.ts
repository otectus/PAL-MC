import { voyageRerank } from '../evaluation-services.ts';
import { hostedEmbeddings, type EmbeddingProvider } from './hosted-embeddings.ts';
import type { ApiAccess } from '../api-providers.ts';
import type { ApiProvider } from '../provider-catalog.ts';
import { extractionChunk, relocateWitness } from "./extraction-chunks.ts";
import { TaskConnectionResolver, TaskModelRouter } from './task-router.ts';
import { taskProviderAdapters } from './task-providers.ts';
import { bindingSchema, type TaskModelBinding } from './task-models.ts';
import { ReviewInference, errorCode } from './review-inference.ts';
import { profileSchema, type Profile } from './assessment.ts';
import type { ChatConnection } from '../connections.ts';
import { join, relative, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { GraphMemory, pointId } from "./client.ts";
import { DatabaseSync } from "node:sqlite";
import { ServiceVectorRepository, vectorConfig, vectorConfigId, type VectorProjection, type VectorConfig } from "./adapters/vector-services.ts";
import { QdrantVectorRepository } from "./adapters/qdrant.ts";
import { ApiExtractionAdapter, RoutedExtractionAdapter, googleEmbeddings } from './adapters/api.ts';
import { ProviderCredentials } from '../credentials.ts';
import { OllamaExtractionAdapter, ExtractionPolicyError, extractionFailureCode } from "./adapters/ollama.ts";
import { LiveWorkspaceState } from "./adapters/live.ts";
import { HyprlandCollector } from "./adapters/hyprland.ts";
import { KittyCollector } from "./adapters/kitty.ts";
import { SessionCollector, SuspendWatch, type SessionProbe } from "./adapters/session.ts";
import {
  FilesystemMetadataCollector,
  RepositoryCollector,
  type CollectorCoverage,
} from "./adapters/workspace.ts";
import type {
  LiveCollector,
  LiveObservation,
  VectorArtifactMetadata,
} from "./adapters/contracts.ts";
import { ollamaJson, ollamaHost, isCloudModel } from "../ollama.ts";
import { createHash } from "node:crypto";
import { fail } from "./contracts.ts";
import { CollectorRpc } from "./collector-rpc.ts";
import { defaultExtractionModel } from "./models.ts";
import { embeddingPrompts } from "./prompts.ts";
import { extractionProposals } from "./proposals.ts";
import { palEnv, paths } from "../paths.ts";

type Row = Record<string, any>;
export interface MemoryConfiguration {
  enabled: boolean;
  paused: boolean;
  host: string;
  embedding_model: string;
  extraction_model: string;
  embedding_provider?: EmbeddingProvider; embedding_connection_id?:string; embedding_dimensions?:number; embedding_pooling?:'mean'|'cls'; voyage_rerank_model?:string;
  allow_cloud_embedding?: boolean;
  extraction_provider?: 'ollama' | 'google' | 'anthropic'; extraction_connection_id?: string;
  allow_cloud_extraction: boolean;
  allow_cloud_memory: boolean;
}
export class MemoryService {
  canonical: GraphMemory;
  configuration: MemoryConfiguration = {
    enabled: false,
    paused: false,
    host: "http://127.0.0.1:11434",
    embedding_model: "nomic-embed-text",
    extraction_model: defaultExtractionModel,
    allow_cloud_extraction: true,
    allow_cloud_memory: false,
  };
  live = new LiveWorkspaceState();
  collectors: LiveCollector[] = [];
  collectorRpc?: CollectorRpc;
  graph?: any;
  vectors = new Map<string, VectorProjection>();
  private openingVectors = new Map<string, Promise<VectorProjection>>();
  private vectorDirectory: string;
  private vectorManifest?: DatabaseSync;
  extractor?: OllamaExtractionAdapter | ApiExtractionAdapter | RoutedExtractionAdapter;
  credentials: ProviderCredentials;
  timer: NodeJS.Timeout;
  busy = false;
  recoveryFrozen = false;
  closed = false;
  foreground = 0;
  review:ReviewInference;
  reviewSettings:{profile:Profile,revision:number}={profile:profileSchema.parse({}),revision:0};
  readConnection:(id:string)=>ChatConnection=()=>{throw new Error('Saved connection unavailable');};
  reviewController=new AbortController();
  reviewWork?:Promise<void>;
  retentionWork?:Promise<void>;
  nextScan=0;
  workRound=0;
  lastMaintenance = 0;
  controller = new AbortController();
  notify: (event: Row) => void;
  lastError = "";
  /** What the file collector can watch, once it has said so. */
  coverage?: CollectorCoverage;
  /** Why the last extraction attempt failed; empty once one succeeds. */
  extractionError = "";
  /** Why the last memory review round failed; empty once one completes. */
  reviewError = "";
  /** Why the last housekeeping tick stopped early; the next tick retries. */
  maintenanceError = "";
  /** Why background embedding last failed; it tries again a minute later. */
  embeddingError = "";
  embeddingRetryAt = 0;
  /** Why the latest projection attempt failed per backend; cleared once a job succeeds. */
  projectionErrors: { graph: string; vector: string } = { graph: "", vector: "" };
  /** Each server's embedding space for the configured model, with its vector size. */
  spaces = new Map<string, { model: string; at: number; dimension: number; fingerprint: string }>();
  /** Set once no vector stored as JSON text remains to repack. */
  vectorsPacked = false;
  /** Collector generation: callbacks from a stopped generation are discarded. */
  collectorGeneration = 0;
  /** Set while this computer is locked: what was last seen of the desktop is not known to hold. */
  sessionLocked = false;
  /** Replaced by tests; asks the login manager and the compositor otherwise. */
  sessionProbe?: SessionProbe;
  suspend = new SuspendWatch((gap) => void this.resumed(gap));
  /** Current collector policy with resolved approved roots, used to filter every live read. */
  livePolicy: { policy: Row; roots: string[] } = { policy: { enabled: false }, roots: [] };
  constructor(directory: string, notify: (event: Row) => void = () => {}) {
    this.vectorDirectory = directory;
    this.notify = notify;
    this.credentials = new ProviderCredentials(join(directory, 'credentials'));
    this.canonical = new GraphMemory(directory, (event) => {
      // Expired retention does not cancel extraction or projection in flight; an erasure or
      // policy change does, since their stale epoch would reject the work anyway.
      if (event.type === "invalidate" && event.cause !== "expiration") {
        this.controller.abort(new Error("Memory context invalidated"));
        this.controller = new AbortController();
      }
      notify(event);
    });
    const resolver=new TaskConnectionResolver({credentials:this.credentials,readConnection:id=>this.readConnection(id),defaultOllamaHost:()=>this.configuration.host});
    this.review=new ReviewInference(this.canonical,new TaskModelRouter({resolver,adapters:taskProviderAdapters()}));
    this.timer = setInterval(() => {
      void this.maintain();
    }, 1000);
    this.timer.unref();
  }
  routeManifest(profile:Profile){
    const entries:string[]=[];
    const visit=(binding:TaskModelBinding)=>{
      try{entries.push(this.review.router.resolve(binding).fingerprint);}
      catch{entries.push('unavailable:'+binding.connectionRef);}
      binding.fallbackBindings?.forEach(visit);
    };
    for(const b of [profile.reviewModel,...Object.values(profile.overrides)])if(b)visit(b);
    return JSON.stringify(entries);
  }
  usesBinding(ref:string){
    const {reviewModel,overrides}=this.reviewSettings.profile;
    const matches=(b:TaskModelBinding):boolean=>b.connectionRef===ref||!!b.fallbackBindings?.some(matches);
    return [reviewModel,...Object.values(overrides)].some(b=>b&&matches(b));
  }
  async bindingChanged(ref:string){
    // A changed account is resolved afresh by the next extraction, whichever way it was chosen.
    if(ref==='connection:'+this.configuration.extraction_connection_id)this.extractor=undefined;
    if(!this.usesBinding(ref))return;
    this.reviewController.abort();this.reviewController=new AbortController();
    this.extractor=undefined;
    const settings=await this.canonical.call('curation_binding_changed',{manifest:this.routeManifest(this.reviewSettings.profile)});
    if(settings.revision>=this.reviewSettings.revision)this.reviewSettings=settings;
    this.nextScan=0;
    await this.canonical.call('extraction_reconcile',{include_denied:true});
  }
  async configure(p: MemoryConfiguration) {
    const changed = JSON.stringify(this.configuration) !== JSON.stringify(p);
    const extractionChanged = ["host", "extraction_model", "extraction_provider", "extraction_connection_id", "allow_cloud_extraction"].some(
      (key) => (this.configuration as any)[key] !== (p as any)[key],
    );
    const embeddingChanged = ["host", "embedding_model", "embedding_provider", "embedding_connection_id", "embedding_dimensions", "embedding_pooling", "allow_cloud_embedding"].some(
      (key) => (this.configuration as any)[key] !== (p as any)[key],
    );
    const settings=await this.canonical.call("curation_settings");
    if(settings.revision>=this.reviewSettings.revision)this.reviewSettings=settings;
    this.configuration = { ...p };
    if(this.reviewSettings.profile.reviewModel||Object.keys(this.reviewSettings.profile.overrides).length){
      const reconciled=await this.canonical.call('curation_route_snapshot',{revision:this.reviewSettings.revision,manifest:this.routeManifest(this.reviewSettings.profile)});
      if(reconciled.revision>=this.reviewSettings.revision)this.reviewSettings=reconciled;
    }
    if (!changed) return;
    this.controller.abort(new Error("Memory configuration changed"));
    this.controller = new AbortController();
    this.reviewController.abort();this.reviewController=new AbortController();
    this.extractor = undefined;
    // A new server or embedding model starts a new space; background embedding begins at once.
    this.spaces.clear();
    this.embeddingRetryAt = 0;
    if (embeddingChanged) {
      this.embeddingError = "";
      await this.canonical.call("outbox_retry", { backend: "vector" });
    }
    const current = await this.canonical.call("policy_get");
    if (
      current.policy.enabled !== p.enabled ||
      current.policy.allow_cloud_memory !== p.allow_cloud_memory
    )
      await this.canonical.call("policy_update", {
        policy: {
          enabled: p.enabled,
          allow_cloud_memory: p.allow_cloud_memory,
        },
      });
    // Runs denied under the previous extraction route are re-evaluated at dispatch.
    if (extractionChanged)
      await this.canonical.call("extraction_reconcile", { include_denied: true });
    await this.startCollectors();
  }
  async startCollectors() {
    const generation = ++this.collectorGeneration;
    const before = this.collectors, rpc = this.collectorRpc;
    this.collectors = []; this.collectorRpc = undefined;
    await rpc?.close();
    for (const c of before) await c.stop();
    if (generation !== this.collectorGeneration) return;
    this.sessionLocked = false; this.lastError = "";
    this.covered(undefined);
    const { policy } = await this.canonical.call("policy_get");
    const approved = await Promise.all(
        (policy.approved_roots as string[]).map(async (root) => ({ root, real: await realpath(root).catch(() => "") })),
      ),
      roots = approved.map((item) => item.real).filter(Boolean);
    // Configuration and canonical policy must both allow collection; otherwise nothing survives.
    const enabled = !this.recoveryFrozen && this.configuration.enabled && !this.configuration.paused && policy.enabled;
    this.livePolicy = { policy: enabled ? policy : { ...policy, enabled: false }, roots };
    if (generation === this.collectorGeneration) this.notify({ type: "workspace_policy", enabled: enabled && policy.history_enabled, approved, days: policy.history_days });
    // Revocation takes effect before any new collector starts: revoked sources, roots
    // and titles leave the live state immediately.
    this.live.redact((o) => this.permitted(o));
    this.notify({ type: "workspace", generation: this.live.snapshot().generation });
    if (!enabled || generation !== this.collectorGeneration) return;
    const accept = (o: LiveObservation) => {
      if (generation !== this.collectorGeneration || this.closed) return false;
      // Nothing is learned about a locked desktop; only that it is locked.
      if (this.sessionLocked && o.source !== "session" && o.source !== "repository") return false;
      const permitted = this.permitted(o);
      if (!permitted) return false;
      this.live.apply(permitted);
      this.notify({
        type: "workspace",
        generation: this.live.snapshot().generation,
      });
      // Durable history is its own choice; it is given what policy permits, inside approved folders.
      if (policy.history_enabled && o.freshness === "fresh") this.notify({ type: "workspace_observation", observation: permitted, current: this.workspace().current });
      return true;
    };
    this.suspend.stop();
    if (policy.hyprland_enabled || policy.kitty_enabled || policy.fish_enabled || policy.editor_enabled || policy.filesystem_enabled) this.suspend.start();
    if (policy.session_enabled)
      this.collectors.push(
        new SessionCollector({
          changed: (locked) => {
            if (generation !== this.collectorGeneration || this.closed) return;
            this.sessionLocked = locked;
            if (locked) this.unknown("locked");
            else void this.reverify();
          },
          ...(this.sessionProbe ? { probe: this.sessionProbe } : {}),
        }),
      );
    if (policy.fish_enabled || policy.editor_enabled) {
      this.collectorRpc = new CollectorRpc(
        palEnv('RUNTIME_DIR')
          ? join(paths().runtime, "memory")
          : join(process.env.XDG_RUNTIME_DIR || paths().runtime, "pal-memory"),
        {
          apply: accept,
          snapshot: () => this.live.snapshot(),
          markSourceUnknown: (source, reason) =>
            generation === this.collectorGeneration ? this.live.markSourceUnknown(source, reason) : 0,
        },
        () => this.canonical.call("policy_get"),
      );
      const rpc = this.collectorRpc;
      try {
        await rpc.start();
      } catch {
        this.lastError = "COLLECTOR_UNAVAILABLE";
      }
      // A newer choice took over while the socket opened; this one leaves nothing behind.
      if (generation !== this.collectorGeneration) { await rpc.close(); return; }
    }
    if (policy.hyprland_enabled)
      this.collectors.push(
        new HyprlandCollector({
          captureTitles: policy.capture_titles,
          titleApplicationAllowlist: policy.title_applications,
          includePids: policy.kitty_enabled || policy.editor_enabled,
        }),
      );
    const kittyEndpoint = policy.kitty_endpoint || palEnv('KITTY_INSPECT_ENDPOINT');
    if (policy.kitty_enabled && kittyEndpoint)
      this.collectors.push(
        new KittyCollector({
          endpoint: kittyEndpoint,
          instanceId: palEnv('KITTY_INSTANCE_ID') || randomUUID(),
          approvedCwdRoots: policy.approved_roots,
        }),
      );
    if (policy.filesystem_enabled)
      this.collectors.push(
        new FilesystemMetadataCollector({
          approvedRoots: policy.approved_roots,
          covered: (coverage) => { if (generation === this.collectorGeneration && !this.closed) this.covered(coverage); },
        }),
      );
    if (policy.approved_roots.length)
      this.collectors.push(new RepositoryCollector(policy.approved_roots));
    const started = this.collectors;
    for (const c of started) {
      try {
        await c.start((o) => void accept(o));
      } catch {
        this.lastError = "COLLECTOR_UNAVAILABLE";
        // Half a start is no start: whatever it had already opened is closed.
        await c.stop().catch(() => {});
      }
      if (generation !== this.collectorGeneration) { for (const old of started) await old.stop().catch(() => {}); return; }
    }
  }
  /** What the file collector can watch now. A folder it cannot watch is said, not passed off as quiet. */
  private covered(coverage: CollectorCoverage | undefined) {
    if (JSON.stringify(coverage) === JSON.stringify(this.coverage)) return;
    this.coverage = coverage;
    this.notify({ type: "collector_coverage", coverage });
  }
  /** Says, for every desktop source, that its last observation may no longer hold, and why. */
  private unknown(reason: "locked" | "suspended") {
    for (const source of ["hyprland", "kitty", "fish", "editor", "filesystem"] as const) this.live.markSourceUnknown(source, reason);
    this.notify({ type: "workspace", generation: this.live.snapshot().generation });
  }
  /** Asks every source again; one that cannot answer stays unknown. */
  private async reverify() {
    const generation = this.collectorGeneration;
    for (const c of this.collectors) { if (generation !== this.collectorGeneration || this.closed) return; await c.reconcile().catch(() => {}); }
  }
  /** The computer slept: nothing seen before it did is current until it is seen again. */
  async resumed(_gapMs: number) {
    if (this.closed || !this.livePolicy.policy.enabled) return;
    this.unknown("suspended");
    await this.reverify();
  }
  /**
   * Applies the current collector policy to one live observation: the kept
   * observation, a copy with revoked properties removed, or null when its source,
   * root or collector is no longer approved. Freshness is never authorization.
   */
  permitted(o: LiveObservation): LiveObservation | null {
    const { policy, roots } = this.livePolicy;
    if (!policy.enabled) return null;
    const within = (path: unknown) =>
      typeof path === "string" &&
      roots.some((root) => {
        const delta = relative(root, path);
        return delta === "" || (!delta.startsWith("..") && !isAbsolute(delta));
      });
    const properties: Record<string, any> = { ...o.properties };
    const enabled: Record<string, boolean> = {
      hyprland: policy.hyprland_enabled,
      fish: policy.fish_enabled,
      kitty: policy.kitty_enabled,
      filesystem: policy.filesystem_enabled,
      repository: roots.length > 0,
      editor: policy.editor_enabled,
      session: policy.session_enabled,
    };
    if (!enabled[o.source]) return null;
    if (o.source === "hyprland" && "title" in properties &&
      !(policy.capture_titles && (policy.title_applications || []).includes(String(properties.appClass))))
      delete properties.title;
    if ((o.source === "fish" || o.source === "kitty") && "cwd" in properties && !within(properties.cwd))
      delete properties.cwd;
    if (o.source === "editor" && "path" in properties && !within(properties.path)) return null;
    if (o.source === "filesystem" && o.freshness !== "unknown" && !(within(properties.path) && within(properties.root)))
      return null;
    if (o.source === "repository" && o.freshness !== "unknown") {
      const checkout = properties.checkoutRoot;
      const overlaps = within(checkout) || (typeof checkout === "string" && roots.some((root) => {
        const delta = relative(checkout, root);
        return delta === "" || (!delta.startsWith("..") && !isAbsolute(delta));
      }));
      if (!overlaps) return null;
    }
    return { ...o, properties };
  }
  /**
   * Production embedding identity. The route is validated from current /tags and
   * /show metadata before any memory text is embedded: cloud-backed embedding
   * models are refused, so local-only sources never leave through indexing. A
   * user-configured remote Ollama server remains supported; it is not cloud.
   */
  embeddingAccess?:(provider:ApiProvider,id?:string)=>ApiAccess;
  cloudEmbeddings() {return (this.configuration.embedding_provider || 'ollama')!=='ollama';}
  async identity(host: string, signal: AbortSignal, model = this.configuration.embedding_model) {
    if (this.cloudEmbeddings() && (this.configuration.embedding_provider!=='google' || this.configuration.embedding_connection_id || this.configuration.embedding_dimensions)) {
      if (!this.configuration.allow_cloud_embedding) fail('POLICY_DENIED','Enable cloud memory embeddings for this account');
      const account=this.configuration.embedding_connection_id?this.readConnection(this.configuration.embedding_connection_id):undefined;
      const key=JSON.stringify(['hosted-embeddings-v1',this.configuration.embedding_provider,account?.id||'default',account?.revision, this.credentials.credentialRevision(account?'connection:'+account.id:'provider:'+this.configuration.embedding_provider),this.configuration.embedding_dimensions||'native',this.configuration.embedding_pooling||'mean',model,'query-document','unit','cosine','codepoint-chunks-480-v1']);
      return {key,digest:createHash('sha256').update(key).digest('hex')};
    }
    if (this.configuration.embedding_provider === 'google') {
      if (!this.configuration.allow_cloud_embedding) fail('POLICY_DENIED', 'Enable cloud memory embeddings before using Gemini');
      const digest = createHash('sha256').update(JSON.stringify(['google-embedding-route-v1', model])).digest('hex');
      return { key: JSON.stringify(['google-api', model, digest, 'unit', 'Cosine', 'retrieval-tasks-v1', 'codepoint-chunks-480-v1']), digest };
    }
    const tags = await ollamaJson(host, "tags", undefined, signal);
    const m = tags.models?.find((m: Row) =>
      [model, model + ":latest"].includes(m.name || m.model),
    );
    if (!m?.digest)
      fail("BACKEND_UNAVAILABLE", "Embedding model digest is unavailable");
    const shown = await ollamaJson(host, "show", { model: m.model || m.name }, signal).catch((error: any) => {
      signal.throwIfAborted();
      fail("BACKEND_UNAVAILABLE", `Embedding model metadata is unavailable: ${String(error?.message || error).slice(0, 200)}`);
    });
    if (isCloudModel(model, m, shown))
      fail("POLICY_DENIED", "Memory embedding requires a local model; cloud-backed embedding models are not used");
    if (Array.isArray(shown?.capabilities) && shown.capabilities.length && !shown.capabilities.includes("embedding"))
      fail("BACKEND_UNAVAILABLE", "Configured memory model does not advertise embedding capability");
    const key = JSON.stringify([
      ollamaHost(host),
      model,
      m.digest,
      "unit",
      "Cosine",
      embeddingPrompts(model).id,
      "codepoint-chunks-480-v1",
    ]);
    return { key, digest: m.digest };
  }
  async embed(
    host: string,
    texts: string[],
    kind: "query" | "document",
    signal: AbortSignal,
    model = this.configuration.embedding_model,
  ) {
    const cloud = this.cloudEmbeddings(), provider=this.configuration.embedding_provider ?? 'ollama';
    if (cloud && !this.configuration.allow_cloud_embedding) fail('POLICY_DENIED', 'Enable cloud memory embeddings before using Gemini');
    const prompts = embeddingPrompts(model),
      prefix = kind === "query" ? prompts.query : prompts.document;
    const chunks = texts.map((t) => {
      const points = Array.from(t),
        out: string[] = [];
      for (let i = 0; i < points.length; i += 480)
        out.push(points.slice(i, i + 480).join(""));
      return out.length ? out : [""];
    });
    const flat = chunks.flat(),
      vectors: number[][] = [];
    for (let i = 0; i < flat.length; i += 16) {
      const result = cloud ? { embeddings: await hostedEmbeddings(provider as Exclude<EmbeddingProvider,'ollama'>, provider==='voyage'?{key:()=>this.credentials.key('voyage')}:this.embeddingAccess?.(provider as ApiProvider,this.configuration.embedding_connection_id)??{key:()=>this.credentials.key(provider as ApiProvider)},model,flat.slice(i,i+16),kind,signal,this.configuration.embedding_dimensions || undefined,this.configuration.embedding_pooling || 'mean') } : await ollamaJson(
        host,
        "embed",
        {
          model,
          input: flat.slice(i, i + 16).map((t) => prefix + t),
          truncate: false,
          keep_alive: "5m",
        },
        signal,
      );
      if (
        !Array.isArray(result.embeddings) ||
        result.embeddings.length !== flat.slice(i, i + 16).length
      )
        fail("BACKEND_UNAVAILABLE", "Embedding response count mismatch");
      for (const v of result.embeddings) {
        if (
          !Array.isArray(v) ||
          !v.length ||
          v.length > 16384 ||
          v.some((n: unknown) => typeof n !== "number" || !Number.isFinite(n))
        )
          fail("BACKEND_UNAVAILABLE", "Invalid embedding");
        const norm = Math.hypot(...v);
        if (!norm) fail("BACKEND_UNAVAILABLE", "Empty embedding");
        vectors.push(v.map((n) => n / norm));
      }
    }
    if (!vectors.length || vectors.some((v) => v.length !== vectors[0].length))
      fail("BACKEND_UNAVAILABLE", "Inconsistent embedding dimensions");
    let at = 0;
    return chunks.map((parts) => {
      const sum = Array(vectors[0].length).fill(0);
      for (const part of parts) {
        const v = vectors[at++];
        v.forEach((n, i) => (sum[i] += n * Array.from(part).length));
      }
      const norm = Math.hypot(...sum);
      if (!norm) fail("BACKEND_UNAVAILABLE", "Empty embedding");
      return sum.map((n) => n / norm);
    });
  }
  fingerprint(identity: { key: string }, dimension: number) {
    const config = vectorConfig();
    const qdrant=palEnv('QDRANT_URL') || 'http://127.0.0.1:6333';
    const destination=config?vectorConfigId(config):qdrant==='http://127.0.0.1:6333'?'':qdrant;
    return createHash("sha256")
      .update(identity.key + ":" + dimension + (destination ? ":" + destination : ""))
      .digest("hex");
  }
  async vectorRepo(fingerprint: string, dimension: number, signal?: AbortSignal, historical = false): Promise<VectorProjection> {
    const ready = this.vectors.get(fingerprint);
    if (ready) return ready;
    const opening = this.openingVectors.get(fingerprint);
    if (opening) return opening;
    const pending = this.openVector(fingerprint, dimension, signal, historical);
    this.openingVectors.set(fingerprint, pending);
    try { return await pending; } finally { this.openingVectors.delete(fingerprint); }
  }
  private async openVector(fingerprint: string, dimension: number, signal?: AbortSignal, historical = false) {
    if (!this.vectorManifest) {
      this.vectorManifest = new DatabaseSync(join(this.vectorDirectory, 'vector-targets.sqlite'));
      this.vectorManifest.exec('CREATE TABLE IF NOT EXISTS targets(space TEXT PRIMARY KEY, config TEXT NOT NULL)');
    }
    const manifest = this.vectorManifest;
    const saved = manifest.prepare('SELECT config FROM targets WHERE space=?').get(fingerprint);
    const active = vectorConfig();
    const recorded=saved?JSON.parse(String(saved.config)):undefined;
    const config: VectorConfig | undefined = saved ? recorded?.engine==='qdrant'?undefined:recorded : historical ? undefined : active;
    const currentQdrant=palEnv('QDRANT_URL') || 'http://127.0.0.1:6333';
    const qdrantEndpoint=recorded?.engine==='qdrant'?recorded.endpoint:currentQdrant;
    if (config?.external && palEnv('VECTOR_CLOUD') !== '1') throw new Error('External vector store is disabled');
    // A historical target never receives a credential configured for another destination.
    const key = config && active && vectorConfigId(config) === vectorConfigId(active) ? palEnv('VECTOR_API_KEY') || '' : '';
    const repo: VectorProjection = config ? new ServiceVectorRepository(config, fingerprint, dimension, this.vectorDirectory, key)
      : new QdrantVectorRepository({endpoint:qdrantEndpoint,apiKey:qdrantEndpoint===currentQdrant?await this.secret('qdrant'):'',
          collectionPrefix:'cere_' + fingerprint.slice(0,12),dimension,distance:'Cosine',requestTimeoutMs:5000});
    try {
      await repo.initialize(signal);
      manifest.prepare('INSERT OR IGNORE INTO targets VALUES(?,?)').run(fingerprint, JSON.stringify(config || {engine:'qdrant',endpoint:qdrantEndpoint}));
      await this.canonical.call('embedding_space', {fingerprint, dimension}, signal);
      this.vectors.set(fingerprint, repo);
      return repo;
    } catch (error) { await repo.close(); throw error; }
  }
  async secret(kind: string) {
    const path = palEnv('MEMORY_CREDENTIALS_FILE');
    if (path) {
      const { stat } = await import("node:fs/promises");
      const s = await stat(path);
      if (s.uid !== process.getuid?.() || (s.mode & 0o077) !== 0)
        fail("POLICY_DENIED", "Memory credentials file must be private");
      const values = JSON.parse(await readFile(path, "utf8"));
      return String(values[kind] || "");
    }
    return kind === "graph"
      ? palEnv('NEO4J_PASSWORD') || ""
      : palEnv('QDRANT_API_KEY') || "";
  }
  hasExternalGraph(): boolean {
    return Boolean(this.graph) || this.graphRepo !== MemoryService.prototype.graphRepo;
  }
  async hasExternalVector(): Promise<boolean> {
    if (this.vectorRepo !== MemoryService.prototype.vectorRepo || (this.vectors?.size ?? 0) > 0) return true;
    if (vectorConfig()) return true;
    try { return Boolean(await this.secret("qdrant")); } catch { return false; }
  }
  async graphRepo(): Promise<any> {
    if (!this.graph) fail("DEPENDENCY_UNAVAILABLE", "External Neo4j graph projection is not included in PAL for Minecraft; local SQLite memory is used.");
    return this.graph;
  }
  /** One projection job; true when a job was applied, false when none was due or the backend failed. */
  async project(backend: "graph" | "vector"): Promise<boolean> {
    const job = await this.canonical.call("claim_job", { backend });
    if (!job) return false;
    return this.projectJob(backend, job);
  }
  async projectJob(backend: "graph" | "vector", job: Row): Promise<boolean> {
    try {
      if (backend === "graph" && !this.hasExternalGraph()) {
        // PAL for Minecraft keeps graph state in canonical SQLite without Neo4j.
        await this.canonical.call("finish_job", { id: job.id });
        if (this.projectionErrors) this.projectionErrors.graph = "";
        return true;
      }
      const data = await this.canonical.call("projection_data", { id: job.id });
      if (backend === "graph") {
        const { artifacts, owner_id, ...mutation } = data;
        const graph = await this.graphRepo();
        await graph.apply({ ...mutation, generation: Number(data.generation) });
        if (data.deletedIds.length)
          await graph.eraseAllGenerations(data.deletedIds, data.erasureEpoch);
      } else {
        const signal = AbortSignal.any([
          this.controller.signal,
          AbortSignal.timeout(60000),
        ]);
        // Physical purge needs only Qdrant and the persisted embedding spaces; it never
        // waits on an embedding model. The job is acknowledged only after every
        // generation's deletion and every publication in it succeeded.
        if (data.deletedIds.length) {
          for (const space of await this.canonical.call("embedding_spaces"))
            await this.vectorRepo(space.fingerprint, space.dimension, signal, true);
          for (const repo of this.vectors.values())
            await repo.deleteByArtifacts(data.deletedIds, data.erasureEpoch, signal);
        }
        const byHost = new Map<string, Row[]>();
        for (const artifact of data.artifacts) {
          if ((this.cloudEmbeddings() || vectorConfig()?.external) && artifact.sensitivity !== 'cloud_allowed') continue;
          const host = artifact.embedding_host || this.configuration.host;
          const group = byHost.get(host) || [];
          group.push(artifact);
          byHost.set(host, group);
        }
        const externalVector = byHost.size ? await this.hasExternalVector() : false;
        // A projection job can contain many artifacts after rebuild. Probe a route once
        // per host and embed bounded batches instead of issuing one model request per row.
        for (const [host, artifacts] of byHost) {
          const identity = await this.identity(host, signal);
          for (let offset = 0; offset < artifacts.length; offset += 16) {
            const batch = artifacts.slice(offset, offset + 16);
            const vectors = await this.embed(
              host,
              batch.map((artifact) => artifact.text),
              "document",
              signal,
            );
            for (let index = 0; index < batch.length; index++) {
              const artifact = batch[index],
                vector = vectors[index],
                fingerprint = this.fingerprint(identity, vector.length),
                generation = Number(data.generation),
                point = pointId(
                  artifact.id,
                  artifact.content_revision,
                  fingerprint,
                  generation,
                ),
                record = {
                  artifact_id: artifact.id,
                  content_revision: artifact.content_revision,
                  erasure_epoch: artifact.erasure_epoch,
                  fingerprint,
                  generation: data.generation,
                  point_id: point,
                  vector,
                };
              if (this.spaces && this.configuration?.embedding_model) {
                try {
                  this.spaces.set(ollamaHost(host), { model: this.configuration.embedding_model, at: Date.now(), dimension: vector.length, fingerprint });
                } catch { /* test fixtures may use synthetic hosts */ }
              }
              if (!externalVector) {
                await this.canonical.call("embedding_save", record).catch((error: any) => {
                  if (error?.code !== "SOURCE_CHANGED") throw error;
                });
                continue;
              }
              const repo = await this.vectorRepo(fingerprint, vector.length, signal),
                metadata: VectorArtifactMetadata = {
                  ownerId: data.owner_id,
                  scopeId: artifact.scope_id,
                  artifactKind: artifact.kind,
                  artifactId: artifact.id,
                  contentRevision: artifact.content_revision,
                  embeddingFingerprint: fingerprint,
                  generation,
                  sensitivity: artifact.sensitivity,
                  validFromUs: null,
                  validToUs: null,
                  sourceGeneration: artifact.source_generation,
                  erasureEpoch: data.erasureEpoch,
                  expiresAtUs: artifact.expires_us,
                };
              // Recheck canonical eligibility immediately before the remote write.
              await this.canonical.call("embedding_save", record);
              await repo.publish({ pointId: point, vector, metadata });
              try {
                // A changed/erased artifact cannot leave a usable late point behind.
                await this.canonical.call("embedding_save", record);
              } catch (e) {
                await repo.retire([point]);
                throw e;
              }
            }
          }
        }
        if (byHost.size) this.embeddingError = "";
      }
      await this.canonical.call("finish_job", { id: job.id });
      if (this.projectionErrors) this.projectionErrors[backend] = "";
      return true;
    } catch (error: any) {
      if (this.projectionErrors) this.projectionErrors[backend] = String(error?.message || error).slice(0, 200);
      await this.canonical.call("finish_job", {
        id: job.id,
        error: "BACKEND_UNAVAILABLE",
      });
      return false;
    }
  }
  /**
   * M09: what switching the embedding model would change, measured before it is applied. Each model's
   * vectors live in their own fingerprinted space; nothing is mixed, and the old space is kept.
   */
  async embeddingImpact(host: string, candidate: string, signal: AbortSignal) {
    const counts = await this.canonical.call("embedding_impact", {}, signal);
    const describe = async (model: string) => {
      const identity = await this.identity(host, signal, model), [probe] = await this.embed(host, ["PAL memory embedding probe"], "document", signal, model);
      const fingerprint = this.fingerprint(identity, probe.length);
      return { model, fingerprint, dimension: probe.length, records: counts.spaces.find((space: Row) => space.fingerprint === fingerprint)?.records || 0 };
    };
    let current: Row;
    try { current = await describe(this.configuration.embedding_model); } catch (error: any) { signal.throwIfAborted(); current = { model: this.configuration.embedding_model, error: String(error?.message || error).slice(0, 300) }; }
    const next = await describe(candidate);
    return { artifacts: counts.artifacts, current, next, unchanged: current.fingerprint === next.fingerprint, missing: Math.max(0, counts.artifacts - next.records),
      spaces: counts.spaces.length };
  }
  /** The configured model's embedding space on one server, measured again after five minutes. */
  async space(host: string, signal: AbortSignal) {
    const model = this.configuration.embedding_model, cached = this.spaces.get(host);
    if (cached && cached.model === model && Date.now() - cached.at < 300000) return cached;
    const identity = await this.identity(host, signal);
    const [probe] = await this.embed(host, ["PAL memory embedding probe"], "document", signal);
    const space = { model, at: Date.now(), dimension: probe.length, fingerprint: this.fingerprint(identity, probe.length) };
    this.spaces.set(host, space);
    return space;
  }
  /**
   * Embeds stored memories that have no vector in the configured server's current space, a small
   * batch per idle tick. Semantic recall then covers the whole store without a vector projection,
   * and a change of embedding model or prompts re-embeds it in the background. Never throws: a
   * failure is reported in health and retried a minute later.
   */
  async embedBacklog(): Promise<boolean> {
    if (Date.now() < this.embeddingRetryAt) return false;
    const host = ollamaHost(this.configuration.host),
      signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(30000)]);
    const hadSpace = this.spaces.has(host), hadError = this.embeddingError;
    try {
      const space = await this.space(host, signal);
      this.embeddingError = "";
      const batch: Row[] = await this.canonical.call("vector_backlog", { host, fingerprint: space.fingerprint, limit: 16, cloud: this.cloudEmbeddings() });
      if (!batch.length) {
        if (!hadSpace || hadError) this.notify({ type: "projection_progress", backend: "vector" });
        return false;
      }
      const vectors = await this.embed(host, batch.map((a) => a.text), "document", signal);
      for (const [index, a] of batch.entries()) {
        if (vectors[index].length !== space.dimension) fail("BACKEND_UNAVAILABLE", "Embedding dimension changed");
        // A memory changed or forgotten meanwhile is skipped; the backlog offers its new revision.
        await this.canonical
          .call("embedding_save", {
            artifact_id: a.id,
            content_revision: a.content_revision,
            erasure_epoch: a.erasure_epoch,
            fingerprint: space.fingerprint,
            generation: "1",
            point_id: pointId(a.id, a.content_revision, space.fingerprint, 1),
            vector: vectors[index],
          })
          .catch((error: any) => {
            if (error?.code !== "SOURCE_CHANGED") throw error;
          });
      }
      this.embeddingError = "";
      this.notify({ type: "projection_progress", backend: "vector" });
      return true;
    } catch (error: any) {
      const nextError = String(error?.code || (typeof error?.status === "number" ? `HTTP_${error.status}` : "EMBEDDING_UNAVAILABLE"));
      this.embeddingError = nextError;
      this.embeddingRetryAt = Date.now() + 60000;
      this.spaces.delete(host);
      if (nextError !== hadError) this.notify({ type: "projection_progress", backend: "vector" });
      return false;
    }
  }
  async extraction() {
    if (!this.configuration.extraction_model && !this.reviewSettings.profile.overrides.extract) return;
    const run = await this.canonical.call("extraction_next");
    if (!run) return;
    try {
      const extractionHost=run.embedding_host||this.configuration.host;
      if(this.extractor instanceof OllamaExtractionAdapter && this.extractor.config.endpoint!==extractionHost)this.extractor=undefined;
      const provider = this.configuration.extraction_provider || 'ollama';
      const override=this.reviewSettings.profile.overrides.extract;
      if(override)this.extractor=new RoutedExtractionAdapter(this.review.router,override,this.configuration.allow_cloud_extraction);
      this.extractor ??= provider !== 'ollama' ? new ApiExtractionAdapter({ provider, model: this.configuration.extraction_model, allowCloud: this.configuration.allow_cloud_extraction }, (this.configuration.extraction_connection_id && this.embeddingAccess?.(provider as ApiProvider, this.configuration.extraction_connection_id)) || { key: () => this.credentials.key(provider) }) : new OllamaExtractionAdapter({
        endpoint: extractionHost,
        model: this.configuration.extraction_model,
        allowCloud: this.configuration.allow_cloud_extraction,
        timeoutMs: 45000,
        probeTimeoutMs: 30000,
      });
      const chunk=extractionChunk(run.text,run.covered_codepoints||0);
      const fence=override?AbortSignal.any([this.controller.signal,this.reviewController.signal]):this.controller.signal;
      const result = await this.extractor.extract(
        {
          sourceRecordId: run.observation_id,
          sourceRevision: run.source_revision,
          sourceRole: run.role,
          modelRoute: run.sensitivity,
          text: chunk.text,
        },
        fence,
      );
      const proposals=extractionProposals(result,run.observation_id);
      for(const proposal of proposals){
        proposal.witness=relocateWitness(run.text,chunk,proposal.witness);
        if(proposal.additional_witnesses)proposal.additional_witnesses=proposal.additional_witnesses.map((w:any)=>relocateWitness(run.text,chunk,w));
      }
      if(result.taskRoute)await this.review.router.recheck(result.taskRoute,fence);
      fence.throwIfAborted();
      await this.canonical.call('apply_extraction',{id:run.id,proposals,coverage:{start:chunk.start,end:chunk.end,total:chunk.total},
        identity:{model:result.model,digest:result.modelDigest,endpoint:result.endpointClass,...(result.taskRoute?{route:result.taskRoute.fingerprint,connection:result.taskRoute.connectionRef,output_mode:result.outputMode}:{})},
        prompt_version:result.promptVersion,parser_version:result.parserVersion},fence);
      this.extractionError = "";
    } catch (error) {
      // Route and consent denials are terminal until configuration changes; they are not outages.
      const denied = error instanceof ExtractionPolicyError ? error.code : ['LOCAL_ONLY_ROUTE','CLOUD_TASK_DISABLED','UNKNOWN_PROCESSING'].includes((error as any)?.code)?(error as any).code:undefined;
      // The run keeps why it failed (the provider refused the request, timed out, ran out of output...), so a
      // provider that stops accepting PAL's requests shows in health and on the run rather than as a generic error.
      const raw = (error as any)?.code, code = denied ?? (typeof raw === 'string' && /^[A-Z][A-Z_]*$/u.test(raw) ? raw : extractionFailureCode(error));
      await this.canonical
        .call("extraction_result", denied ? { id: run.id, denied } : { id: run.id, error: code })
        .catch(() => {});
      // A run superseded while it ran was not a failure: it is extracted again under the new epochs.
      if (code !== "SOURCE_CHANGED") this.extractionError = denied ? "EXTRACTION_DENIED" : code;
    }
  }
  // Housekeeping owns its own timer slot: projection timeouts and model loads
  // cannot keep an authorized review grace sweep waiting behind inference.
  scheduleRetention(){
    if(this.retentionWork||Date.now()-this.lastMaintenance<60000)return;
    this.lastMaintenance=Date.now();
    this.retentionWork=this.canonical.call('maintenance').then(()=>{this.maintenanceError='';},e=>{
      this.maintenanceError=e.code||'MAINTENANCE_FAILED';
    }).finally(()=>{this.retentionWork=undefined;});
  }
  scheduleReview(){
    const pf=this.reviewSettings.profile;
    if(this.reviewWork||this.foreground||pf.mode==='off')return;
    const generation=this.reviewController.signal;
    const guard=AbortSignal.any([generation,this.controller.signal]);
    this.reviewWork=(async()=>{
      if(Date.now()>=this.nextScan){
        this.nextScan=Date.now()+30000;
        await this.canonical.call('curation_scan',{},guard);
      }
      const summaryTurn=pf.consolidation&&pf.mode==='automatic'&&this.workRound%4===0;
      if(summaryTurn&&await this.review.synthesize(this.reviewSettings,guard))return;
      await this.review.process(guard);
    })().then(()=>{this.reviewError='';},e=>{if(!guard.aborted)this.reviewError=errorCode(e);}).finally(()=>{this.reviewWork=undefined;});
  }
  static readonly projectionBatch = 50;
  static readonly projectionBudgetMs = 400;
  /** The longest foreground work holds off expiry: a foreground count that never falls cannot stop it. */
  static readonly retentionYieldMs = 10 * 60_000;
  async maintain() {
    // Expiry runs in the single memory worker, so a turn that recalls while it runs waits behind it. It
    // starts while no turn is in the foreground, or once it has waited the longest it may.
    if(!this.recoveryFrozen&&!this.closed&&this.configuration.enabled&&!this.configuration.paused&&
      (!this.foreground||Date.now()-this.lastMaintenance>=MemoryService.retentionYieldMs))this.scheduleRetention();
    if (
      this.busy ||
      this.recoveryFrozen ||
      this.closed ||
      !this.configuration.enabled ||
      this.configuration.paused ||
      this.foreground
    )
      return;
    this.busy = true;
    try {
      // A bounded batch per tick: a backlog drains in minutes instead of one job per second,
      // and a backend that fails or runs dry ends the batch early.
      const deadline = Date.now() + MemoryService.projectionBudgetMs;
      for (let n = 0; n < MemoryService.projectionBatch && Date.now() < deadline && !this.foreground && !this.closed; n++) {
        const applied = await Promise.allSettled([this.project("graph"), this.project("vector")]);
        if (!applied.some((result) => result.status === "fulfilled" && result.value === true)) break;
      }
      if(!this.foreground){
        this.workRound++;
        if(this.reviewSettings.profile.mode!=='off' && this.workRound%2===0)this.scheduleReview();
        else if(!this.reviewWork)await this.extraction();
        if(!this.reviewWork)await this.embedBacklog();
      }
      if (!this.foreground && !this.vectorsPacked)
        this.vectorsPacked = (await this.canonical.call("vector_upgrade")).upgraded === 0;

    } catch (error: any) {
      // A tick runs from a timer; a rejection here would end the broker. A stopped or restarted
      // worker, or expiry that ran out of budget, is retried by the next tick.
      this.maintenanceError = String(error?.code || "MAINTENANCE_FAILED");
    } finally {
      this.busy = false;
    }
  }
  /** Reserve the current memory profile before recovery starts reading or replacing it. */
  async freezeForRecovery(){
    if(this.busy||this.reviewWork||this.retentionWork)throw new Error('Wait for memory maintenance to finish before restoring');
    this.recoveryFrozen=true;this.collectorGeneration++;
    this.controller.abort(new Error('Memory paused for recovery'));
    await this.collectorRpc?.close();this.collectorRpc=undefined;
    for(const collector of this.collectors)await collector.stop();this.collectors=[];
  }
  async resumeAfterRecovery(){
    if(!this.recoveryFrozen)return;
    this.recoveryFrozen=false;this.controller=new AbortController();await this.startCollectors();
  }
  async retrieve(p: Row, signal?: AbortSignal, deep=false) {
    const time = performance.now(),
      policy = await this.canonical.call("policy_get"),
      deadline = deep
        ? this.reviewSettings.profile.deepRecallMs
        : this.cloudEmbeddings()
          ? Math.max(policy.policy.deadline_ms, 4000)
          : policy.policy.deadline_ms;
    const cancel = AbortSignal.any([
      ...(signal ? [signal] : []),
      this.controller.signal,
    ]);
    const guard = AbortSignal.any([
      cancel,
      AbortSignal.timeout(deadline),
    ]);
    let semantic: Row[] = [],
      coverage: string[] = [],
      semanticFloor: number | null = null;
    const pushCoverage = (code: string) => {
      if (!coverage.includes(code)) coverage.push(code);
    };
    const externalVector = await this.hasExternalVector();
    const localBackends = [
      ...(!this.hasExternalGraph() ? ["graph"] : []),
      ...(!externalVector ? ["vector"] : []),
    ];
    const {host: _host,...seedQuery}=p;
    // Inherited scopes are authorized for every retrieval route, not only lexical recall. The lookup waits
    // for the worker like the lexical retrieval below: the deadline bounds the optional routes, and a busy
    // worker must cost them, not the whole recall.
    const scopeIds: string[] = await this.canonical.call("effective_scopes", { scope_id: p.scope_id }, signal);
    const graphPromise=(async()=>{
      if(!this.graph)return [];
      const seedPacket=await this.canonical.call('retrieve',seedQuery,guard),seeds=[...new Set<string>(seedPacket.assertions.flatMap((a:Row)=>[a.subject_id,a.object_entity_id].filter(Boolean)))];
      if(!seeds.length)return [];
      const projection=seedPacket.snapshot.projections.find((v:Row)=>v.backend==='graph');
      const expanded=await this.graph.expand({seedIds:seeds,generation:Number(projection?.generation||1),scopeIds,depth:3,deadline:guard});
      return this.canonical.call('graph_pointers',{scope_id:p.scope_id,seeds,nodes:expanded.nodes,edges:expanded.edges,known_revision:seedQuery.known_revision,world_at_us:seedQuery.world_at_us,model_route:seedQuery.model_route});
    })().catch(()=>{pushCoverage('graph_degraded');return [];});
    try {
      const host = p.host || this.configuration.host,
        identity = await this.identity(host, guard),
        [vector] = await this.embed(host, [p.text], "query", guard),
        fingerprint = this.fingerprint(identity, vector.length);
      try {
        this.spaces.set(ollamaHost(host), { model: this.configuration.embedding_model, at: Date.now(), dimension: vector.length, fingerprint });
      } catch { /* test fixtures may use synthetic hosts */ }
      try {
        const pending = await this.canonical.call("pending_artifacts", {
          scope_id: p.scope_id,
          fingerprint,
          cloud: this.cloudEmbeddings(),
          exclude_observation_ids: p.exclude_observation_ids,
          recent_session_id: p.recent_session_id,
        }, guard);
        if (pending.length) {
          const vectors = await this.embed(
            host,
            pending.map((a: Row) => a.text),
            "document",
            guard,
          );
          for (let i = 0; i < pending.length; i++) {
            const a = pending[i];
            if (vectors[i].length !== vector.length)
              throw new Error("Embedding dimension changed");
            await this.canonical.call("embedding_save", {
              artifact_id: a.id,
              content_revision: a.content_revision,
              erasure_epoch: a.erasure_epoch,
              fingerprint,
              generation: "1",
              point_id: pointId(a.id, a.content_revision, fingerprint, 1),
              vector: vectors[i],
            });
          }
        }
      } catch (error: any) {
        signal?.throwIfAborted();
        pushCoverage(error?.code === "POLICY_DENIED" ? "semantic_route_denied" : "semantic_degraded");
      }
      // Preserve the durable overlay before optional projection setup/query can
      // exhaust the deadline. An unavailable projection or slow pending embed
      // must not discard local hits for the already-computed query vector.
      const overlay = await this.canonical.call("embedding_search", {
        scope_id: p.scope_id,
        fingerprint,
        vector,
      }, cancel);
      semantic = overlay.hits;
      // Automatic recall keeps a semantic match only above this query's own similarity floor.
      if (p.relevance_floor === true) semanticFloor = overlay.floor;
      if (externalVector) {
        try {
          const health = await this.canonical.call("health", {}, guard);
          // Collection preparation shares the retrieval deadline; expiry degrades to canonical recall.
          const repo = await this.vectorRepo(fingerprint, vector.length, guard);
          const generation = Number(
            health.projections.find((b: Row) => b.backend === "vector")
              ?.generation || 1,
          );
          const hits = await repo.query({
            vector,
            ownerId: health.owner_id,
            scopeIds,
            embeddingFingerprint: fingerprint,
            generation,
            currentErasureEpoch: health.erasure_epoch,
            nowUs: Date.now() * 1000,
            deadline: guard,
          });
          semantic = [...hits.map((h) => ({ ...h.metadata, score: h.score })), ...semantic];
        } catch {
          pushCoverage("semantic_projection_unavailable");
        }
      }
    } catch (error: any) {
      signal?.throwIfAborted();
      pushCoverage(error?.code === "POLICY_DENIED" ? "semantic_route_denied" : "semantic_degraded");
    }
    const { host, ...query } = p;
    const graphIds=await graphPromise;
    // Setup that outlived the deadline must not keep the foreground waiting on stragglers.
    if (guard.aborted && !signal?.aborted) pushCoverage("deadline_partial");
    const settings=this.reviewSettings,rank=settings.profile.mode==='automatic'&&settings.profile.rerank&&(!!settings.profile.reviewModel||!!this.configuration.voyage_rerank_model);
    let result = await this.canonical.call(
      "retrieve",
      {
        ...query,
        review_pool:rank,
        semantic_ids: semantic,
        graph_ids:graphIds,
        backend_coverage: coverage,
        local_backends: localBackends,
        ...(semanticFloor !== null ? { semantic_floor: semanticFloor } : {}),
        deadline_ms: Math.max(25, deadline - (performance.now() - time)),
      },
      signal,
    );
    const rankingStarted=performance.now();
    const prior=settings.profile.mode==='automatic'&&settings.profile.valuePrior?'assessed-value-x0.10-v1':undefined;
    result.metrics.ranking={strategy:'baseline',formula:'rrf-v1',prior,latency_ms:0};
    if(rank&&result.review_pool?.length>1&&!guard.aborted){
      let strategy='baseline',ordered:string[]=[],fingerprint:string|undefined,usage;
      try{
        const voyage=this.configuration.voyage_rerank_model;
        if(voyage && !(policy.policy.allow_cloud_memory===true && p.model_route==='cloud' && settings.profile.allowCloudCuration)) throw new Error('Cloud reranking is not authorized');
        const ranked=voyage?await voyageRerank(this.credentials.key('voyage'),voyage,query.text,result.review_pool,AbortSignal.any([guard,AbortSignal.timeout(settings.profile.rerankMs),this.reviewController.signal])):await this.review.rerank(query,result,settings,policy.policy.allow_cloud_memory===true && p.model_route==='cloud',
          AbortSignal.any([guard,AbortSignal.timeout(deep?deadline:settings.profile.rerankMs),this.reviewController.signal]));
        if(ranked){ordered=ranked.ids;fingerprint=ranked.route;usage=ranked.usage;strategy=voyage?'voyage':'model';}
      }catch(e){strategy='fallback_'+errorCode(e);}
      // Reranking never grants access. Re-run baseline hydration even after failure
      // so a concurrent forget, correction or route change cannot reuse stale text.
      result=await this.canonical.call('retrieve',{...query,semantic_ids:semantic,graph_ids:graphIds,backend_coverage:coverage,local_backends:localBackends,
        ...(semanticFloor!==null?{semantic_floor:semanticFloor}:{}),review_order:ordered,review_revision:settings.revision,deadline_ms:Math.max(25,deadline-(performance.now()-time))},signal);
      result.metrics.ranking={strategy,formula:'rrf-v1',prior,route:fingerprint,usage,latency_ms:Math.round(performance.now()-rankingStarted)};
    }
    delete result.review_pool;
    const epochs = await this.canonical.call("health");
    if (
      epochs.policy_epoch !== result.snapshot.policy_epoch ||
      epochs.erasure_epoch !== result.snapshot.erasure_epoch
    )
      fail("SOURCE_CHANGED", "Memory changed during retrieval");
    await this.canonical.call("validate_packet", {
      snapshot_revision: result.snapshot.revision,
      policy_epoch: result.snapshot.policy_epoch,
      erasure_epoch: result.snapshot.erasure_epoch,
      record_ids: [
        ...result.assertions.map((a: Row) => a.version_id),
        ...result.conflicts.map((a: Row) => a.version_id),
        ...result.results.map((a: Row) => a.artifact_id),
      ],
    });
    result.workspace = p.model_route === 'cloud' && !policy.policy.allow_cloud_memory ? {generation:0,current:{freshness:'unknown'},unknown:['cloud_workspace_denied'],observations:[]} : this.workspace();
    result.snapshot.live_generation = result.workspace.generation;
    return result;
  }
  /** Live state filtered against the current collector policy at every read. */
  liveSnapshot() {
    const snapshot = this.live.snapshot();
    return {
      generation: snapshot.generation,
      observations: snapshot.observations.flatMap((o) => {
        const kept = this.permitted(o);
        return kept ? [kept] : [];
      }),
    };
  }
  workspace() {
    const snapshot = this.liveSnapshot(),
      fresh = snapshot.observations.filter((o) => o.freshness === "fresh");
    const session = snapshot.observations.find((o) => o.source === "session" && o.kind === "SESSION_STATE");
    const focus = fresh.find((o) => o.kind === "WINDOW_FOCUS"),
      address = focus?.properties.address;
    const window = address
      ? fresh.find(
          (o) =>
            o.source === "hyprland" &&
            o.properties.address === address &&
            // The focus event names the same address but is not the window.
            o.kind !== "WINDOW_FOCUS" &&
            !o.kind.endsWith("CLOSED"),
        )
      : undefined;
    const panes = fresh.filter(
      (o) =>
        o.kind === "TERMINAL_PANE" &&
        o.properties.osWindowFocused &&
        o.properties.tabActive &&
        o.properties.paneFocused,
    );
    // With several terminals running, the focused window's own process says which one it is.
    const pid = window?.properties.pid,
      own = pid === undefined ? panes : panes.filter((o) => o.properties.kittyPid === undefined || o.properties.kittyPid === pid);
    let pane =
      window &&
      /kitty/i.test(String(window.properties.appClass)) &&
      own.length === 1
        ? own[0]
        : undefined;
    // Pane numbers repeat between terminals; a shell or editor that names its terminal must name this one.
    const sameInstance = (o: LiveObservation) => o.properties.kittyPid === undefined || pane?.properties.kittyPid === undefined || o.properties.kittyPid === pane.properties.kittyPid;
    // An editor counts only for the window or the terminal pane it says it is in.
    const editors = window ? fresh.filter((o) => o.source === "editor" && typeof o.properties.path === "string" && /^DOCUMENT_(OPENED|FOCUSED|SAVED)$/.test(o.kind) &&
        (pane ? o.properties.kittyPaneId === pane.properties.paneId && sameInstance(o) : pid !== undefined && o.properties.kittyPaneId === undefined && o.properties.pid === pid)) : [],
      document = editors.length === 1 ? editors[0] : undefined;
    const shells = pane
      ? fresh.filter(
          (o) =>
            o.kind === "SHELL_STATE" &&
            o.properties.kittyPaneId === pane!.properties.paneId && sameInstance(o),
        )
      : [];
    const shell = shells.length === 1 ? shells[0] : undefined,
      cwd = shell?.properties.cwd || pane?.properties.cwd;
    const checkouts = cwd
      ? fresh.filter(
          (o) =>
            o.source === "repository" &&
            typeof o.properties.checkoutRoot === "string" &&
            (() => {
              const delta = relative(o.properties.checkoutRoot, String(cwd));
              return (
                delta === "" || (!delta.startsWith("..") && !isAbsolute(delta))
              );
            })(),
        )
      : [];
    return {
      ...snapshot,
      current: {
        window: window || null,
        pane: pane || null,
        shell: shell || null,
        document: document || null,
        cwd: cwd || null,
        checkout: checkouts.length === 1 ? checkouts[0] : null,
        freshness: window ? "fresh" : "unknown",
        ...(this.sessionLocked ? { reason: "locked" } : {}),
        ...(session ? { locked: session.properties.locked === true } : {}),
      },
      unknown: [
        ...(!window ? ["focused_window"] : []),
        ...(!pane ? ["terminal_pane"] : []),
        ...(!cwd ? ["working_directory"] : []),
        ...(checkouts.length !== 1 ? ["verified_checkout"] : []),
      ],
    };
  }
  async call(method: string, p: Row = {}, signal?: AbortSignal): Promise<any> {
    if(method==='curation_cancel'){
      const result=await this.canonical.call(method,p,signal);
      if(result.cancelled)this.review.cancel(p.job_id);
      return result;
    }
    if(method==='curation_configure'){
      const profile=profileSchema.parse({...this.reviewSettings.profile,...p.profile});
      const settings=await this.canonical.call(method,{...p,manifest:this.routeManifest(profile)},signal);
      this.reviewController.abort();this.reviewController=new AbortController();
      this.reviewSettings=settings;this.nextScan=0;this.extractor=undefined;
      await this.canonical.call('extraction_reconcile',{include_denied:true});
      return settings;
    }
    if(method==='models_probe'){
      const binding=bindingSchema.parse(p.binding||this.reviewSettings.profile.reviewModel);
      const settings=this.reviewSettings,guard=AbortSignal.any([AbortSignal.timeout(settings.profile.timeoutMs),this.reviewController.signal,...(signal?[signal]:[])]);
      let reservation:string|undefined;
      try {
        const probe=await this.review.router.probe(binding,'cloud_allowed',settings.profile.allowCloudCuration,guard,
          async(route,input)=>{const r=await this.canonical.call('curation_reserve',{task:'probe',config_revision:settings.revision,input,output:route.maxOutputTokens,route:route.fingerprint},guard);reservation=r.id;},
          Math.min(settings.profile.outputLimit, 1024));
        if(reservation&&probe.usage)await this.canonical.call('curation_settle',{id:reservation,input:probe.usage.inputTokens,output:probe.usage.outputTokens}).catch(()=>{});
        const {usage:_usage,...recorded}=probe;
        await this.canonical.call('curation_evaluation_record',{fingerprint:probe.route.fingerprint,dataset:'capability-probe',result:{...recorded,qualified:false}});
        return recorded;
      } catch (error: any) {
        if(reservation&&error?.usage)await this.canonical.call('curation_settle',{id:reservation,input:error.usage.inputTokens,output:error.usage.outputTokens}).catch(()=>{});
        throw error;
      }
    }
    if(method==='models_evaluate')return this.review.evaluate(p,this.reviewSettings,AbortSignal.any([this.reviewController.signal,...(signal?[signal]:[])]));
    if(method==='curation_apply'){
      const producer=await this.canonical.call('curation_producer',p,signal);
      for(const identity of Object.values(producer))await this.review.router.recheck(identity as any,signal);
    }
    if(method==='curation_run'&&!p.dry_run && (!this.configuration.enabled||this.configuration.paused))fail('POLICY_DENIED','Memory activity is paused');
    if (method === "configure") return this.configure(p as MemoryConfiguration);
    if (method === "retrieve" || method === "deep_recall") return this.retrieve(p,signal,method==="deep_recall");
    if (method === "workspace") return this.workspace();
    if (method === "embedding_impact_check") return this.embeddingImpact(p.host, p.model, signal!);
    if (method === "foreground") {
      if(p.active){this.reviewController.abort();this.reviewController=new AbortController();}
      this.foreground = Math.max(0, this.foreground + (p.active ? 1 : -1));
      return { foreground: this.foreground };
    }
    if (method === "health" || method === "doctor") {
      const host = ollamaHost(this.configuration.host);
      const cached = this.spaces.get(host);
      const fingerprint = cached && cached.model === this.configuration.embedding_model ? cached.fingerprint : "";
      const [canonicalHealth, embedding] = await Promise.all([
        this.canonical.call("health"),
        this.canonical.call("embedding_status", { host, fingerprint, cloud: this.cloudEmbeddings() }),
      ]);
      return {
        ...canonicalHealth,
        embedding,
        curation:{mode:this.reviewSettings.profile.mode,revision:this.reviewSettings.revision,model:this.reviewSettings.profile.reviewModel?.modelId,
          allow_cloud_curation:this.reviewSettings.profile.allowCloudCuration,busy:!!this.reviewWork,error:this.reviewError},
        extraction_model: this.reviewSettings.profile.overrides.extract?.modelId||this.configuration.extraction_model,
        extraction_provider: this.configuration.extraction_provider || 'ollama',
        embedding_model: this.configuration.embedding_model,
        embedding_provider: this.configuration.embedding_provider || 'ollama',
        extraction_error: this.extractionError || this.lastError,
        embedding_error: this.embeddingError,
        projection_errors: { ...this.projectionErrors },
        maintenance_error: this.maintenanceError,
        workspace: this.liveSnapshot(),
        collectors: this.collectors.length,
        coverage: this.coverage?.roots.map((root) => ({ source: this.coverage!.source, ...root })) || [],
      };
    }
    if (method === "retry") {
      this.embeddingRetryAt = 0;
      this.embeddingError = "";
      this.spaces.clear();
    }
    const result = await this.canonical.call(method, p, signal);
    if (method === "policy_update") await this.startCollectors();
    if (method === "collection_sensitivity") {
      if (p.sensitivity === "cloud_allowed") this.embeddingRetryAt = 0;
      this.notify({ type: "projection_progress", backend: "vector" });
    }
    return result;
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    this.suspend.stop();
    this.reviewController.abort();
    await this.collectorRpc?.close();
    this.controller.abort(new Error("Memory service closed"));
    for (const c of this.collectors) await c.stop();
    while (this.busy) await new Promise((r) => setTimeout(r, 10));
    await Promise.allSettled([
      this.graph?.close(),
      ...[...this.vectors.values()].map((v) => v.close()),
    ]);
    await Promise.allSettled([this.reviewWork,this.retentionWork]);
    this.vectorManifest?.close();
    await this.canonical.close();
  }
}
