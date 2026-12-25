import { apiGet, catalogOperations, type CatalogOperation } from './api-providers.ts';
import { modelEndpoints } from './model-catalog.ts';
import { ProviderComputer, computerTool, computerToolName } from './provider-computer.ts';
import { embeddingProviders } from './graph-memory/hosted-embeddings.ts';
import { platformAuth } from './provider-auth.ts';
import { buildIdentity } from './build-info.ts';
import { EventEmitter } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID, randomBytes } from 'node:crypto';
import { stat, realpath, readdir, open } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { join, isAbsolute, relative } from 'node:path';
import { homedir } from 'node:os';
import { Store } from './store.ts';
import { autoApprove, bypassCategory, categoryEnabled, reviewComplete } from './permissions.ts';
import type { Session, Settings, Message, Approval, Adapter, ProviderEvent, Provider, ModelOption, AgentActivity, RunCompletion, DraftView, Attachment } from './types.ts';
import { CodexAdapter, ClaudeAdapter, CliCompatibilityError, claudeRestrictedHelp, claudeTranscriptTitle, cliStartError, cliVersionCheck, codexThreadHasText, providerExecutable } from './providers.ts';
import { QuotaResume, isResumeCancelled, type QuotaOutcome } from './quota.ts';
import type { Hooks } from './providers.ts';
import { transportMessage, messagePage, messageChunk } from './transcript.ts';
import { mergeToolActivity } from './tool-activity.ts';
import { discoverProviderModels } from './models.ts';
import { actionDefinitions, validateAction, desktopAction, applications, windows, audioStatus, mediaStatus, exec } from './desktop.ts';
import { RpcProcess } from './wire.ts';
import { paths } from './paths.ts';
import { localOnly } from './tools/contracts.ts';
import { applyStockPalImport, previewStockPalImport } from './stock-import.ts';
import { OllamaAdapter, modelRoute, ollamaHost, ollamaModels, withOllamaCredential, isDirectOllama } from './ollama.ts';
import type { OllamaMessage, OllamaTool } from './ollama.ts';
import { orchestrationDefinitions, orchestrationOffer, orchestrate } from './orchestration.ts';
import { WebSearch, webDefinitions, webUrl, searchProviders } from './web.ts';
import type { SearchTrace } from './web.ts';
import { validConstraints } from './web-plan.ts';
import { boundedPlan, estimateTokens, type TurnPlan } from './context-plan.ts';
import { claudeTimeTools, Temporal, temporalGuidance, timeToolNames, validTimeArguments, type Acceptance } from './temporal-context.ts';
import { validTimeSettings, zoneList } from './time.ts';
import { Memory, memoryDefinitions } from './memory.ts';
import { defaultPersonality, personalityInstructions, personalityMaxLength, personalityPreview, validatePersonality, validateAssistantName, validateAvatar } from './personality.ts';
import { BehaviorPresets } from './behavior-presets.ts';
import { behaviorInstructions, builtinPostures, resolveBehavior, type ResolvedBehavior, type ToolCeiling } from './behavior.ts';
import { checkReply } from './style-checks.ts';
import { exportConversation } from './conversation-export.ts';
import { LocalModels } from './local-models.ts';
import { ModelChoiceList } from './model-choices.ts';
import { KnowledgeCollections, type CollectionAuthorization } from './knowledge-collections.ts';
import { ProfilePackages } from './profile-packages.ts';
import { projectConventions } from './project-instructions.ts';
import { validateAnswers, claudeQuestions } from './questions.ts';
import { SendQueue } from './send-queue.ts';
import { DelegationPings, boundedText } from './delegation-pings.ts';
import { ordinarySettings, busy, remoteError } from './execution.ts';
import type { RemoteExecution } from './execution.ts';
import { deviceRole, lapsed, limitedControlled, ownerControlled, type WorkingProfile } from './authority.ts';
import { Attachments } from './attachments.ts';
import { Organization } from './organization.ts';
import { PowerSessions } from './power.ts';
import { Diagnostics, healthReport } from './health.ts';
import { Utilities } from './utilities.ts';
import { Recovery } from './recovery.ts';
import { MemoryReview } from './memory-review.ts';
import { forkCodex, forkAntigravity } from './branching.ts';
import { Workflows, boundObservedCommand } from './workflows.ts';
import { Projects } from './projects.ts';
import { providerIds, isApiProvider, providerLabels, providerTraits } from './provider-catalog.ts';
import { ProviderCredentials, serviceCredentialIds } from './credentials.ts';
import { ApiAdapter, apiLabel, apiModels, portableApiHistory, type ApiAccess } from './api-providers.ts';
import { validateProviderOptions, providerSupports, perplexityRoute, getProviderDefinition, resolveProviderEndpoint } from './provider-registry.ts';
import { ChatConnections, credentialDestination, type ChatConnection } from './connections.ts';
import { clearRouteCache } from './workspace/policy.ts';
import { declared, endpointOrigin, validEndpoint } from './compatible-endpoint.ts';
import { Extensions, validServers } from './extensions.ts';
import { CustomTools, validTemplates } from './custom-tools.ts';
import { Spans } from './spans.ts';
import { ServiceManager, validateLocalServices } from './service-manager.ts';
import { CodeContext } from './code-context/service.ts';
import { BackgroundJobs } from './jobs.ts';
import { AntigravityAdapter, antigravityHistory } from './antigravity.ts';
import { TelemetryService } from './telemetry/service.ts';
import { Workbench, validWorkbenchSettings } from './workbench.ts';
import { TerminalService, terminalKeys } from './terminal/service.ts';
import { UsageLedger } from './usage.ts';
import { Skills } from './skills.ts';
import { providerManifest } from './provider-manifests.ts';
import { jevModels } from './evaluation-services.ts';
import { migrateProviderReferences, importProviderData } from './provider-import.ts';
import { ProviderFiles } from './artifacts/provider-files.ts';
import { HostedOutputs } from './artifacts/hosted-outputs.ts';
import { ConnectionTools } from './connection-tools.ts';
import { ProviderInferenceMount } from './provider-inference/mount.ts';
import { ProviderBridgeMount } from './provider-bridge/mount.ts';
import { WorkspaceHistory } from './workspace-history.ts';
import { McpOAuth } from './mcp-oauth.ts';
import { Setups } from './setups.ts';
import { Specialists } from './specialists.ts';
import { RemoteView } from './remote-view.ts';
import { MinecraftWorkspaceService } from './minecraft/service.ts';
import { gradleRunTool, mcpMinecraftToolDefinitions, mcpMinecraftToolNames, runGradleTool } from './minecraft/tools.ts';
import { Builds, receiptView } from './minecraft/builds.ts';
import { eligibility as minecraftEligibility, localTarget } from './minecraft/access.ts';
import { validCapabilities, workbenchFamilies } from './tools/contracts.ts';
import { configuration as telemetryConfiguration } from './telemetry/paths.ts';

const untitledSession = 'Untitled session';
/** One title rule for every client: trimmed, at most 100 characters, never blank. */
export const sessionTitle = (value: unknown) => String(value ?? '').trim().slice(0,100) || untitledSession;
/** Validates the desktop view record; cursor positions are clamped to the draft text. */
export function draftView(value: unknown, text: string): DraftView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid draft view');
  const v = value as Record<string, unknown>;
  const position = (n: unknown) => typeof n === 'number' && Number.isFinite(n) ? Math.min(text.length, Math.max(0, Math.trunc(n))) : 0;
  const offset = typeof v.anchorOffset === 'number' && Number.isFinite(v.anchorOffset) ? Math.max(-1e6, Math.min(1e6, Math.round(v.anchorOffset))) : 0;
  return { cursor: position(v.cursor), selectionStart: position(v.selectionStart), selectionEnd: position(v.selectionEnd),
    webSearch: v.webSearch === true, activityExpanded: v.activityExpanded === true,
    anchorId: typeof v.anchorId === 'string' && v.anchorId.length <= 200 ? v.anchorId : '', anchorOffset: offset, atEnd: v.atEnd !== false,
    focus: v.focus === 'composer' ? 'composer' : '' };
}
/**
 * Validates the choices "Save as my defaults" keeps for new general conversations, with the rules
 * project defaults follow; null clears them. Only the new-conversation dialog reads them: create()
 * never fills them in, so project, delegated, branched and phone-started conversations are unaffected.
 */
function conversationDefaults(value: unknown): Settings['conversationDefaults'] {
  if (value === null) return null;
  const keys = ['provider','model','effort','tools','temporary'];
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length || Object.keys(value).some(key => !keys.includes(key))) throw new Error('Invalid conversation defaults');
  const d = value as Record<string, any>;
  if (!(providerIds as readonly string[]).includes(d.provider)) throw new Error('Choose a supported provider');
  if (typeof d.tools !== 'boolean' || typeof d.temporary !== 'boolean') throw new Error('Invalid conversation defaults');
  for (const [key,max] of [['model',512],['effort',32]] as const) if (typeof d[key] !== 'string' || d[key].trim().length > max || /[\x00-\x1f\x7f]/.test(d[key])) throw new Error('Invalid default ' + key);
  const conversation = d.provider === 'ollama' || isApiProvider(d.provider);
  if (!conversation && d.tools) throw new Error('Desktop tools apply to API and Ollama conversations');
  if (conversation && d.effort.trim()) throw new Error('This provider uses the model’s default reasoning settings');
  if (isApiProvider(d.provider) && !d.model.trim()) throw new Error('Choose an API model or enter its model ID');
  if (d.temporary && d.tools) throw new Error('Temporary conversations cannot use desktop tools');
  return { provider: d.provider, model: d.model.trim(), effort: d.effort.trim(), tools: d.tools, temporary: d.temporary };
}

/** Said next to a list that could not be loaded again, while the earlier one is still shown. */
const olderList = (known: { models?: unknown[]; modelsAt?: number }) => known.models?.length ? ` The list${known.modelsAt ? ' from ' + new Date(known.modelsAt).toLocaleString() : ' loaded before'} is still shown.` : '';
export class Core extends EventEmitter {
  telemetry: TelemetryService;
  store: Store; settings: Settings; credentials: ProviderCredentials; adapters = new Map<string, Adapter>();
  attachments: Attachments; organization: Organization; projects: Projects;
  power: PowerSessions;
  diagnostics: Diagnostics; utilities: Utilities; recovery: Recovery; memoryReview: MemoryReview; workflows: Workflows;
  presets: BehaviorPresets;
  localModels: LocalModels;
  modelChoices: ModelChoiceList;
  collections: KnowledgeCollections;
  packages: ProfilePackages;
  extensions: Extensions;
  oauth: McpOAuth;
  workspaceHistory: WorkspaceHistory;
  setups = new Setups(this);
  specialists = new Specialists(this);
  customTools: CustomTools;
  /** A07: local services PAL may run, all of them off until chosen. */
  services = new ServiceManager(this);
  /** A03: the code index of the projects the person chose. */
  code = new CodeContext(this);
  /** M16: responsiveness spans, on only while the user measures. */
  spans = new Spans();
  /** A04: background work listed together, cancellable, and out of the way of replies. */
  jobs = new BackgroundJobs(this);
  /** Files, artifacts, images and runs attached to conversations. */
  workbench!: Workbench;
  /** Lazy Minecraft workspace recognizer, scoped LinkGrants, and bounded JAR worker. */
  minecraft!: MinecraftWorkspaceService;
  /** Broker-owned interactive terminals. */
  terminals!: TerminalService;
  /** View desktop for owner PMC Mobile phones (remote-view.ts). */
  remoteView!: RemoteView;
  /** One usage ledger for every client (usage.ts). */
  usage!: UsageLedger;
  /** Reviewed, versioned SKILL.md packages (skills.ts). */
  skills!: Skills;
  providerFiles: ProviderFiles;
  readonly hostedOutputs = new HostedOutputs(this);
  readonly connectionTools = new ConnectionTools(this);
  providerInference: ProviderInferenceMount;
  providerBridge: ProviderBridgeMount;
  providerComputer = new ProviderComputer(this);
  /** The clock: what models are told about now, the two clock tools, and when each turn happened (temporal-context.ts). */
  temporal: Temporal = new Temporal(this);
  chatConnections!: ChatConnections;
  private turnTimers = new Map<string, { started: number; provider: string; first: boolean }>();
  private stopRequests = new Map<string, number>();
  approvals = new Map<string, { value: Approval; resolve: (value: any) => void }>();
  tokens = new Map<string, string>(); partials = new Map<string, Message>();
  terminal = new Set<string>();
  pendingCompletions = new Map<string, ProviderEvent>();
  completions: RunCompletion[] = [];
  companionReplies: RunCompletion[] = [];
  // Per-turn message boundaries, including messages received before pinning.
  settledReplies = new Map<string, Set<string>>();
  deliveredReplies = new Map<string, Set<string>>();
  turnReplies = new Map<string, Message>();
  sending = new Set<string>();
  deleting = new Set<string>();
  private settingsEffects: Promise<unknown> = Promise.resolve();
  preparations = new Map<string, AbortController>();
  sendQueue: SendQueue;
  /** Delegated turns report back to the conversation that started them. */
  pings: DelegationPings;
  stopping = new Map<string, Promise<boolean>>();
  closed = false;
  web = new WebSearch(); webController = new AbortController(); memory: Memory;
  panels = { ui: false, overlay: false };
  attention: Record<'ui'|'overlay',{owner:'ui'|'overlay';sessionId:string;listening:boolean}> = {
    ui: { owner:'ui', sessionId:'', listening:false }, overlay: { owner:'overlay', sessionId:'', listening:false },
  };
  stopTimers = new Set<NodeJS.Timeout>();
  capabilities: any = {}; ticker: NodeJS.Timeout; flushTimer?: NodeJS.Timeout;
  generations = new Map<string, number>();
  remoteAuthority?: (execution: RemoteExecution, session: Session) => boolean;
  remoteProfile?: (deviceId: string) => WorkingProfile | undefined;
  remoteStatus: unknown = { enabled: false, connected: [] };
  private adapterRestricted = new Map<string, boolean>();
  factory: (s: Session, h: Hooks) => Adapter;
  modelLoader: (provider: Provider, host?: string, signal?: AbortSignal) => Promise<ModelOption[]>; modelGenerations = new Map<Provider,number>();
  /** Ends every model list still being read, when PAL closes; and the one of a provider, when a newer request replaces it. */
  private ending = new AbortController(); private modelLoads = new Map<Provider,AbortController>();
  nativeMemoryTurns = new Map<string, { text: string; turnId?: string; controller: AbortController; epoch: AbortSignal }>();
  /** Desktop turns their provider has not yet accepted; one that ends first returns to the draft. */
  unacknowledged = new Map<string, { turnId: string; messageId: string; text: string; attachmentIds: string[]; returned?: boolean }>();
  /** Automatic resume after a provider usage limit (broker/quota.ts). */
  quota = new QuotaResume(this);
  /** The request each conversation's current turn started from: what a usage-limit wait refers back to. */
  turnOrigins = new Map<string, { turnId?: string; messageId?: string; textLength?: number; attachmentIds?: string[]; images?: string[]; startedAt: number }>();
  memoryCaptures = new Set<Promise<unknown>>();
  constructor(store = new Store(), factory?: (s: Session, h: Hooks) => Adapter, modelLoader = discoverProviderModels) {
    super(); migrateProviderReferences(store); this.store = store; this.settings = store.settings(); this.credentials = new ProviderCredentials(join(store.directory, 'credentials')); this.web.credentials = this.credentials; this.modelLoader = modelLoader === discoverProviderModels ? (provider, host, signal) => isApiProvider(provider) ? apiModels(provider, this.apiAccess(provider), 'chat', signal) : discoverProviderModels(provider,host) : modelLoader;
    this.telemetry = new TelemetryService(() => { if (!this.closed) this.changed(); }, (process.env.PAL_MC_RUNTIME_DIR || process.env.PAL_RUNTIME_DIR) ? paths().runtime : undefined);
    this.power = new PowerSessions({ sessions: () => this.store.sessions(), changed: () => { if (!this.closed) this.changed(); }, stop: id => this.stopAndClose(id) });
    this.attachments = new Attachments(store); this.organization = new Organization(store, () => this.changed());
    this.projects = new Projects(this);
    this.minecraft = new MinecraftWorkspaceService(this);
    this.diagnostics = new Diagnostics(this); this.utilities = new Utilities(this); this.recovery = new Recovery(this); this.memoryReview = new MemoryReview(this); this.workflows = new Workflows(this);
    // RC-04: observed edits make earlier passing checks in the same folder stale.
    this.telemetry.edited = (path, at) => this.workflows.observeEdit(path, at, 'telemetry');
    this.presets = new BehaviorPresets(store, () => { if (!this.closed) this.changed(); });
    this.localModels = new LocalModels(this); this.modelChoices = new ModelChoiceList(this);
    this.collections = new KnowledgeCollections(this);
    this.packages = new ProfilePackages(this);
    this.extensions = new Extensions(this); this.oauth = new McpOAuth(this);
    this.customTools = new CustomTools(this);
    this.spans.configure(this.settings.responsiveness);
    this.workspaceHistory = new WorkspaceHistory(this);
    this.memory = new Memory(store, () => this.settings, () => { if (!this.closed) this.changed(); });
    this.memory.observed = (observation, current) => { if (!this.closed) this.workspaceHistory.observe(observation, current); };
    this.memory.policyChanged = policy => { if (!this.closed) this.workspaceHistory.configure(policy); };
    if (this.memory.historyPolicy) this.workspaceHistory.configure(this.memory.historyPolicy);
    this.factory = factory || ((s, h) => s.provider === 'codex' ? new CodexAdapter(s,h) : s.provider === 'claude' ? new ClaudeAdapter(s,h) : s.provider === 'antigravity' ? new AntigravityAdapter(s,h) : this.conversationAdapter(s,h,{
      load: () => this.store.get<OllamaMessage[]>((isApiProvider(s.provider) ? 'api:' : 'ollama:') + s.id, []),
      ...this.telemetryContext(s.id),
      save: messages => this.store.set((isApiProvider(s.provider) ? 'api:' : 'ollama:') + s.id, messages),
      tools: () => this.toolsFor(s.id), call: (name, args, signal) => {
        // The span names the tool's family only, such as web, memory or ext.
        const end = this.spans.start('tool', String(name).split('_')[0]);
        return this.callTool(s.id, name, args, signal).then(value => { end(); return value; }, error => { end(signal.aborted ? 'stopped' : 'failed'); throw error; });
      },
      prepare: (text, signal, budget, route) => {
        // A delegation update is PAL's text, not the user's: it recalls nothing and is not captured.
        const delegation = this.pings.isDelegationTurn(s.id, this.store.session(s.id).turnId);
        if (!delegation && this.settingsFor(s.id).memory.enabled && this.memory.active() && !this.withheld(s.id, 'recall')) { const end = this.spans.start('memory'); return this.recalling(s.id, () => this.memory.context(s, text, signal, budget, route, this.memoryWritable(s.id), () => this.memoryAuthorized(s.id, false, signal))).then(value => { end(); return value; }, error => { end(signal.aborted ? 'stopped' : 'failed'); throw error; }); }
        this.memory.recordOutcome(s.id, { outcome: 'disabled', reason: delegation ? 'delegation_turn' : this.memoryOffReason(s.id), budgetTokens: budget || 0, route: route || 'unknown' });
        return Promise.resolve('');
      },
      memorySignal: () => this.memory.controller.signal,
      inference: active => this.memory.service.call('foreground',{active}),
      memoryActive: () => this.settingsFor(s.id).memory.enabled && this.memory.active(),
      memoryRestricted: () => !this.settingsFor(s.id).memory.allowCloudMemory,
      completed: (text, answer, signal) => !this.pings.isDelegationTurn(s.id, this.store.session(s.id).turnId) && this.settingsFor(s.id).memory.enabled && this.memoryWritable(s.id) ? this.memory.capture(s, text, answer, signal, () => this.memoryAuthorized(s.id, true, signal)) : Promise.resolve(),
      search: (query, signal, constraints) => { if (!this.settingsFor(s.id).webSearch.enabled) throw new Error('Web scope denied'); return this.webCall('web_search', { query, ...(constraints || {}) }, signal, s.id); },
      plan: plan => this.recordPlan(s.id, plan),
      delegationUpdates: () => this.settings.delegationUpdates,
      temporal: budget => this.temporal.request(s.id, budget),
      temporalLayer: request => this.temporal.layer(s.id, request),
      prepareTools: signal => this.workbench.prepare(s.id, signal),
      restrict: (messages, signal) => this.workbench.restrict(s.id, messages, signal),
      media: (refs, signal) => this.workbench.mediaFor(s.id, refs, signal),
      options: () => this.store.session(s.id).modelOptions || {},
      conventions: async () => {
        const row = this.store.db.prepare('SELECT data FROM projects WHERE cwd=?').get(this.store.session(s.id).cwd);
        return row && JSON.parse(String(row.data)).conventions ? projectConventions(this.store.session(s.id).cwd) : { text: '', files: [] };
      },
      pinned: async (text, signal, budget) => {
        const session = this.store.session(s.id);
        return this.workbench.pins.resolve(session, text, signal, budget);
      },
      documents: async (text, signal, budget) => {
        const session = this.store.session(s.id);
        if (session.temporary || !this.collections.bound(session).length) return { text: '' };
        const route = isApiProvider(session.provider) ? 'cloud' : (await modelRoute(session.ollama!.host, session.model, signal)).route;
        const packet = await this.collections.context(session, text, budget, route, signal);
        const usedNames = new Set((packet.detail?.collections || []) as string[]);
        const hasLocalOnly = this.collections.bound(session).some(c => (!usedNames.size || usedNames.has(c.name)) && !c.allowCloud);
        let currentRoute = route;
        return {...packet, ...(hasLocalOnly ? { restricted: localOnly } : {}), authorize: async () => {
          currentRoute = isApiProvider(session.provider) ? 'cloud' : (await modelRoute(session.ollama!.host,session.model,signal)).route;
          if (packet.text && !this.collections.authorizeContext(this.store.session(s.id),packet.authorization,currentRoute)) throw new Error('Collection access changed before dispatch');
        }, assert: () => {
          if (packet.text && !this.collections.authorizeContext(this.store.session(s.id),packet.authorization,currentRoute)) throw new Error('Collection access changed before dispatch');
        }};
      },
    }));
    this.sendQueue = new SendQueue(this);
    this.pings = new DelegationPings(this);
    this.memory.eraseDelegations = (sessions, matches) => this.pings.erase(sessions, matches);
    this.memory.eraseTiming = (sessionId, messageIds) => this.temporal.erase(sessionId, messageIds);
    this.memory.taskBinding = session => this.workflows.taskBinding(session);
    for (const s of store.sessions()) if (['starting','working','waiting','stopping'].includes(s.status)) {
      s.status = 'interrupted'; delete s.activity;
      s.agents = s.agents?.map(a => this.agentActive(a) ? {...a, status:'interrupted', updated:Date.now()} : a); s.error = 'PAL restarted. The previous turn was not replayed.'; store.saveSession(s);
      for (const agent of s.agents || []) if (agent.status === 'interrupted') this.recordAgent(s.id,agent);
    }
    // Idle parents can also have children that were running when the broker exited.
    for (const s of store.sessions()) if (s.agents?.some(a => a.delegatedTurnId && this.agentActive(a))) {
      for (const agent of s.agents) if (agent.delegatedTurnId && this.agentActive(agent)) {
        agent.status = 'interrupted'; agent.updated = Date.now(); this.recordAgent(s.id, agent);
      }
      store.saveSession(s);
    }
    // Usage-limit waits are recovered on their own terms; every other interrupted turn keeps the handling above.
    this.quota.codexHistory = codexThreadHasText;
    this.quota.antigravityHistory = async (_cwd, nativeId, _marker, claimedAt) => {
      try {
        const list = await antigravityHistory(AbortSignal.timeout(5000));
        const match = list.find((item: any) => item?.id === nativeId);
        if (!match) return undefined;
        if (claimedAt !== undefined && typeof match.updated === 'number') {
          return match.updated >= claimedAt;
        }
        return undefined;
      } catch {
        return undefined;
      }
    };
    this.quota.recover();
    for (const s of store.sessions()) { this.sendQueue.recover(s.id); this.temporal.recover(s.id); }
    this.pings.recover();
    this.completions=store.get<any[]>('completionInbox',[]).flatMap(row=>{const message=store.messageById(row.messageId);try{const s=store.session(row.sessionId);return[{...row,message:message||{id:'',sessionId:s.id,role:'assistant',text:'This run finished without a final message.',time:row.time}}];}catch{return[];}});
    // Last, so its restart recovery can describe state that every other service already provides.
    this.chatConnections=new ChatConnections(this);
    this.memory.service.readConnection=id=>this.chatConnections.get(id);
    this.memory.service.embeddingAccess=(provider,id)=>this.accountAccess(provider,id);
    this.chatConnections.addDependencyCheck(connection=>{
      if(this.settings.workbench.imageConnections.some(c=>c.providerAccountId===connection.id))return 'Select another account in the image connection before removing this account';
      if(this.settings.workbench.helper?.connectionId===connection.id||this.settings.workbench.vision?.connectionId===connection.id)return 'Choose another helper account before removing this connection';
      if(this.specialists?.list().specialists.some(item=>item.connectionId===connection.id))return 'Choose another account for the specialists that use this connection before removing it';
      if(this.settings.memory.embeddingConnectionId===connection.id) return 'Choose another embedding account before removing this connection';
      if(this.settings.memory.extractionConnectionId===connection.id) return 'Choose another memory extraction account before removing this connection';
      return this.memory.service.usesBinding('connection:'+connection.id)
        ?'Change the memory task binding in Knowledge settings before removing this connection.':undefined;
    });
    this.workbench=new Workbench(this);
    this.workbench.changes.protectedFile = path => this.minecraft.protectedJar(path);
    this.terminals=new TerminalService(this.store);
    this.remoteView=new RemoteView(this);
    this.usage=new UsageLedger(this);
    this.skills=new Skills(this);
    this.providerFiles=new ProviderFiles(this);
    this.providerInference=new ProviderInferenceMount(this);
    this.providerBridge=new ProviderBridgeMount(this);
    // Screen frames carry base/rev revisions; a client that misses one (coalesced under backpressure) rereads a snapshot.
    this.terminals.on('screen',(id:string,frame:any)=>this.emit('terminal',{id:'terminal:'+id+':screen',kind:'screen',terminalId:id,frame}));
    this.terminals.on('state',(id:string,terminal:any)=>this.emit('terminal',{id:'terminal:'+id+':state',kind:'state',terminalId:id,terminal}));
    this.terminals.on('scroll',(id:string,scroll:any)=>this.emit('terminal',{id:'terminal:'+id+':scroll',kind:'scroll',terminalId:id,scroll}));
    this.terminals.on('removed',(id:string)=>this.emit('terminal',{id:'terminal:'+id+':state',kind:'removed',terminalId:id}));
    this.flush();
    this.ticker = setInterval(() => void this.checkTimers(), 1000); this.ticker.unref();
    this.collections.syncWatchers();
    void this.telemetry.configure(this.settings.telemetry);
    void this.minecraft.runs.sync().catch(() => {});
  }
  /** How an API adapter reaches its provider. A compatible endpoint's key is used only for its own origin. */
  apiAccess(provider: import('./provider-catalog.ts').ApiProvider, sessionId?: string): ApiAccess {
    const session = sessionId ? this.store.session(sessionId) : undefined;
    return this.accountAccess(provider, session?.connectionId);
  }
  accountAccess(provider: import('./provider-catalog.ts').ApiProvider, connectionId?: string): ApiAccess {
    if (!connectionId) return provider === 'compatible' ? this.endpointAccess(this.settings.compatible) : {key: () => this.credentials.key(provider)};
    const account = this.chatConnections.get(connectionId, provider), ref = 'connection:' + account.id;
    const revision = this.credentials.credentialRevision(ref);
    const check = () => {
      if (this.chatConnections.get(connectionId, provider).revision !== account.revision || this.credentials.credentialRevision(ref) !== revision)
        throw new Error('The provider account changed. Review its current settings and retry.');
    };
    const endpoint = account.compatible!, token=platformAuth(account);
    return {...(token ? {token:async()=>{ check(); const value=await token(); check(); return value; }} : {}), key: () => { check(); return token?'platform-identity':this.credentials.key(provider, credentialDestination(account), ref); },
      endpoint: () => {check(); return endpoint;},
      route: () => {check(); return {baseUrl:endpoint.baseUrl, variant:provider==='compatible'?(account.task?.dialect==='responses'?'responses':'chat'):account.variant, deployment:account.deployment, apiVersion:account.apiVersion, organization:account.organization, project:account.project};},
      ...(provider==='litellm'&&account.variant==='bridge'?{
        localBridgeChat:(request:any,signal:AbortSignal,delta?:(text:string)=>void)=>{check();return this.providerBridge.service.chat({connectionId:account.id,connectionRevision:account.revision,...request},signal,delta);},
        localBridgeEmbeddings:async(model:string,input:string[],dimensions:number|undefined,signal:AbortSignal)=>{check();return (await this.providerBridge.service.embeddings({connectionId:account.id,connectionRevision:account.revision,model,input,...(dimensions?{dimensions}:{})},signal)).vectors;},
      }:{}),};
  }
  private accountCatalogs = new Map<string, {revision:string; models:ModelOption[]}>();
  ollamaKey(connectionId?: string){
    const ref=connectionId?'connection:'+connectionId:undefined;
    return ()=>this.credentials.key('ollama_cloud',connectionId?'https://ollama.com':undefined,ref);
  }
  private ollamaCatalog(host:string,connectionId?:string){return withOllamaCredential(this.ollamaKey(connectionId),()=>this.modelLoader('ollama',host));}
  async accountModels(connection: ChatConnection,operation:CatalogOperation='chat',signal?:AbortSignal) {
    if(!catalogOperations.includes(operation))throw new Error('Choose a supported model catalog operation');
    if(connection.kind==='ollama'&&operation==='embed')return withOllamaCredential(this.ollamaKey(connection.id),()=>ollamaModels(connection.ollama!.host,'embedding'));
    if (connection.kind === 'ollama') return this.ollamaCatalog(connection.ollama!.host,connection.id);
    if (connection.kind === 'litellm' && connection.variant === 'bridge') return Object.assign([] as ModelOption[],{unlisted:true});
    const ref = 'connection:' + connection.id;
    const revision = connection.revision + '/' + this.credentials.credentialRevision(ref);
    const access = this.accountAccess(connection.kind, connection.id);
    const models = await apiModels(connection.kind, access,operation,signal?AbortSignal.any([signal,this.ending.signal]):this.ending.signal);
    access.key(); // Recheck identity after the response.
    if(operation==='chat')this.accountCatalogs.set(connection.id, {revision, models});
    return models;
  }
  private catalogForAccount(provider:import('./provider-catalog.ts').ApiProvider,connectionId?:string):ModelOption[] {
    if (!connectionId) return this.capabilities[provider]?.models || [];
    const account=this.chatConnections.get(connectionId,provider), cached=this.accountCatalogs.get(connectionId);
    const revision=account.revision+'/'+this.credentials.credentialRevision('connection:'+connectionId);
    return cached?.revision===revision?cached.models:[];
  }
  private validateEffort(provider:import('./provider-catalog.ts').ApiProvider,model:string,effort:string,connectionId?:string) {
    if(provider==='perplexity') {perplexityRoute(model,effort || undefined);return;}
    if (!effort) return;
    const definition=getProviderDefinition(provider), option=definition.optionsSchema.find(field=>field.key==='reasoningEffort');
    const catalog=connectionId||this.capabilities[provider]?.modelsStatus==='ready'?this.catalogForAccount(provider,connectionId):[];
    const choices=catalog?.find((entry:ModelOption)=>entry.id===model)?.efforts;
    // A model's own list is the authority: OpenRouter names more levels for some models than for others.
    if(!option || !choices?.some((e:{id:string})=>e.id===effort))
      throw new Error('Use the model’s default reasoning settings or choose an advertised effort');
  }
  apiModelGate(provider: import('./provider-catalog.ts').ApiProvider, model: string, connectionId: string|undefined, feature: 'local-tools'|'images') {
    const account = connectionId ? this.chatConnections.list().find(c=>c.id===connectionId && c.kind===provider) : undefined;
    if (connectionId && !account) return false;
    if (provider === 'compatible') return (account?.compatible || this.settings.compatible)[feature === 'images' ? 'images' : 'tools'];
    const entry = this.catalogForAccount(provider,connectionId).find(modelOption=>modelOption.id===model);
    if(entry?.capabilities?.includes('no-'+feature))return false;
    return providerSupports(provider, feature, {variant:account?.variant, connectionCapabilities:account?.compatible ? [ ...(account.compatible.tools?['local-tools']:[]), ...(account.compatible.images?['images']:[]) ] : undefined,modelCapabilities:entry?.capabilities?.map((c:string)=>c==='tools'?'local-tools':c==='vision'?'images':c)}) === true;
  }
  endpointAccess(endpoint: import('./types.ts').CompatibleEndpoint,connectionId?:string): ApiAccess {
    if(connectionId) return this.accountAccess('compatible',connectionId);
    return {key:()=>this.credentials.key('compatible',endpointOrigin(endpoint.baseUrl)),endpoint:()=>endpoint};
  }
  /**
   * A conversation's own catalog: its Ollama host's, its named connection's, or the provider's. A
   * conversation on a named connection never gets the default endpoint's list (MOB-001).
   */
  async sessionModels(s: Session): Promise<ModelOption[]> {
    if (s.provider === 'ollama') return withOllamaCredential(this.ollamaKey(s.connectionId),()=>ollamaModels(s.ollama!.host));
    if (isApiProvider(s.provider) && s.connectionId) return this.accountModels(this.chatConnections.get(s.connectionId, s.provider));
    return this.refreshProviderModels(s.provider);
  }
  /** M13: whether a conversation's provider takes tool calls; a compatible endpoint only if declared. */
  toolCalling(s: Session) { if (!isApiProvider(s.provider)) return true; try { return this.apiModelGate(s.provider,s.model || '',s.connectionId,'local-tools'); } catch { return false; } }
  conversationAdapter(s: Session, h: Hooks, context: import('./ollama.ts').OllamaContext): Adapter {
    if (isApiProvider(s.provider)) {
      const provider=s.provider,model=this.catalogForAccount(provider,s.connectionId).find(m=>m.id===s.model);
      const endpoint=this.chatConnections.endpoint(s),limits=provider==='compatible'?{contextLength:endpoint.contextLength||undefined,maxOutputTokens:endpoint.maxOutputTokens||undefined}:{contextLength:model?.contextLength,maxOutputTokens:model?.maxOutputTokens};
      const accountRevision=s.connectionId?this.chatConnections.get(s.connectionId,provider).revision:0;
      const credentialRevision=this.credentials.credentialRevision(s.connectionId?'connection:'+s.connectionId:'provider:'+provider);
      // Files the provider's own code made: kept with the conversation, from the account that made them.
      const captureFiles=async(files:import('./artifacts/hosted-outputs.ts').HostedFile[],signal:AbortSignal)=>{
        const check=()=>{
          const current=this.store.session(s.id);
          if((current.connectionId||undefined)!==(s.connectionId||undefined)||(s.connectionId?this.chatConnections.get(s.connectionId,provider).revision:0)!==accountRevision||this.credentials.credentialRevision(s.connectionId?'connection:'+s.connectionId:'provider:'+provider)!==credentialRevision)throw new Error('the account changed');
          if(limitedControlled(current)||current.remote&&!this.remoteAuthority?.(current.remote,current))throw new Error('a restricted remote turn');
        };
        const access=this.accountAccess(provider,s.connectionId);
        return this.hostedOutputs.capture(files,{sessionId:s.id,provider,connectionId:s.connectionId,base:resolveProviderEndpoint(provider,access.route?.()),key:access.token?await access.token():access.key(),turnId:this.store.session(s.id).turnId,fetch:access.fetch,check},signal);
      };
      return new ApiAdapter(s,h,context,{canUseImages:()=>this.apiModelGate(provider,s.model,s.connectionId,'images'),...(['anthropic','openai','google'].includes(provider)?{captureFiles}:{}),...this.apiAccess(provider,s.id),fileParts:ids=>this.providerFiles.historyParts(s.id,ids)},limits);
    }
    if (s.provider === 'ollama') {const adapter=new OllamaAdapter(s,h,context);adapter.accountKey=this.ollamaKey(s.connectionId);return adapter;}
    throw new Error('Unsupported conversation provider');
  }
  telemetryContext(id:string){
    let epoch=-1;
    return {telemetry:async()=>{epoch=this.telemetry.epoch;const s=this.store.session(id);return !this.settings.paused&&ownerControlled(s)?this.telemetry.report(s.cwd):'';},
      telemetryValid:()=>epoch===this.telemetry.epoch&&!this.settings.paused&&!this.telemetry.paused};
  }
  stateRevision=0;
  /** State fan-out pacing: the first change after a quiet period goes out at once; a burst collapses into one snapshot per interval. */
  static readonly stateInterval=100;
  stateTimer?:NodeJS.Timeout; stateDirty=false; lastStateEmit=0;
  changed() {
    this.stateRevision++;
    if (this.closed) return;
    this.workflows?.sweep();
    this.emit('changed');
    const elapsed=Date.now()-this.lastStateEmit;
    if (!this.stateTimer && elapsed>=Core.stateInterval) { this.emitState(); return; }
    this.stateDirty=true;
    if (!this.stateTimer) { this.stateTimer=setTimeout(()=>{ this.stateTimer=undefined; if (this.stateDirty && !this.closed) this.emitState(); }, Math.max(0,Core.stateInterval-elapsed)); this.stateTimer.unref(); }
  }
  emitState() { this.stateDirty=false; this.lastStateEmit=Date.now(); this.emit('state', this.snapshot()); }
  /** A notice or interface command describes the state it follows: a snapshot still pending goes out first. */
  override emit(event: string|symbol, ...args: any[]): boolean {
    if ((event==='notice'||event==='ui') && this.stateDirty && !this.closed) this.emitState();
    return super.emit(event, ...args);
  }
  private snapshotFields = new Map<string, string>();
  private snapshotFieldRevision = -1;
  snapshot() {
    const state: any = this.snapshotData();
    const fields = new Map<string,string>();
    // Keep headroom for the RPC/event envelope and bound UTF-8 bytes, not JS characters.
    while(Buffer.byteLength(JSON.stringify(state)) > 12*1024*1024) {
      const candidates=Object.keys(state).filter(key=>!['version','revision','hydration'].includes(key)).map(key=>({key,json:JSON.stringify(state[key])})).filter(item=>item.json!==undefined).sort((a,b)=>Buffer.byteLength(b.json)-Buffer.byteLength(a.json));
      const largest=candidates[0];if(!largest)throw new Error('Snapshot metadata exceeds transport budget');
      fields.set(largest.key,largest.json);delete state[largest.key];
    }
    this.snapshotFields=fields;this.snapshotFieldRevision=state.revision;
    state.hydration={version:1,fields:[...fields.keys()]};
    return state as ReturnType<Core['snapshotData']> & {hydration:{version:number;fields:string[]}};
  }
  private snapshotField(p: any) {
    if(p.revision!==this.stateRevision||p.revision!==this.snapshotFieldRevision)throw remoteError('REVISION_CONFLICT','Snapshot changed; reload state before hydrating.');
    const text=this.snapshotFields.get(p.field);
    if(text===undefined||!Number.isSafeInteger(p.offset)||p.offset<0||p.offset>text.length)throw new Error('Invalid snapshot field page');
    let end=Math.min(text.length,p.offset+32768);
    if(end<text.length&&/[\uD800-\uDBFF]/.test(text[end-1]))end--;
    return {version:1,revision:p.revision,field:p.field,offset:p.offset,text:text.slice(p.offset,end),next:end<text.length?end:null};
  }
  private snapshotData() { const credentials = this.credentials.status(); this.completions=this.completions.map(c=>{let message=this.store.messageById(c.message.id)||c.message;if(message.text.length>16000){let end=16000;if(/[\uD800-\uDBFF]/.test(message.text[end-1]))end--;message={...message,text:message.text.slice(0,end)+'\n\n[Long reply — open the conversation to read more.]',truncated:true} as RunCompletion['message'];}return{...c,message}});return { version: 1, revision:this.stateRevision, sessions: this.store.snapshotSessions(Object.values(this.attention).map(a=>a.sessionId)).map(session=>{const waiting=this.pings.waiting(session.id);return waiting?{...session,pendingUpdates:waiting}:session;}), sessionCount:this.store.sessionCount(),sessionCatalogRevision:this.store.catalogRevision,recoveryWarning:this.recovery.warning,recoveryPending:this.recovery.pending,recoveryBackup:this.recovery.backupState(), power:this.power.snapshot(), folders:this.store.folders(), bookmarks:this.store.bookmarks(),navigation:this.store.get('navigation',{favorites:[],recents:[]}), settings: this.settings, telemetry: this.telemetry.status, webSearchCredentials:{perplexity:credentials.perplexity,google_search:credentials.google_search}, settingsRevision:this.store.get('settingsRevision','0'), remote: this.remoteStatus, personality: { defaultText: defaultPersonality, maxLength: personalityMaxLength }, behaviorPresets:this.presets.summary(), modelPull:this.localModels.snapshot(), collectionJob:this.collections.snapshot(), extensions:this.extensions.snapshot(), customTools:this.customTools.snapshot(), jobs:this.jobs.snapshot(), workbench:this.workbench.summary(), memory: this.memory.summary(), minecraftRuns: this.minecraft.runs.view(), approvals: [...this.approvals.values()].map(a => a.value), completions: this.completions, companionReplies: this.companionReplies, capabilities: this.capabilities, providerTraits, providerOrder: [...providerIds], actions: actionDefinitions, timers: this.store.timers(), activity: this.store.activities(), panels: {...this.panels}, attention: structuredClone(this.attention) }; }
  settingsFor(id: string): Settings {
    const session = this.store.session(id), execution = session.remote;
    if (execution && (!this.remoteAuthority?.(execution, session) || lapsed(execution))) throw remoteError('AUTH_REVOKED', 'Remote authority expired or was revoked. Detach locally to continue.');
    const owner=!!execution&&deviceRole(execution.role)==='owner';
    const settings=ordinarySettings(this.settings, execution, owner?this.remoteProfile?.(execution!.deviceId):undefined),power=this.power.effective(session);
    // A limited phone reaches memory only through a granted memory server; an owner phone uses the desktop's.
    if (execution && !owner && session.provider !== 'ollama' && !execution.memoryHosts?.some(host => ollamaHost(host) === ollamaHost(settings.ollama.host))) settings.memory = {...settings.memory, enabled:false};
    return {...settings,bypassCliPermissions:settings.bypassCliPermissions||power.cli,bypassComputerPermissions:settings.bypassComputerPermissions||power.computer,...(session.temporary?{memory:{...settings.memory,enabled:false},profile:'manual' as const,categories:[],grants:[]}: {})};
  }
  private async retireAccountSession(id:string) {
    const conflict=remoteError('REVISION_CONFLICT','This conversation’s account changed. Review the current destination before sending.');
    this.preparations.get(id)?.abort(conflict);
    if(!busy(this.store.session(id))) {await this.disconnect(id);return;}
    this.abortActions(id,conflict);
    this.cancelApprovals(id);
    const adapter=this.adapters.get(id);
    this.adapters.delete(id);
    // The change can arrive from a callback within the current send. Closing is asynchronous
    // so it never waits on the same preparation that is still returning from this edit.
    if(adapter)void adapter.interrupt().catch(()=>{}).finally(()=>adapter.close()).catch(()=>{});
  }
  async disconnect(id: string) {
    this.providerComputer.stop(id);
    const s = this.store.session(id); if (busy(s)) throw remoteError('SESSION_BUSY', 'Stop the active turn first.');
    this.abortActions(id, new Error('Session disconnected'));
    this.terminal.add(id); this.generations.set(id, (this.generations.get(id) || 0) + 1);
    const adapter = this.adapters.get(id); this.adapters.delete(id); this.adapterRestricted.delete(id);
    for (const [token, sessionId] of this.tokens) if (sessionId === id) this.tokens.delete(token);
    try { await adapter?.close(); } catch(error) { if(adapter)this.adapters.set(id,adapter); throw error; } return true;
  }
  async sendRemote(p: any, execution: RemoteExecution, beforeAccept?:()=>void, onDispatched?:()=>void, onAccepted?:()=>void, onRejected?:()=>void) {
    const initial=this.store.session(p.id);
    // The moment and zone this message is read in are fixed here, before any preparation; a queued one keeps its own.
    if(!p.timing)p={...p,timing:this.temporal.accept(initial,'human-mobile',{device:p.clientContext?.timeZone})};
    // W10: a phone sends the desktop draft's attachments only as it reviewed them (IDs and content digests).
    const reviewed=(attachments:Attachment[]|undefined)=>JSON.stringify((attachments||[]).map(a=>[a.id,a.sha256]))===JSON.stringify((p.desktopAttachments||[]).map((a:any)=>[a.id,a.sha256]));
    if(!p.queuedMessageId && (initial.draftAttachments?.length||p.desktopAttachments?.length) && !reviewed(initial.draftAttachments))throw remoteError('REVISION_CONFLICT',p.desktopAttachments===undefined?'This desktop draft has attachments. Review or send it from the desktop before sending from mobile.':'The desktop draft attachments changed. Review them again before sending.');
    if (!p.queuedMessageId && this.sendQueue.shouldQueue(initial)) {
      if(p.desktopAttachments?.length)throw remoteError('SESSION_BUSY','Queued messages carry text only. Send this draft with its desktop attachments when the current turn ends, or remove them.');
      return this.sendQueue.add(p, execution, beforeAccept, onAccepted);
    }
    if (this.deleting.has(p.id) || this.sending.has(p.id) || this.stopping.has(p.id) || busy(initial)) throw remoteError('SESSION_BUSY', 'This session is busy.');
    this.sending.add(p.id);
    const preparation=new AbortController();this.preparations.set(p.id,preparation);
    try {
      // A limited phone's turn always starts a fresh, restricted provider launch. An owner phone continues with
      // the desktop's launch policy, so an adapter already running unrestricted is kept (handoff §6.6).
      const owner=deviceRole(execution.role)==='owner';
      if (!owner || this.adapterRestricted.get(p.id) !== false) await this.disconnect(p.id);
      preparation.signal.throwIfAborted();
      const session = this.store.session(p.id);
      if ((!p.queuedMessageId && (session.draftRevision || '0') !== p.expectedDraftRevision) || (session.configRevision || '0') !== p.expectedConfigRevision) throw remoteError('REVISION_CONFLICT', 'The desktop draft or configuration changed.');
      if (!p.queuedMessageId && !reviewed(session.draftAttachments)) throw remoteError('REVISION_CONFLICT', 'The desktop draft attachments changed. Review them again before sending.');
      if (!this.remoteAuthority?.(execution, session)) throw remoteError('AUTH_REVOKED','Remote authority changed.');
      this.updateSession(p.id, { remote:structuredClone(execution), effectivePolicy:owner?'desktop':['ollama','claude'].includes(session.provider)||isApiProvider(session.provider)?'restricted':'unknown', turnId:p.turnId });
      return await this.prepareTurn(p,preparation.signal,beforeAccept,onDispatched,onAccepted,onRejected);
    } finally { if(this.preparations.get(p.id)===preparation)this.preparations.delete(p.id);this.sending.delete(p.id); this.sendQueue.kick(p.id); this.pings.kick(p.id); }
  }
  draft(id: string, text: string, expectedRevision?: string, scroll?: number, attachmentIds?:unknown, view?:unknown) {
    const session = this.store.session(id);
    if (typeof text !== 'string' || text.length > 100000) throw new Error('Invalid draft');
    if (expectedRevision !== undefined && expectedRevision !== (session.draftRevision || '0')) throw remoteError('REVISION_CONFLICT', 'Draft changed on another client. Your local draft is retained.');
    const draftAttachments=attachmentIds===undefined?session.draftAttachments:this.attachments.resolve(id,attachmentIds);
    const views=view===undefined?{}:{view:draftView(view,text)};
    // Moving between the compact panel and the workspace keeps the session's place in recent order.
    if(view!==undefined&&text===session.draft&&JSON.stringify(draftAttachments||[])===JSON.stringify(session.draftAttachments||[])){
      const saved={...session,...views,...(scroll === undefined ? {} : {scroll})};this.store.saveSession(saved);this.changed();return saved;
    }
    const saved=this.updateSession(id, {draft:text,draftAttachments, ...(scroll === undefined ? {} : {scroll}), ...views});
    this.attachments.prune(id);return saved;
  }
  panel(owner: string, visible: boolean) {
    if (owner !== 'ui' && owner !== 'overlay') throw new Error('Invalid panel owner');
    if (typeof visible !== 'boolean') throw new Error('Invalid panel visibility');
    if (!visible && this.attention[owner].listening) {
      this.attention[owner] = { ...this.attention[owner], listening:false };
      this.emit('ui', {command:'attention',...this.attention[owner]});
    }
    this.panels[owner] = visible;
    this.emit('ui', {command:'panel',owner,visible});
    return true;
  }
  async detect() {
    await Promise.all(providerIds.map(async provider => {
      try {
        if (provider === 'ollama' || isApiProvider(provider)) { await this.refreshProviderModels(provider); return; }
        const command=providerExecutable(provider);
        const result=await exec(command, ['--version'], { timeout: 10000 });
        if (provider === 'antigravity') {
          const acpHelp = await exec(command, ['acp', '--help'], { timeout: 10000 }).catch(() => ({ stdout: '', stderr: '' }));
          const acpText = acpHelp.stdout + acpHelp.stderr;
          if (!acpText.includes('--stdio') && !acpText.includes('Agent Client Protocol')) throw new CliCompatibilityError('Update the agy CLI to a version with ACP support (agy acp)');
        }
        // The version decides compatibility. Every supported Claude Code has restricted mode, which gates
        // remote execution; its help text is read only for a build whose version banner is unreadable.
        const known=provider==='antigravity'?undefined:cliVersionCheck(provider,result.stdout).version;
        const help=provider==='claude'&&!known?await exec(command,['--help'],{timeout:10000}).catch(()=>({stdout:''})): {stdout:''};
        if (this.closed) return;
        const agyVer = provider === 'antigravity' ? (result.stdout.trim().split(/\r?\n/)[0] || '').trim() : '';
        this.capabilities[provider] = { ...this.capabilities[provider], available: true, version: provider==='antigravity'?(agyVer?`agy ${agyVer} · ACP`:'agy · ACP'):result.stdout.trim(), managed: true, resume: true, liveAttach: false, questions: provider!=='antigravity', subagents: true, remoteRestricted:provider==='codex'||provider==='claude'&&(!!known||claudeRestrictedHelp(help.stdout)) };
        this.changed(); await this.refreshProviderModels(provider);
      } catch (error:any) {
        if (this.closed || provider === 'ollama' || isApiProvider(provider)) return;
        if (!this.capabilities[provider]?.available) this.capabilities[provider] = { available: false, models: [], modelsStatus:'error', error: cliStartError(provider, error) };
        this.changed();
      }
    }));
  }
  async refreshProviderModels(provider: Provider) {
    const generation=(this.modelGenerations.get(provider)||0)+1;this.modelGenerations.set(provider,generation);
    const load=new AbortController();this.modelLoads.get(provider)?.abort(new Error('A newer request for this list replaced this one'));this.modelLoads.set(provider,load);
    const previous=this.capabilities[provider] || { available:!isApiProvider(provider) };
    if(isApiProvider(provider))Object.assign(previous,{...this.credentials.status(provider==='compatible'?endpointOrigin(this.settings.compatible.baseUrl):undefined)[provider],label:apiLabel(provider,this.apiAccess(provider)),remoteRestricted:false});
    if(provider==='compatible'){
      // An unset endpoint is simply not configured; there is nothing to load.
      Object.assign(previous,{endpoint:this.settings.compatible.baseUrl,declared:declared(this.settings.compatible)});
      if(!this.settings.compatible.baseUrl){this.capabilities.compatible={...previous,available:false,configured:false,models:[],modelsStatus:'unknown',modelsError:undefined,modelsWarning:undefined,error:undefined};this.changed();return [];}
    }
    this.capabilities[provider]={...previous,modelsStatus:'loading',modelsError:undefined};this.changed();
    try {
      const models=provider==='ollama'?await this.ollamaCatalog(this.settings.ollama.host):await this.modelLoader(provider,undefined,load.signal);
      if (this.closed) return models;
      if(this.modelGenerations.get(provider)!==generation)return this.capabilities[provider]?.models || models;
      // A partially readable catalog stays available; omitted entries are named, never guessed.
      const omitted=(models as {omitted?:{id:string;error:string}[]}).omitted;
      const unlisted=(models as {unlisted?:boolean}).unlisted;
      this.capabilities[provider]={...this.capabilities[provider],available:true,models,modelsAt:Date.now(),modelsStale:undefined,modelsStatus:'ready',modelsError:undefined,modelsUnlisted:unlisted===true,modelsWarning:unlisted?'This endpoint does not list its models. Enter a model ID when you start a conversation.':omitted?.length?`Some models could not be inspected: ${omitted.map(o=>o.id).join(', ')}`:undefined,error:undefined,managed:true,resume:true};this.changed();return models;
    } catch(error:any) {
      if(this.closed || this.modelGenerations.get(provider)!==generation)return this.capabilities[provider]?.models || [];
      this.capabilities[provider]={...this.capabilities[provider],models:previous.models || [],modelsStatus:'error',modelsError:error.message+olderList(previous),...(previous.models?.length?{modelsStale:true}:{}),...(provider==='ollama'||isApiProvider(provider)?{available:false,error:error.message}:{})};this.changed();throw error;
    }
  }
  agentActive(agent: AgentActivity) { return ['starting','running','waiting'].includes(agent.status); }
  recordAgent(id: string, agent: AgentActivity) {
    const session = this.store.session(id), key = `${id}:agent:${agent.delegatedTurnId || session.turnId || 'initial'}:${agent.id}`;
    const existing = this.partials.get(key) || this.store.messageById(key);
    const text = [agent.name + ' · ' + agent.status, agent.task, agent.detail].filter(Boolean).join('\n');
    this.partials.set(key,{id:key,sessionId:id,role:'tool',kind:'agent',text,time:existing?.time || Date.now(),turnId:existing?.turnId || session.turnId,
      toolActivity:{agentId:agent.id,agentName:agent.name,status:agent.status}});
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(),80);
  }
  /** A05: binds a conversation to a task of its project, or releases it. */
  setTask(id: string, task: Session['task']) { return this.updateSession(id, { task }); }
  updateSession(id: string, patch: Partial<Session>) {
    // A status change can end a delegated turn; it is judged against the session as it was.
    const before = patch.status ? this.store.session(id) : undefined;
    const interruptedAgents: AgentActivity[] = [];
    // A turn paused at a provider usage limit has not ended: its workflow result and a delegating parent's update wait for it.
    const pausing = patch.status === 'interrupted' && !!patch.quotaWait;
    if (patch.status && ['error','interrupted','disconnected'].includes(patch.status)) {
      if (!pausing) this.workflows.finish(id);
      this.pendingCompletions.delete(id);
      this.turnReplies.delete(id);
      this.temporal.finished(id, patch.status === 'error' ? 'failed' : 'interrupted');
      // A late provider fault retracts that turn's success, never another turn's.
      if (patch.status === 'error' || patch.status === 'interrupted')
        this.completions = this.completions.filter(c => c.sessionId !== id || c.turnId !== this.store.session(id).turnId || (patch.status === 'error' && c.kind === 'failed'));
      this.persistCompletions();
      patch = {...patch, agents:(patch.agents || this.store.session(id).agents)?.map(a => {
        if (a.delegatedTurnId || !this.agentActive(a)) return a;
        const interrupted: AgentActivity = {...a,status:'interrupted',updated:Date.now()}; interruptedAgents.push(interrupted); return interrupted;
      })};
    }
    if (patch.status && ['idle','waiting','error','interrupted','disconnected'].includes(patch.status) && !('activity' in patch)) patch = { ...patch, activity: undefined };
    const s = { ...this.store.session(id), ...patch, updated: Date.now() }; this.store.saveSession(s); this.changed();
    for (const agent of interruptedAgents) this.recordAgent(id,agent);
    if (interruptedAgents.length) this.flush();
    const delegated = !pausing && before && (s.parentId || before.parentId) && busy(before) && !busy(s) ? this.pings.resolve(before, s) : undefined;
    if (s.parentId && (patch.status || patch.activity || 'quotaWait' in patch)) {
      const limited = !!s.quotaWait && s.quotaWait.state !== 'running' && !busy(s);
      const status = limited ? 'waiting' : ({idle:'completed',starting:'starting',working:'running',waiting:'waiting',stopping:'running',error:'failed',interrupted:'interrupted',disconnected:'closed'} as const)[s.status];
      // A finished delegated turn shows the start of its reply on the parent's agent card.
      const result = delegated?.outcome?.status === 'completed' && delegated.outcome.reply ? boundedText(delegated.outcome.reply, 2000).text : undefined;
      // A continuation after a usage limit carries on the same logical turn, so the parent keeps one card for it.
      const wait = s.quotaWait ?? before?.quotaWait, logical = wait && (wait.attemptTurnId === s.turnId || wait.turnId === s.turnId) ? wait.turnId : s.turnId;
      this.event(s.parentId,{type:'agent',id:s.id,data:{delegatedTurnId:logical || 'initial',name:s.provider.toUpperCase(),task:s.title,status,detail:limited ? 'Usage limit reached; continues after the reset' : result || s.error || (s.activity ? s.activity : undefined)}});
    }
    return s;
  }
  async create(p: any, authorize?: () => void, initial?:Pick<Session,'remote'|'effectivePolicy'> & {draft?:string; onSave?:(session:Session)=>void}) {
    // A named connection supplies the host or endpoint; without one, Settings' default applies as before.
    const connection = p.connectionId !== undefined ? this.chatConnections.get(p.connectionId, p.provider) : undefined;
    if (connection && p.provider !== connection.kind) throw new Error('That connection is for another provider');
    const limitedInitial=!!initial?.remote&&deviceRole(initial.remote.role)!=='owner';
    if (connection && limitedInitial && !initial?.remote?.apiConnections?.includes(connection.id)) throw new Error('Phones use the connections their pairing allows');
    if (connection?.kind === 'ollama') p = { ...p, ollamaHost: connection.ollama!.host };
    const ollamaConfig = {...this.settings.ollama,...(p.provider==='ollama'&&p.ollamaHost?{host:ollamaHost(p.ollamaHost)}:{})};
    // The default host's cached list says nothing about another host's models.
    let ollamaCatalog: ModelOption[] | undefined = !connection && this.capabilities.ollama?.modelsStatus === 'ready' && ollamaHost(ollamaConfig.host) === ollamaHost(this.settings.ollama.host) ? this.capabilities.ollama.models : undefined;
    if (!(providerIds as readonly string[]).includes(p.provider)) throw new Error('Choose a supported provider');
    // A phone runs a hosted API provider only when its authorized execution carries that provider's grant.
    if(limitedInitial && (p.provider==='antigravity'||isApiProvider(p.provider)&&!(initial!.remote!.caps.includes('providers.api')&&(initial!.remote!.apiProviders?.includes(p.provider)||!!connection&&initial!.remote!.apiConnections?.includes(connection.id)))))throw new Error('This provider is currently available on the desktop only');
    if(p.temporary!==undefined&&typeof p.temporary!=='boolean')throw new Error('Invalid temporary-conversation choice');
    if(p.temporary&&(p.nativeId||initial?.remote||p.tools))throw new Error('Temporary conversations start fresh without PAL tools or mobile sharing');
    if(p.temporary&&this.store.sessions().filter(s=>s.temporary).length>=10)throw new Error('Close a temporary conversation before opening another');
    if ((p.provider === 'ollama' || isApiProvider(p.provider)) && p.nativeId) throw new Error('API and Ollama conversations are stored by PAL; CLI imports are not supported');
    if (p.tools !== undefined && typeof p.tools !== 'boolean') throw new Error('Invalid assistance mode');
    // Workbench families are chosen separately from desktop tools; selecting Files needs no CLI trust or computer control.
    const capabilities = validCapabilities(p.capabilities);
    if (Object.keys(capabilities).length && !(p.provider === 'ollama' || isApiProvider(p.provider))) throw new Error('Files, Images and Analysis apply to Ollama and API conversations');
    if (Object.keys(capabilities).length && (p.temporary || limitedInitial)) throw new Error('Temporary conversations and conversations started from a limited phone stay without Files, Images and Analysis');
    if (!p.trusted && !this.settings.bypassCliPermissions && (!isApiProvider(p.provider) && p.provider !== 'ollama' || p.tools)) throw new Error(isApiProvider(p.provider) ? 'Confirm desktop tool access for this conversation' : 'Confirm that you trust this project before its CLI configuration is loaded');
    if ((p.provider === 'ollama' || isApiProvider(p.provider)) && !p.tools && !p.cwd) p = {...p, cwd:homedir()};
    if (typeof p.cwd !== 'string' || !isAbsolute(p.cwd)) throw new Error('Choose an absolute project folder');
    const cwd = await realpath(p.cwd); if (!(await stat(cwd)).isDirectory()) throw new Error('Project must be a folder');
    if (p.nativeId && (typeof p.nativeId !== 'string' || !/^[a-zA-Z0-9_-]{1,150}$/.test(p.nativeId))) throw new Error('Invalid native session ID');
    if (p.nativeId && !p.handoffConfirmed) throw new Error('Stop the external CLI session before handing it to PAL');
    if (p.nativeId && this.store.sessions().some(s => s.provider === p.provider && s.nativeId === p.nativeId)) throw new Error('This session is already in PAL');
    const model=String(p.model || (p.provider === 'ollama' ? ollamaConfig.model : '')).trim(), effort=String(p.effort || '').trim().slice(0,32);
    if (model.length > 512 || /[\x00-\x1f\x7f]/.test(model)) throw new Error('Invalid model name');
    if (p.provider === 'ollama') {
      if (!model) throw new Error('Choose an Ollama model or set a default in Settings');
      if (effort) throw new Error('Ollama uses the model’s default thinking settings');
      if (!ollamaCatalog) ollamaCatalog = await this.ollamaCatalog(ollamaConfig.host,connection?.id);
    }
    if(isApiProvider(p.provider)){
      if(!model)throw new Error('Choose an API model or enter its model ID');this.validateEffort(p.provider,model,effort,connection?.id);
      if (p.tools && !this.apiModelGate(p.provider,model,connection?.id,'local-tools')) throw new Error('This model or endpoint is not declared to support tools');
      if(p.provider==='compatible'){
        const endpoint=connection?.compatible||this.settings.compatible,access=this.endpointAccess(endpoint,connection?.id);
        if(!endpoint.baseUrl)throw new Error('Set the compatible endpoint in Settings → Connections');
        if(endpoint.requiresKey&&!access.key())throw new Error(`Add a key for ${apiLabel('compatible',access)} in Settings → Connections`);
        if(p.tools===true&&!endpoint.tools)throw new Error('This endpoint is not declared to support tools. Turn on tool calling for it in Settings → Connections if it does.');
      }else if(!this.accountAccess(p.provider,connection?.id).key())throw new Error('Add an API key in Settings → Connections');
    }
    const catalog:ModelOption[]=p.provider === 'ollama' ? ollamaCatalog || [] : this.capabilities[p.provider]?.modelsStatus==='ready' ? this.capabilities[p.provider].models || [] : [];
    if (p.provider === 'ollama' && !catalog.some(m => m.id === model)) throw new Error('Choose an available Ollama chat model; refresh the model list');
    if(catalog.length && !isApiProvider(p.provider)){
      const selected=model ? catalog.find(option=>option.id===model) : catalog.find(option=>option.isDefault);
      if(model&&!selected)throw new Error('Choose a model available to this provider');
      if(effort&&(!selected||!selected.efforts.some(option=>option.id===effort)))throw new Error('Choose an effort available for this model');
    } else if(!isApiProvider(p.provider)&&this.capabilities[p.provider]?.modelsStatus==='ready'&&(model||effort))throw new Error('This provider reported no selectable models');
    if (p.provider === 'ollama' && p.tools && !catalog.find(m => m.id === model)?.capabilities?.includes('tools')) throw new Error('Choose a model with tool support or use Conversation mode');
    const s: Session = { ...(isApiProvider(p.provider)?{api:{tools:p.tools===true, ...(p.providerOptions ? {options:validateProviderOptions(p.provider,p.providerOptions,{variant:connection?.variant})} : {})}}:{}), ...(p.provider === 'ollama' ? {ollama:{host:ollamaHost(ollamaConfig.host),tools:p.tools === true}} : {}), id: randomUUID(), provider: p.provider, nativeId: p.nativeId || null, title: sessionTitle(p.title), cwd, mode: 'managed', status: 'idle', created: Date.now(), updated: Date.now(), draft: '', scroll: 0, model, effort };
    if(p.temporary)s.temporary=true;
    if(Object.keys(capabilities).length)s.capabilities=capabilities;
    if(connection){s.connectionId=connection.id;s.connectionRevision=connection.revision;}
    if(initial){s.remote=initial.remote;s.effectivePolicy=initial.effectivePolicy;if(initial.draft!==undefined)s.draft=initial.draft;}
    authorize?.();
    if(p.nativeId&&this.store.sessions().some(other=>other.provider===p.provider&&other.nativeId===p.nativeId))throw new Error('This session is already in PAL');
    if (initial?.onSave) this.store.transaction(() => { this.store.saveSession(s); initial.onSave!(s); });
    else this.store.saveSession(s);
    this.changed(); return s;
  }
  // Live events carry a frame-bounded copy; the complete text stays in SQLite.
  putMessage(message: Message) { this.store.message(message); this.emit('message', transportMessage(message)); }
  queueCompletion(session: Session, reply?: Message, failedText?: string) {
    if (session.mode !== 'managed' || session.temporary || session.parentId) return;
    const time = Date.now();
    // Bound snapshots across simultaneous runs; the transcript keeps the full reply.
    let message: RunCompletion['message'] = failedText !== undefined
      ? { id: reply?.id || randomUUID(), sessionId: session.id, role: 'assistant', text: failedText || 'The turn failed.', time }
      : reply ? { ...reply } : { id:'', sessionId:session.id, role:'assistant', text:'This run finished without a final message.', time };
    if (message.text.length > 16000) {
      let end = 16000;
      if (/[\uD800-\uDBFF]/.test(message.text[end - 1])) end--;
      message = { ...message, text:message.text.slice(0,end) + '\n\n[Long reply — open the conversation to read more. Copy retrieves the full message.]', truncated:true };
    }
    this.completions = [...this.completions, { id:randomUUID(), sessionId:session.id, turnId:session.turnId,
      title:session.title, provider:session.provider, cwd:session.cwd, time, message,
      ...(failedText !== undefined ? { kind: 'failed' as const } : {}),
      ...(failedText === undefined && (session.pinned || reply && this.deliveredReplies.get(session.id)?.has(reply.id)) ? {companion:true} : {}) }].slice(-100);this.persistCompletions();
  }
  persistCompletions(){this.store.set('completionInbox',this.completions.filter(c=>!this.store.temporary(c.sessionId)).map(({message,...row})=>({...row,messageId:message.id})));}

  finishReply(session: Session, message: Message) {
    if (message.role !== 'assistant' || !message.text.trim()) return;
    const seen = this.settledReplies.get(session.id) || new Set<string>();
    if (seen.has(message.id)) return;
    seen.add(message.id); this.settledReplies.set(session.id, seen);
    if (!session.pinned || session.archived || session.mode !== 'managed' || this.closed || session.status === 'stopping') return;
    const delivered = this.deliveredReplies.get(session.id) || new Set<string>();
    delivered.add(message.id); this.deliveredReplies.set(session.id, delivered);
    let preview: RunCompletion['message'] = {...message};
    if (preview.text.length > 16000) {
      let end = 16000; if (/[\uD800-\uDBFF]/.test(preview.text[end-1])) end--;
      preview = {...preview, text:preview.text.slice(0,end)+'\n\n[Long reply — open the conversation to read more.]', truncated:true};
    }
    // Transient desktop presentation: reconnects retain it, broker restarts do
    // not replay old replies. The full transcript remains the source of truth.
    const replyId = randomUUID();
    this.companionReplies = [...this.companionReplies, {id:replyId,sessionId:session.id,turnId:session.turnId,
      title:session.title,provider:session.provider,cwd:session.cwd,time:Date.now(),message:preview}].slice(-100);
    // JSON escaping can multiply text size. Keep this additional snapshot data
    // comfortably inside the desktop transport budget, even for many long replies.
    let bytes = 0;
    for (let index=this.companionReplies.length-1; index>=0; index--) {
      bytes += Buffer.byteLength(JSON.stringify(this.companionReplies[index]));
      if (bytes > 512*1024 && index < this.companionReplies.length-1) {
        this.companionReplies = this.companionReplies.slice(index+1); break;
      }
    }
    this.changed();
  }
  clearCompanion(sessionId: string) {
    this.companionReplies = this.companionReplies.filter(reply => reply.sessionId !== sessionId);
  }

  flush() {
    if (this.flushTimer) clearTimeout(this.flushTimer); this.flushTimer = undefined;
    for (const message of this.partials.values()) this.putMessage(message);
    this.partials.clear();
  }
  event(id: string, e: ProviderEvent) {
    if (e.type === 'approvalResolved') {
      let resolved = false;
      for (const [key,a] of this.approvals) if (a.value.sessionId===id && a.value.nativeRequestId===e.data?.requestId && (!e.data?.threadId || !a.value.nativeThreadId || a.value.nativeThreadId===e.data.threadId)) {
        this.approvals.delete(key); a.resolve({choice:'deny',answers:{},resolved:true}); resolved = true;
      }
      if (resolved && this.store.session(id).status === 'waiting' && ![...this.approvals.values()].some(a => a.value.sessionId === id)) this.updateSession(id, { status: 'working', activity: 'thinking' });
      else this.changed();
      return;
    }
    if (e.type === 'agent') {
      const session = this.store.session(id);
      const delegatedTurnId = e.data?.delegatedTurnId;
      if (!e.id || (!delegatedTurnId && (this.terminal.has(id) || ['stopping','error','interrupted','disconnected'].includes(session.status)))) return;
      const data = e.data || {}, agents = [...session.agents || []], index = agents.findIndex(a => a.id === e.id);
      const previous = index < 0 ? undefined : agents[index];
      if (!['starting','running','waiting','completed','failed','interrupted','closed'].includes(data.status)) return;
      const bounded = (value: unknown, length: number) => typeof value === 'string' ? value.slice(0, length) : undefined;
      const agent: AgentActivity = { ...previous, id:e.id, name:bounded(data.name,200) || previous?.name || 'Agent', status:data.status, updated:Date.now() };
      for (const field of ['task','detail','parentId'] as const) if (typeof data[field] === 'string') agent[field] = bounded(data[field], field === 'parentId' ? 200 : 12000);
      if (delegatedTurnId) agent.delegatedTurnId = delegatedTurnId;
      if (index < 0) agents.push(agent); else agents[index] = agent;
      // Keep current work plus recent results bounded in each state snapshot.
      const retained = agents.length > 100 ? [...agents.filter(a => this.agentActive(a)), ...agents.filter(a => !this.agentActive(a)).slice(-80)] : agents;
      if (delegatedTurnId) {
        this.updateSession(id, { agents: retained });
        this.recordAgent(id, agent);
        return;
      }
      const active = retained.some(a => !a.delegatedTurnId && this.agentActive(a));
      const waiting = [...this.approvals.values()].some(a => a.value.sessionId === id);
      this.updateSession(id, { agents:retained, status:waiting ? 'waiting' : 'working', activity:waiting ? undefined : active ? 'delegating' : 'thinking' });
      this.recordAgent(id,agent);
      if (!active && this.pendingCompletions.has(id)) { const completion = this.pendingCompletions.get(id)!; this.pendingCompletions.delete(id); this.event(id,completion); }
      return;
    }
    if (e.type === 'activity') {
      // Compaction summarizes earlier turns away, recalled packets included; they may be sent again.
      if (e.text === 'compacting') this.memory.forgetRecent(id);
      const session = this.store.session(id);
      if (this.terminal.has(id) || !['starting','working'].includes(session.status) || !['thinking','speaking','working','delegating','waitingForAgents','compacting','planning'].includes(e.text || '')) return;
      if (session.activity !== e.text) this.updateSession(id, { activity: e.text as Session['activity'] });
      return;
    }
    if (e.type === 'agentTool') {
      const session = this.store.session(id), info = e.toolActivity;
      const agent = info?.agentId && session.agents?.find(a => a.id === info.agentId);
      if (!agent || !info || !e.id || this.terminal.has(id) || ['stopping','error','interrupted','disconnected'].includes(session.status)) return;
      const key = `${id}:agent-tool:${session.turnId || 'initial'}:${agent.id}:${e.id}`;
      const existing = this.partials.get(key) || this.store.messageById(key);
      const toolActivity = mergeToolActivity(existing?.toolActivity, {...info, agentName:agent.name});
      this.partials.set(key, {id:key, sessionId:id, role:'tool', kind:'tool', turnId:session.turnId, time:existing?.time || Date.now(),
        text:[agent.name, toolActivity.name || 'Tool call', toolActivity.status].filter(Boolean).join(' · '), toolActivity});
      if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(),80);
      return;
    }
    if (['delta','message','tool'].includes(e.type)) {
      const session = this.store.session(id);
      if (this.terminal.has(id) || ['error','interrupted','disconnected'].includes(session.status)) return;
      if(e.type==='tool'&&Number.isInteger(e.data?.exitCode)&&typeof e.data?.command==='string'&&!session.temporary){
        try { this.workflows.observeAction(id,'Provider-reported command',{command:boundObservedCommand(e.data.command)},{exitCode:e.data.exitCode}); } catch { /* Non-observable command metadata (e.g. out-of-range exit code or removed cwd) must not abort the active turn. */ }
      }
      // A provider notice is kept with tool activity but changes neither the activity nor the spoken reply.
      const notice = e.type === 'tool' && e.data?.notice === true;
      const activity = e.type === 'tool' ? 'working' : 'speaking';
      if (!notice && ['starting','working'].includes(session.status) && session.activity !== activity) this.updateSession(id, { activity });
      const key = `${id}:${e.id || randomUUID()}`;
      const existing = this.partials.get(key) || this.store.messageById(key);
      const message: Message = { id: key, sessionId: id, role: e.type === 'tool' ? 'tool' : 'assistant', kind: e.type === 'tool' ? 'tool' : 'text', text: e.type === 'delta' ? (existing?.text || '') + (e.text || '') : e.text || '', time: existing?.time || Date.now(), sources: e.data?.sources || existing?.sources };
      if (e.type === 'tool' && (e.toolActivity || notice || existing?.toolActivity))
        message.toolActivity = mergeToolActivity(existing?.toolActivity, e.toolActivity || (notice ? {status:'notice'} : {}));
      // Artifact references come only from PAL's own tool results, never from model text.
      const refs = e.type === 'tool' && Array.isArray(e.data?.artifacts) ? e.data.artifacts.filter((ref: any) => ref && /^[0-9a-f-]{36}$/.test(ref.artifactId) && /^[0-9a-f-]{36}$/.test(ref.versionId)).slice(0, 16).map((ref: any) => ({ artifactId: ref.artifactId, versionId: ref.versionId, purpose: String(ref.purpose || '').slice(0, 200) })) : [];
      if (refs.length) message.artifacts = refs; else if (existing?.artifacts) message.artifacts = existing.artifacts;
      const timed = message.role === 'assistant' ? existing?.recordings || this.turnRecordings.get(id) : undefined;
      if (timed) message.recordings = timed;
      if (e.type === 'tool' && typeof e.data?.operationId === 'string' && /^[0-9a-f-]{36}$/.test(e.data.operationId)) message.operationId = e.data.operationId; else if (existing?.operationId) message.operationId = existing.operationId;
      // Files a tool produced also appear in the conversation as cards; an operation keeps its own single card.
      if (refs.length && !message.operationId && !existing) this.putMessage({ id: key + ':artifacts', sessionId: id, role: 'workbench', kind: 'artifacts', text: String(e.text || '').split('\n')[0].replaceAll('_', ' ').slice(0, 120), time: Date.now(), artifacts: refs });
      this.partials.set(key, message);
      if (message.role === 'assistant' && message.text.trim()) {
        this.turnReplies.set(id,message);
        this.temporal.firstOutput(id);
        const timer = this.turnTimers.get(id);
        if (timer && !timer.first) { timer.first = true; this.spans.record('first-token', performance.now() - timer.started, 'ok', timer.provider); }
      }
      if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), 80);
      if (e.type === 'message') { this.flush(); this.finishReply(session,message); }
    } else if (e.type === 'status') {
      const session = this.store.session(id);
      if (this.terminal.has(id) || ['error','interrupted','disconnected'].includes(session.status)) return;
      // Provider thread 'idle' is advisory; only a terminal turn event ends a turn.
      if (e.text === 'working' && session.status !== 'waiting' && session.status !== 'stopping') this.updateSession(id, { status:'working' });
    } else if (e.type === 'quota') {
      this.quotaEnded(id, e);
    } else if (['error','complete','interrupted','cancelled','stopped'].includes(e.type)) {
      const session = this.store.session(id);
      if ((this.terminal.has(id) && e.type !== 'error') || ['error','interrupted','disconnected'].includes(session.status)) return;
      if (e.type === 'complete' && !['interrupted','cancelled','canceled','stopped'].includes((e.text || '').toLowerCase()) && session.status !== 'stopping' && (session.agents || []).some(a => !a.delegatedTurnId && this.agentActive(a))) {
        this.pendingCompletions.set(id,e);
        if (session.status !== 'waiting') this.updateSession(id,{status:'working',activity:'waitingForAgents'});
        return;
      }
      this.pendingCompletions.delete(id); this.terminal.add(id);
      this.flush(); this.cancelApprovals(id);
      const interrupted = session.status === 'stopping' || ['interrupted','cancelled','stopped'].includes(e.type) || e.type === 'complete' && ['interrupted','cancelled','canceled','stopped'].includes((e.text || '').toLowerCase());
      const status = e.type === 'error' ? 'error' : interrupted ? 'interrupted' : 'idle';
      this.temporal.finished(id, status === 'idle' ? 'completed' : status === 'error' ? 'failed' : 'interrupted', this.turnReplies.get(id)?.id);
      const timer = this.turnTimers.get(id), stopAt = this.stopRequests.get(id);
      this.providerComputer.stop(id);
      this.turnTimers.delete(id); this.stopRequests.delete(id);
      if (timer) this.spans.record('turn', performance.now() - timer.started, status === 'idle' ? 'ok' : status === 'error' ? 'failed' : 'stopped', timer.provider);
      if (stopAt !== undefined) this.spans.record('cancel', performance.now() - stopAt, 'ok', timer?.provider || '');
      this.workflows.finish(id);
      this.workflows.observeResult(session,this.turnReplies.get(id),status==='idle'?'completed':status==='error'?'failed':'interrupted');
      const reply = this.turnReplies.get(id);
      // This reply predates a delegated result that the next turn announces at once; it stays unread but
      // makes no notice, inbox entry or speech of its own. A delegation turn's reply is never superseded.
      const superseded = status === 'idle' && this.pings.announcing(id, session.turnId) && !this.pings.isDelegationTurn(id, session.turnId);
      if (status === 'idle') {
        if (reply && !superseded) this.finishReply(session, reply);
        if (!superseded) this.queueCompletion(session, reply);
      } else if (status === 'error') {
        this.queueCompletion(session, reply, e.text || 'The turn failed.');
      }
      this.finishNativeMemory(session, status === 'idle' ? this.turnReplies.get(id)?.text || '' : undefined);
      // M02: a finished reply is checked against its turn's formatting constraints; a miss is a note on it.
      const behavior = this.turnBehavior.get(id); this.turnBehavior.delete(id); this.turnPostures.delete(id); this.turnRecordings.delete(id);
      if (status === 'idle' && reply && behavior?.constraints.length) {
        const notes = checkReply(reply.text, behavior.constraints), stored = this.store.messageById(reply.id);
        if (notes.length && stored) this.putMessage({ ...stored, styleNotes: notes });
      }
      this.turnReplies.delete(id);
      if (status === 'idle') this.unacknowledged.delete(id); else this.returnUnacknowledged(id, e.type === 'error' ? e.text || 'The provider reported an error.' : 'Stopped before the provider accepted it.');
      // An automatic continuation that reached its provider and ended in any way but the usage limit ends its wait
      // with it. One that failed before anything left the broker is ended by its dispatcher, or resumed after a shutdown.
      const attempt = this.quota.attemptOf(session), consumed = !!attempt && (attempt.state === 'dispatched' || attempt.state === 'running');
      this.updateSession(id, { status, unread:true,error: e.type === 'error' ? e.text : undefined, ...(consumed ? { quotaWait: undefined } : {}) });
      this.attachments.prune(id);
      // A delegated child whose parent will report the result leaves "complete" to the parent; failures still notify.
      const reported = status === 'idle' && this.pings.reportsFor(session);
      if (!superseded && !reported) this.emit('notice', { kind: e.type === 'error' ? 'error' : interrupted ? 'interrupted' : 'complete', sessionId: id, text: e.type === 'error' ? e.text : interrupted ? (e.text || 'Task interrupted') : 'Task complete' });
      this.settledReplies.delete(id); this.deliveredReplies.delete(id);
      if (status === 'idle') this.sendQueue.kick(id);
      else this.sendQueue.cancel(id, 'The previous turn ended; copy this message to send it again');
      this.pings.kick(id);
    }
  }
  /**
   * A turn its provider stopped at a usage limit (broker/quota.ts). With automatic resume on, the partial reply and
   * work history stay, the conversation is paused with one pending continuation written in the same save, and the
   * provider process is released. The task is not over, so nothing announces it as finished: no reply notice,
   * completion, speech, memory capture or workflow result. Otherwise the turn fails with the provider's words.
   */
  private quotaEnded(id: string, e: ProviderEvent) {
    const session = this.store.session(id);
    if (this.terminal.has(id) || ['idle','error','interrupted','disconnected'].includes(session.status)) return;
    // Stop won the race: the turn ends as stopped, not paused.
    if (session.status === 'stopping') { this.event(id, { type: 'interrupted', text: 'interrupted' }); return; }
    const planned = this.quota.schedule(session, e.data as QuotaOutcome, this.turnOrigins.get(id));
    if ('error' in planned) { this.event(id, { type: 'error', text: planned.error }); return; }
    const wait = planned.wait;
    this.pendingCompletions.delete(id); this.terminal.add(id);
    this.flush(); this.cancelApprovals(id);
    const timer = this.turnTimers.get(id);
    this.providerComputer.stop(id); this.turnTimers.delete(id); this.stopRequests.delete(id);
    if (timer) this.spans.record('turn', performance.now() - timer.started, 'stopped', timer.provider);
    this.finishNativeMemory(session);
    this.turnBehavior.delete(id); this.turnPostures.delete(id); this.turnRecordings.delete(id);
    this.turnReplies.delete(id); this.settledReplies.delete(id); this.deliveredReplies.delete(id);
    this.unacknowledged.delete(id);
    const paused = this.updateSession(id, { status: 'interrupted', unread: true, error: undefined, quotaWait: wait });
    this.quota.paused(id, wait);
    this.emit('notice', { kind: 'quota', sessionId: id, text: this.quota.noticeText(wait), provider: paused.provider, resetAt: wait.resetAt, dueAt: wait.dueAt, estimated: wait.estimated });
    // The continuation starts a fresh provider process on the same native session; this one is not kept for the wait.
    setImmediate(() => { if (!this.closed && this.store.findSession(id)?.quotaWait?.id === wait.id) void this.disconnect(id).catch(() => {}); });
  }
  automaticallyApprove(id: string, approval: Pick<Approval, 'kind' | 'choices' | 'fields'>): boolean {
    let settings: Settings;
    try { settings = id ? this.settingsFor(id) : this.settings; } catch { return false; }
    const remote = id ? this.store.session(id).remote : undefined;
    // The owner's explicit CLI switch also covers authorized mobile-origin requests.
    // Execution still uses ordinarySettings: device scopes and native sandboxes stay intact.
    const cli = remote && deviceRole(remote.role) !== 'owner' && this.settings.bypassCliPermissions && remote.caps.includes('approvals.provider')
      && remote.caps.includes('providers.execute');
    return autoApprove(cli ? {...settings, bypassCliPermissions:true} : settings, approval);
  }
  approval(sessionId: string, p: Omit<Approval,'id'|'sessionId'|'time'>): Promise<any> {
    // Automatic allows are marked so the caller revalidates that authority before acting.
    if (this.automaticallyApprove(sessionId, p)) return Promise.resolve({ choice: 'allow', automatic: true });
    const value = { ...p, sessionId, id: randomUUID(), time: Date.now() };
    return new Promise(resolve => {
      this.approvals.set(value.id, { value, resolve });
      if (sessionId && p.kind === 'question') {
        this.flush();
        const message: Message = {id:`question:${value.id}`,sessionId,role:'assistant',kind:'question',text:[p.title,...(p.questions || []).map(q => q.question)].join('\n\n'),time:value.time};
        this.putMessage(message); this.finishReply(this.store.session(sessionId),message);
      }
      if (sessionId) this.updateSession(sessionId, { status: 'waiting' }); else this.changed();
      this.emit('notice', { kind: 'approval', text: p.title, sessionId });
    });
  }
  answer(p: any, automatic = false) {
    const approval = this.approvals.get(p.id); if (!approval) throw new Error('This request has already ended');
    if(p.choice==='allow' && !reviewComplete(approval.value)) throw new Error('This operation cannot be reviewed completely');
    if(approval.value.kind==='changeset'&&p.operations!==undefined&&(!Array.isArray(p.operations)||p.operations.length>100||p.operations.some((index:unknown)=>!Number.isInteger(index))))throw new Error('Choose operations from this change set');
    if(approval.value.kind==='changeset'&&p.choice==='allow'&&p.digest!==undefined&&p.digest!==approval.value.fields?.digest)throw new Error('This review changed; open it again before accepting');
    if (!approval.value.choices.includes(p.choice)) throw new Error('Invalid approval response');
    if (approval.value.kind === 'question' && p.choice === 'answer') {
      p = {...p, answers:validateAnswers(approval.value,p.answers)};
    }
    if (approval.value.kind === 'question' && p.choice === 'answer' && approval.value.sessionId) {
      this.flush();
      const text = (approval.value.questions || []).map(q => q.question + '\n' + (q.isSecret ? '[Private answer sent]' : p.answers[q.id]?.answers.join(', ') || '[Skipped]')).join('\n\n');
      this.putMessage({id:`answer:${approval.value.id}`,sessionId:approval.value.sessionId,role:'user',kind:'answer',text,time:Date.now()});
    }
    this.approvals.delete(p.id); approval.resolve({ ...p, automatic });
    if (approval.value.sessionId && ![...this.approvals.values()].some(a => a.value.sessionId === approval.value.sessionId)) this.updateSession(approval.value.sessionId, { status: 'working', activity: 'thinking' });
    else this.changed();
    return true;
  }
  cancelApprovals(id: string) {
    for (const [key,a] of this.approvals) if (a.value.sessionId === id) { this.approvals.delete(key); a.resolve({ choice: 'deny', answers: {}, cancelled: true }); }
  }
  /** `automatic` marks a message PAL sends for itself (a routine, a delegated task): it is never the person's. */
  async send(p: any, automatic?: { schedule?: string }) {
    if(this.recovery.pending)throw new Error('Recovery restart is pending');
    // Only PAL's own delivery starts a delegation turn or a continuation, and only PAL says when a message was received.
    const { delegation: _delegation, continuation: _continuation, timing: _timing, clientContext: _context, ...message } = p; p = message;
    if (this.closed || this.deleting.has(p.id)) throw new Error('Conversation is closing or being deleted');
    const receiving = this.store.session(p.id);
    p = { ...p, timing: this.temporal.accept(receiving, automatic ? 'broker' : 'human-desktop', { schedule: automatic?.schedule }) };
    if (!p.queuedMessageId && this.sendQueue.shouldQueue(receiving)) return this.sendQueue.add(p);
    if(this.sending.has(p.id) || this.stopping.has(p.id))throw new Error(['claimed','dispatched'].includes(receiving.quotaWait?.state || '') ? 'PAL is continuing this task now that the usage limit has reset. Stop it, or wait for it to finish.' : 'This session is busy. Stop it or wait for completion.');
    this.sending.add(p.id);
    try { return await this.sendTurn(p); } finally { this.sending.delete(p.id); this.sendQueue.kick(p.id); this.pings.kick(p.id); }
  }
  async sendTurn(p: any, beforeAccept?:()=>void, onDispatched?:()=>void, onAccepted?:()=>void, onRejected?:()=>void) {
    if (this.closed || this.deleting.has(p.id) || this.preparations.has(p.id)) throw new Error('Conversation is closing or busy');
    const controller = new AbortController();
    this.preparations.set(p.id, controller);
    try { return await this.prepareTurn(p, controller.signal, beforeAccept, onDispatched, onAccepted, onRejected); }
    finally { if (this.preparations.get(p.id) === controller) this.preparations.delete(p.id); }
  }
  private async prepareTurn(p: any, signal: AbortSignal, beforeAccept?:()=>void, onDispatched?:()=>void, onAccepted?:()=>void, onRejected?:()=>void) {
    let s = this.store.session(p.id);
    // A delegation update is PAL's own turn (broker/delegation-pings.ts): its card shows a summary, and it
    // never touches the draft or the recovery record, which belong to the user's messages.
    const delegation: { pingIds: string[]; summary: string } | undefined = p.delegation;
    // A continuation after a provider usage limit is PAL's own turn too (broker/quota.ts): it continues the person's
    // task, so it never touches the draft, the recovery record, memory or the workflow lock, and its row is PAL's.
    const continuation: { waitId: string; attemptId: string; delivery: string; summary: string } | undefined = p.continuation;
    const timing: Acceptance = p.timing || this.temporal.accept(s, delegation || continuation ? 'broker' : 'human-desktop');
    const powerAtStart=this.power.effective(s);
    // The owner's monthly limit stops another paid request before anything is sent (usage.ts); it is not a provider cap.
    if(!delegation)this.usage.assertWithinBudget(s.provider);
    // The caller's own check goes first: a phone's names the exact reason (a changed connection, a reduced grant).
    const authorizeDispatch=()=>{signal.throwIfAborted();if(this.closed||this.deleting.has(s.id))throw new Error("Conversation is closing");beforeAccept?.();this.settingsFor(s.id);if(powerAtStart.leaseId&&this.power.effective(this.store.session(s.id)).leaseId!==powerAtStart.leaseId)throw new Error('Power authorization expired before the provider accepted this turn');};
    if (p.expectedDraftRevision !== undefined && !p.turnId && !p.queuedMessageId && p.expectedDraftRevision !== (s.draftRevision || '0')) throw remoteError('REVISION_CONFLICT','Draft changed on another client. Review before sending.');
    const effective = this.settingsFor(p.id);
    // A phone's turn runs only for a provider its authorized execution carries: never AntiGravity, and a
    // hosted API only with that provider's grant. PAL runs Ollama and API conversations itself.
    const limited=limitedControlled(s);
    if(limited&&(s.provider==='antigravity'||isApiProvider(s.provider)&&!(s.remote!.caps.includes('providers.api')&&(s.remote!.apiProviders?.includes(s.provider)||!!s.connectionId&&s.remote!.apiConnections?.includes(s.connectionId)))))throw remoteError('SCOPE_DENIED','This provider is not available to this phone. Check its access on the desktop.');
    if(s.remote&&s.provider!=='ollama'&&!isApiProvider(s.provider)&&effective.paused)throw remoteError('POLICY_PAUSED','Native provider execution is paused.');
    if (limited && s.provider === 'claude' && s.effectivePolicy !== 'restricted') throw remoteError('PROVIDER_POLICY_UNSAFE', 'Claude restricted mode is not established; read, Stop and Deny remain available.');
    if (limited && s.provider !== 'ollama' && !isApiProvider(s.provider) && !s.remote!.caps.includes('providers.execute')) throw remoteError('SCOPE_DENIED', 'Native provider execution is not granted.');
    // A desktop turn in a limited phone's conversation runs in that phone's restricted launch (sticky provenance).
    // In an owner phone's conversation control simply returns to the desktop: same policy, same adapter.
    if (s.remote && !p.turnId && !continuation) {
      if (limited) { await this.disconnect(s.id); s = this.store.session(s.id); }
      else s = this.updateSession(s.id, { remote:undefined, effectivePolicy:undefined, remoteOrigin:{ deviceId:s.remote.deviceId, role:'owner', at:Date.now() } });
    }
    if (p.webSearch !== undefined && typeof p.webSearch !== 'boolean') throw new Error('Invalid web search choice');
    if (p.posture !== undefined) this.posture(p.posture);
    if (p.webConstraints !== undefined && (!p.webSearch || !Object.keys(validConstraints(p.webConstraints)).length)) throw new Error('Search constraints apply only to a message that searches the web');
    if (p.webSearch && (s.provider !== 'ollama' && !isApiProvider(s.provider) || !effective.webSearch.enabled || effective.paused)) throw new Error('Enable web search in Settings for an API or Ollama conversation');
    if (p.webSearch && (typeof p.text !== 'string' || p.text.length > 500)) throw new Error('Use a question of at most 500 characters for Search web');
    if (s.mode !== 'managed') throw new Error('Hand this session to PAL before sending');
    if (['starting','working','waiting','stopping'].includes(s.status)) throw new Error('This session is busy. Stop it or wait for completion.');
    if (typeof p.text !== 'string' || !p.text.trim() || p.text.length > 100000) throw new Error('Enter a message of up to 100,000 characters');
    const userText=p.text;
    const attached=p.attachmentIds===undefined?{assets:[],images:[],text:''}:await this.attachments.content(s.id,p.attachmentIds);
    authorizeDispatch();
    let providerText=userText+attached.text;
    if(providerText.length>100000)throw new Error('Message and text attachments exceed 100,000 characters');
    // @ references are resolved and re-authorized now; a source this model may not receive stops the send.
    // A recipe draft sends exactly the references it was reviewed with.
    if(p.references===undefined){const pinned=this.workflows.pinnedReferences(s.id);if(pinned)p={...p,references:pinned};}
    let referenced=p.references===undefined||(Array.isArray(p.references)&&!p.references.length)?null:await this.workbench.references.resolve(s,p.references,userText,signal);
    authorizeDispatch();
    if(p.originalFiles!==undefined){
      if(!Array.isArray(p.originalFiles)||p.originalFiles.length>4||p.originalFiles.some((id:unknown)=>typeof id!=='string'))throw new Error('Choose up to four original files');
      this.providerFiles.resolve(s.id,p.originalFiles);
    }
    const referenceNote=referenced?.labels.length?'\n\nReferenced: '+referenced.labels.join(', '):'';
    const images: string[] = [];
    images.push(...attached.images);
    if(p.images!==undefined&&(!Array.isArray(p.images)||!p.images.every((v:any)=>typeof v==='string')))throw new Error('Invalid image attachments');
    for (const path of p.images || []) {
      const resolved = await realpath(path);
      signal.throwIfAborted();
      if (!(await stat(resolved)).isFile()) throw new Error('Attachment is not a file'); images.push(resolved);
    }
    if (images.length > 4) throw new Error('Attach at most four images');
    this.settingsFor(s.id); // Recheck after every asynchronous attachment validation.
    if (!p.queuedMessageId && p.expectedDraftRevision !== undefined && p.expectedDraftRevision !== (this.store.session(s.id).draftRevision || '0')) throw remoteError('REVISION_CONFLICT','Draft changed during send validation.');
    // Input the destination cannot take is refused before anything is recorded or sent.
    authorizeDispatch();
    await this.preflight(s, images, signal);
    authorizeDispatch();
    // A02: tool servers this turn may use start now; one that fails is reported in Settings, not fatal.
    await this.extensions.ensure(s.id);
    authorizeDispatch();
    if (!p.queuedMessageId && p.expectedDraftRevision !== undefined && p.expectedDraftRevision !== (this.store.session(s.id).draftRevision || '0')) throw remoteError('REVISION_CONFLICT','Draft changed during send validation.');
    // A very fast provider can emit and flush its first reply before its start
    // acknowledgement returns. Reserve an earlier timestamp for the deferred
    // remote user row so transcript ordering still reflects the turn.
    if (!continuation) this.workflows.beforeSend(s.id,userText,[...attached.assets,...images],{webSearch:p.webSearch,references:p.references});
    // A turn-only posture applies to this turn's requests and ends with it.
    if (p.posture !== undefined) this.turnPostures.set(s.id, p.posture); else this.turnPostures.delete(s.id);
    if (referenced?.recordings?.length) this.turnRecordings.set(s.id, referenced.recordings); else this.turnRecordings.delete(s.id);
    this.turnBehavior.set(s.id, this.resolvedBehavior(s.id));
    const userTime=Date.now()-1;
    if (!delegation && !continuation) this.pings.userTurn(s.id);
    this.terminal.delete(s.id); this.pendingCompletions.delete(s.id); this.turnReplies.delete(s.id);
    this.settledReplies.delete(s.id); this.deliveredReplies.delete(s.id);
    const remoteAcceptance=!!onAccepted;
    // A turn that recalls memory says so until its context is ready, then it is thinking.
    // Any other turn that starts here replaces a pending automatic continuation: the conversation moved on.
    const superseded = !continuation && !!this.store.session(s.id).quotaWait;
    s = this.updateSession(s.id, { status: 'starting', activity: !delegation && !continuation && effective.memory.enabled && this.memory.active() ? 'recalling' : 'thinking', error: undefined, agents:(this.store.session(s.id).agents || []).filter(a => a.delegatedTurnId && this.agentActive(a)), turnId:p.turnId || randomUUID(), ...(superseded ? { quotaWait: undefined } : {}) });
    if (superseded) this.quota.forget(s.id);
    if (this.spans.enabled) this.turnTimers.set(s.id, { started: performance.now(), provider: s.provider, first: false });
    const submittedDraftRevision=s.draftRevision;
    if(!remoteAcceptance && !delegation && !continuation)this.store.set('submission:'+s.id,{text:userText,attachmentIds:attached.assets.map(a=>a.id),turnId:s.turnId,time:Date.now(),state:'dispatching'});
    const userMessageId=randomUUID(), received=this.temporal.messageTiming(timing);
    // What a usage-limit wait refers back to: the person's message (PAL's record of the request) and its attachments.
    if (!continuation) this.turnOrigins.set(s.id, { turnId: s.turnId, messageId: p.queuedMessageId || userMessageId, textLength: p.text.length, attachmentIds: attached.assets.map(a => a.id), images: images.slice(attached.images.length), startedAt: Date.now() });
    // Predecessors are read before this message joins the transcript; a queued one is already there.
    this.temporal.begin(s.id, s.turnId!, timing, p.queuedMessageId || userMessageId);
    // A continuation's only row is PAL's card, written when its message leaves the broker (QuotaResume.dispatched).
    if(delegation)this.putMessage({ id: userMessageId, sessionId: s.id, role: 'user', kind: 'delegation', text: delegation.summary, time: Date.now(), ...(received ? { timing: received } : {}) });
    else if(!remoteAcceptance && !p.queuedMessageId && !continuation)this.putMessage({ id: userMessageId, sessionId: s.id, role: 'user', text: p.text + referenceNote + (attached.assets.length ? '\n\nAttached files: ' + attached.assets.map(a=>a.name).join(', ') : '') + (images.length ? '\n\nAttached: ' + images.join(', ') : ''), time: Date.now(), ...(received ? { timing: received } : {}) });
    // HTTP providers and AntiGravity accept a turn from their stream, after send() returns.
    const tracked=!remoteAcceptance&&!p.queuedMessageId&&!delegation&&!continuation&&(s.provider==='ollama'||s.provider==='antigravity'||isApiProvider(s.provider));
    if(tracked)this.unacknowledged.set(s.id,{turnId:s.turnId!,messageId:userMessageId,text:userText,attachmentIds:attached.assets.map(a=>a.id)});
    const acknowledged=()=>{const turn=this.unacknowledged.get(s.id);if(!turn||turn.turnId!==s.turnId||turn.returned)return;this.unacknowledged.delete(s.id);this.store.set('submission:'+s.id,{turnId:s.turnId,time:Date.now(),state:'accepted'});this.attachments.prune(s.id);};
    let accepted=!remoteAcceptance;
    // The desktop draft's attachments a phone sent leave the draft with its text, as on the desktop.
    const sentAttachments=JSON.stringify(attached.assets.map(a=>a.id));
    const acceptedByProvider=remoteAcceptance?()=>{if(accepted)return;onAccepted!();accepted=true;if(p.queuedMessageId)return;
      s=this.updateSession(s.id,{draft:'',view:undefined,...(attached.assets.length&&JSON.stringify((this.store.session(s.id).draftAttachments||[]).map(a=>a.id))===sentAttachments?{draftAttachments:[]}:{})});
      this.putMessage({id:userMessageId,sessionId:s.id,role:'user',text:p.text+referenceNote+(attached.assets.length?'\n\nAttached files: '+attached.assets.map(a=>a.name).join(', '):'')+(images.length?'\n\nAttached: '+images.join(', '):''),time:userTime,...(received?{timing:received}:{})});}:undefined;
    try {
      let memorySignal: AbortSignal | undefined, memoryText = '', documents: { text: string; detail?: Record<string, any>; authorization?: CollectionAuthorization } = { text: '' };
      if (s.provider !== 'ollama' && !isApiProvider(s.provider) && (continuation || !(effective.memory.enabled && this.memory.active()))) this.memory.recordOutcome(s.id, { outcome: 'disabled', reason: continuation ? 'continuation_turn' : this.memoryOffReason(s.id), route: 'cloud' });
      if (!continuation && s.provider !== 'ollama' && !isApiProvider(s.provider) && effective.memory.enabled && this.memory.active()) {
        const controller = new AbortController();
        const epoch = this.memory.controller.signal;
        this.nativeMemoryTurns.set(s.id, { text:userText, turnId:s.turnId, controller, epoch });
        // A style that withholds recall supplies no memory text; capture still follows the memory settings.
        const context = this.withheld(s.id, 'recall') ? (this.memory.recordOutcome(s.id, { outcome: 'disabled', reason: 'style_withheld', route: 'cloud' }), '')
          : await this.recalling(s.id, () => this.memory.context(s, userText, AbortSignal.any([signal, controller.signal]), 4000, 'cloud', this.memoryWritable(s.id), () => this.memoryAuthorized(s.id, false, controller.signal)));
        controller.signal.throwIfAborted();
        if (context && !epoch.aborted) {
          memorySignal = AbortSignal.any([controller.signal, epoch]);
          providerText = context + '\n\n' + providerText; memoryText = context;
        } else memorySignal = controller.signal;
      }
      // M06: a CLI is a cloud consumer: only collections that allow cloud models contribute excerpts.
      if (!continuation && s.provider !== 'ollama' && !isApiProvider(s.provider) && !s.temporary && this.collections.bound(s).length) {
        documents = await this.collections.context(s, userText, 3000, 'cloud', AbortSignal.any([signal, AbortSignal.timeout(15000)]), undefined, { skipWeakOnly: true }).catch(() => ({ text: '' }));
        if (documents.text) providerText = documents.text + '\n\n' + providerText;
      }
      // A command-line provider gets attached Minecraft reports with the message; only ones that allow a hosted model passed.
      const cli = s.provider !== 'ollama' && !isApiProvider(s.provider);
      if (cli && referenced?.text) providerText = referenced.text + '\n\n' + providerText;
      authorizeDispatch();
      this.ensureAdapter(s);
      // A CLI keeps its own instructions, history and tools; PAL records only what it supplies itself.
      if (s.provider !== 'ollama' && !isApiProvider(s.provider)) {
        const outcome = this.memory.outcomes(s.id)[0];
        this.recordPlan(s.id, { schema: 1, turnId: s.turnId || '', time: Date.now(), provider: s.provider, model: s.model, boundary: 'cli-owned', estimator: 'utf8-bytes/2', contextSize: null, rounds: 1,
          layers: [
            { id: 'personality', label: 'Personality block', trust: 'user', tokens: estimateTokens(personalityInstructions(this.settings.personality, this.settings.assistantName)), included: true,
              detail: { channel: s.provider === 'codex' ? 'developer instructions' : 'appended system prompt' } },
            this.temporal.cliLayer(s.id, false),
            { id: 'memory', label: 'Recalled memory', trust: 'untrusted', tokens: estimateTokens(memoryText), included: !!memoryText, ...(memoryText ? {} : { reason: outcome?.turnId === s.turnId ? outcome.outcome : 'none_supplied' }) },
            ...(documents.detail ? [{ id: 'documents' as const, label: 'Document collections', trust: 'untrusted' as const, tokens: estimateTokens(documents.text), included: !!documents.text, ...(documents.text ? {} : { reason: documents.detail.collections?.length ? 'no_match' : 'none_supplied' }), detail: documents.detail }] : []),
            { id: 'attachments', label: 'Attached text files', trust: 'user', tokens: estimateTokens(attached.text), included: !!attached.text, detail: { files: attached.assets.length, images: images.length } },
            { id: 'current-turn', label: 'Current turn', trust: 'user', tokens: estimateTokens(userText), included: true },
          ],
          unknown: ['Native conversation history kept by the CLI', 'Project instruction files such as AGENTS.md or CLAUDE.md', 'The CLI’s own system prompt and tool definitions', 'Compaction the CLI performs itself'] });
      }
      if(s.remote&&s.provider!=='ollama'&&this.settingsFor(s.id).paused)throw remoteError('POLICY_PAUSED','Native provider execution is paused.');
      authorizeDispatch();
      await this.adapters.get(s.id)!.send(providerText, images, { originalFiles:p.originalFiles, webSearch: p.webSearch, ...(p.webConstraints !== undefined ? { webConstraints: validConstraints(p.webConstraints) } : {}), messageId: !remoteAcceptance && !p.queuedMessageId && !continuation ? userMessageId : undefined, ...(referenced?.text ? { references: { text: referenced.text, images: referenced.images, ...(referenced.restricted ? { restricted: referenced.restricted } : {}) } } : {}), beforeAccept:()=>{memorySignal?.throwIfAborted();authorizeDispatch();if(p.originalFiles?.length)this.providerFiles.resolve(s.id,p.originalFiles);if(documents.text&&!this.collections.authorizeContext(this.store.session(s.id),documents.authorization,'cloud'))throw new Error('Collection access changed before dispatch');}, onDispatched:()=>{this.temporal.dispatched(s.id,s.turnId);if(remoteAcceptance)onDispatched?.();if(continuation)this.quota.dispatched(s.id,continuation,userMessageId,received);}, onAccepted:acceptedByProvider, onRejected:remoteAcceptance?onRejected:undefined, acknowledged:()=>{this.temporal.accepted(s.id,s.turnId);if(tracked)acknowledged();} });
      // A CLI took the turn, and with it the time it was given.
      if(s.provider!=='ollama'&&!isApiProvider(s.provider)){this.temporal.accepted(s.id,s.turnId);this.recordTimeLayer(s.id);}
      if(!accepted)throw new Error('Provider did not confirm that it accepted the turn.');
      if(continuation)this.quota.accepted(s.id,continuation.attemptId);
      if(!remoteAcceptance && !delegation && !continuation){
        const turn=this.unacknowledged.get(s.id),returned=!!turn&&turn.turnId===s.turnId&&turn.returned===true;
        if(returned)this.unacknowledged.delete(s.id);
        // A tracked turn stays recoverable until its provider accepts it.
        else if(!tracked)this.store.set('submission:'+s.id,{turnId:s.turnId,time:Date.now(),state:'accepted'});
        if(!returned && !p.queuedMessageId && this.store.session(s.id).draftRevision===submittedDraftRevision)this.updateSession(s.id,{draft:'',draftAttachments:[],view:undefined});
        if(!returned)this.attachments.prune(s.id);
      }
      if (this.store.session(s.id).status === 'starting') this.updateSession(s.id, { status: 'working' });
      return true;
    } catch (e: any) {
      if(!remoteAcceptance && !delegation && !continuation)this.store.set('submission:'+s.id,{text:userText,attachmentIds:attached.assets.map(a=>a.id),turnId:s.turnId,time:Date.now(),state:'uncertain'});
      // A continuation overtaken by Stop, a cancel or the setting ends as stopped, not as a provider failure.
      this.event(s.id, { type: isResumeCancelled(e) || continuation && signal.aborted ? 'interrupted' : 'error', text: e.message });
      this.turnPostures.delete(s.id); this.turnBehavior.delete(s.id);
      for (const [token, owner] of this.tokens) if (owner === s.id) this.tokens.delete(token);
      const adapter = this.adapters.get(s.id); this.adapters.delete(s.id); await adapter?.close();
      throw e;
    }
  }
  /** While a turn waits for its memory context the session shows "recalling"; afterwards it is thinking again. */
  async recalling<T>(id: string, work: () => Promise<T>): Promise<T> {
    const live = () => { try { const s = this.store.session(id); return ['starting','working'].includes(s.status) ? s : undefined; } catch { return undefined; } };
    if (live() && live()!.activity !== 'recalling') this.updateSession(id, { activity: 'recalling' });
    try { return await work(); }
    finally { if (live()?.activity === 'recalling') this.updateSession(id, { activity: 'thinking' }); }
  }
  /** Why a conversation cannot take image attachments, when its provider or model says so. */
  imageRefusal(s: Session) {
    if (s.provider !== 'ollama' || !s.ollama || ollamaHost(this.settings.ollama.host) !== s.ollama.host) return '';
    const model = (this.capabilities.ollama?.models as ModelOption[] | undefined)?.find(m => m.id === s.model);
    return model?.capabilities?.length && !model.capabilities.includes('vision') ? `${s.model} does not accept images. Choose a model with Images, or attach text.` : '';
  }
  /** Refuses input the destination cannot accept, before a turn is recorded or dispatched. */
  async preflight(s: Session, images: string[], signal?: AbortSignal) {
    if(images.length&&isApiProvider(s.provider)&&!this.apiModelGate(s.provider,s.model||'',s.connectionId,'images'))throw new Error('This model or account is not declared to accept images');
    await this.ensureAdapter(s).preflight?.(images, AbortSignal.any([AbortSignal.timeout(30000), ...(signal ? [signal] : [])]));
  }
  /** The session's provider adapter, created with callbacks bound to its current generation. */
  ensureAdapter(s: Session): Adapter {
    const existing = this.adapters.get(s.id); if (existing) return existing;
    const token = randomBytes(32).toString('hex'); this.tokens.set(token, s.id);
    const generation = (this.generations.get(s.id) || 0) + 1; this.generations.set(s.id, generation);
    const live = () => this.generations.get(s.id) === generation;
    const restrictive=limitedControlled(s);this.adapterRestricted.set(s.id,restrictive);
    const hooks: Hooks = { token, restrictive, policy:verified => { if (live() && restrictive) this.updateSession(s.id, {effectivePolicy:verified ? 'restricted' : 'unknown'}); }, personality: () => this.settings.personality, assistantName: () => this.settings.assistantName,
      behavior: () => this.behaviorText(s.id),
      temporalGuidance: () => this.temporal.enabled() ? temporalGuidance : '',
      temporal: channel => live() ? this.temporal.cliBlock(s.id, channel)?.text || '' : '',
      clock: () => this.temporal.service.read().wall,
      allowClockTool: (toolName, args) => {
        if (!live() || this.terminal.has(s.id)) return false;
        if (toolName !== 'mcp_pal_time_now' && toolName !== 'mcp_pal_time_elapsed') return false;
        const clock = toolName === 'mcp_pal_time_now' ? 'time.now' : 'time.elapsed';
        if (!this.temporal.offered(s.id, clock)) return false;
        try { validTimeArguments(clock, args); return true; } catch { return false; }
      },
      memoryGuidance: () => { try { return this.memoryToolsFor(s.id).length > 0; } catch { return false; } },
      bypassCliPermissions: () => this.settingsFor(s.id).bypassCliPermissions,
      automaticApprovalValid: kind => {try{return live()&&!this.terminal.has(s.id)&&this.automaticallyApprove(s.id,{kind,choices:['allow']});}catch{return false;}},
      event: e => { if (live()) this.event(s.id,e); }, native: nativeId => { if (live()) this.updateSession(s.id,{nativeId}); },
      approve: value => live() && !this.terminal.has(s.id) ? this.approval(s.id,value) : Promise.resolve({choice:'deny',cancelled:true}) };
    const adapter = this.factory(s, hooks); this.adapters.set(s.id, adapter); return adapter;
  }
  /**
   * A desktop turn that ended before its provider accepted it never reached the model: its
   * transcript row says so and the message returns to an empty draft (or stays recoverable).
   */
  private returnUnacknowledged(id: string, reason: string) {
    const turn = this.unacknowledged.get(id), session = this.store.session(id);
    if (!turn || turn.returned || turn.turnId !== session.turnId) return;
    turn.returned = true;
    const message = this.store.messageById(turn.messageId);
    let restored = session.draft === turn.text && JSON.stringify((session.draftAttachments || []).map(a => a.id)) === JSON.stringify(turn.attachmentIds);
    if (!restored && !session.draft && !session.draftAttachments?.length) {
      try { this.draft(id, turn.text, undefined, undefined, turn.attachmentIds); restored = true; } catch {}
    }
    this.store.set('submission:' + id, restored ? null : { text: turn.text, attachmentIds: turn.attachmentIds, turnId: turn.turnId, time: Date.now(), state: 'uncertain' });
    // Same wording and kind as a cancelled queued message, on every client.
    if (message) this.putMessage({ ...message, kind: 'queue-cancelled', text: `Not sent — ${reason.trim()} ${restored ? 'The message is back in your draft.' : 'Recover it from the conversation menu.'}\n\n${message.text}` });
  }
  async stop(id: string): Promise<boolean> {
    // Stop wins over a pending automatic continuation, before anything else can send it.
    this.quota.cancel(id, 'stopped');
    this.providerComputer.stop(id);
    if (this.spans.enabled && this.turnTimers.has(id) && !this.stopRequests.has(id)) this.stopRequests.set(id, performance.now());
    this.sendQueue.cancel(id, 'Stopped before sending; copy this message to send it again');
    // Keep already-ready results as transcript notes. Running children can still report later.
    this.pings.dropReady(id, 'Stopped by the user');
    const existing = this.stopping.get(id); if (existing) return existing;
    const pending = Promise.resolve().then(() => this.stopTurn(id)).finally(() => { this.stopping.delete(id); this.pings.kick(id); });
    this.stopping.set(id, pending); return pending;
  }
  async stopAndClose(id:string) {
    this.sendQueue.cancel(id, 'Authorization ended before sending');
    this.pings.endAuthorization(id);
    this.quota.cancel(id, 'power');
    const wasActive=busy(this.store.session(id));
    const adapter=this.adapters.get(id);
    this.cancelApprovals(id);this.abortActions(id,new Error('Power access ended'));
    this.terminal.add(id);this.generations.set(id,(this.generations.get(id)||0)+1);
    for(const [token,owner]of this.tokens)if(owner===id)this.tokens.delete(token);
    this.adapters.delete(id);
    this.updateSession(id,{status:'stopping'});
    let timer:NodeJS.Timeout|undefined;
    try {
      await Promise.race([adapter?.close(),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Provider termination could not be confirmed')),5000);timer.unref();})]);
      this.updateSession(id,{status:'interrupted',error:'Power access ended. Managed process-group termination confirmed; detached descendants and remote work are unconfirmed.'});
      this.attachments.prune(id);
    } catch(error){this.updateSession(id,{status:'interrupted',error:'Power access ended. Provider termination is unconfirmed.'});throw error;}
    finally{if(timer)clearTimeout(timer);if(wasActive)this.finishInterruptedTurn(id);this.pings.dropReady(id,'Power access ended');}
  }
  private finishInterruptedTurn(id:string) {
    this.pendingCompletions.delete(id);this.flush();this.cancelApprovals(id);this.turnPostures.delete(id);this.turnBehavior.delete(id);
    this.returnUnacknowledged(id,'Stopped before the provider accepted it.');
    this.workflows.finish(id);
    const session=this.store.session(id);
    this.workflows.observeResult(session,this.turnReplies.get(id),'interrupted');
    this.finishNativeMemory(session);this.turnReplies.delete(id);
  }
  stopDeadlineMs = 10000; forceCloseMs = 3000;
  /** In-flight PAL actions per session ('' for user-started desktop actions). */
  actionControllers = new Map<string, Set<AbortController>>();
  abortActions(id: string, reason: Error) {
    this.nativeMemoryTurns.get(id)?.controller.abort(reason);
    for (const controller of this.actionControllers.get(id) || []) controller.abort(reason);
  }
  finishNativeMemory(session: Session, answer?: string) {
    const turn = this.nativeMemoryTurns.get(session.id);
    if (!turn) return;
    this.nativeMemoryTurns.delete(session.id);
    if (answer === undefined || turn.controller.signal.aborted || turn.epoch.aborted || !this.memoryWritable(session.id)) {
      this.memory.packets.delete(session.id); return;
    }
    const signal = AbortSignal.any([turn.controller.signal, turn.epoch]);
    const authorize = () => {
      this.memoryAuthorized(session.id, true, signal);
      if (this.closed || this.store.session(session.id).turnId !== turn.turnId) throw new Error('Memory source turn changed');
    };
    const capture = this.memory.capture(session, turn.text, answer, signal, authorize).catch(() => {});
    this.memoryCaptures.add(capture);
    void capture.finally(() => this.memoryCaptures.delete(capture));
  }
  async stopTurn(id: string) {
    this.quota.cancel(id, 'stopped');
    this.preparations.get(id)?.abort(new Error('Stopped by the user'));
    const s = this.store.session(id); if (!['starting','working','waiting','stopping'].includes(s.status)) { if(this.preparations.has(id)) await this.disconnect(id); return true; }
    this.cancelApprovals(id); this.updateSession(id, { status: 'stopping' });
    // The deadline is armed before anything is awaited: an interruption that never
    // acknowledges, or a capture editor left open, cannot hold Stop past it.
    this.abortActions(id, new Error('Stopped by the user'));
    const forced = new Promise<void>((resolve, reject) => {
      const timer=setTimeout(()=>{
        this.stopTimers.delete(timer);
        this.forceStop(id, s.turnId ?? null).then(resolve, reject);
      },this.stopDeadlineMs);this.stopTimers.add(timer);timer.unref();
    });
    await Promise.race([Promise.allSettled([this.adapters.get(id)?.interrupt()]), forced]);
    return true;
  }
  /** Bounded force-close: a close that itself hangs cannot keep the session stopping. */
  async forceStop(id: string, turnId: string | null = this.store.findSession(id)?.turnId ?? null) {
    const stillStopping = () => {
      const current = this.closed ? undefined : this.store.findSession(id);
      return current?.status === 'stopping' && (current.turnId ?? null) === turnId;
    };
    if (!stillStopping()) return;
    this.terminal.add(id);this.generations.set(id,(this.generations.get(id)||0)+1);
    for(const [token,owner]of this.tokens)if(owner===id)this.tokens.delete(token);
    this.abortActions(id,new Error('Provider force-stopped'));
    const adapter=this.adapters.get(id);this.adapters.delete(id);
    let timeout:NodeJS.Timeout|undefined;
    const confirmed=await Promise.race([adapter?.close().then(()=>true).catch(()=>false)??Promise.resolve(true),new Promise<boolean>(resolve=>{timeout=setTimeout(()=>resolve(false),this.forceCloseMs);timeout.unref();})]);if(timeout)clearTimeout(timeout);
    if(!stillStopping())return;
    const text=confirmed?'Managed process-group termination confirmed; detached descendants and remote work are unconfirmed.':'Provider termination is unconfirmed. PAL revoked this session’s tools; inspect the provider before retrying.';
    this.updateSession(id,{status:'interrupted',error:text});
    this.finishInterruptedTurn(id);
    if(confirmed)this.attachments.prune(id);
    this.emit('notice',{kind:'interrupted',sessionId:id,text});
  }
  async updateSettings(patch: any) {
    // Retired 3D appearance fields may arrive from an older desktop or phone
    // client. Ignore them so they cannot revive the renderer or be persisted.
    const { avatarRenderer: _avatarRenderer, avatarModel: _avatarModel, avatarQuality: _avatarQuality, ...acceptedPatch } = patch;
    patch = acceptedPatch;
    // Identity is edited as one draft. A paced snapshot can lag an unrelated settings
    // write, so compare these three baseline values instead of rejecting a safe save.
    if ('expectedIdentity' in patch) {
      const keys = ['personality', 'assistantName', 'avatar'] as const, expected = patch.expectedIdentity;
      if (Object.keys(patch).some(key => ![...keys, 'expectedIdentity', 'expectedRevision'].includes(key))) throw new Error('An identity draft may only update name, avatar and personality');
      let expectedAvatar: unknown;
      try { expectedAvatar = expected && typeof expected === 'object' && !Array.isArray(expected) ? validateAvatar(expected.avatar) : undefined; } catch {}
      if (!expected || typeof expected !== 'object' || Array.isArray(expected) || Object.keys(expected).length !== keys.length ||
          expected.personality !== this.settings.personality || expected.assistantName !== this.settings.assistantName || expectedAvatar !== this.settings.avatar)
        throw remoteError('REVISION_CONFLICT','Name, avatar or personality changed on another client. Reload before saving.');
    } else if (patch.expectedRevision !== undefined && patch.expectedRevision !== this.store.get('settingsRevision','0')) throw remoteError('REVISION_CONFLICT','Settings changed on another client. Reload before saving.');
    const baseline = structuredClone(this.settings);
    let next = structuredClone(baseline);
    if ('telemetry' in patch) next.telemetry = await telemetryConfiguration(patch.telemetry, next.telemetry);
    if ('personality' in patch) next.personality = validatePersonality(patch.personality);
    if ('assistantName' in patch) next.assistantName = validateAssistantName(patch.assistantName);
    if ('avatar' in patch) next.avatar = validateAvatar(patch.avatar);
    if ('minecraft' in patch) {
      const value = patch.minecraft;
      if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !['enabled', 'autoDetect'].includes(k)) || Object.values(value).some(v => typeof v !== 'boolean')) throw new Error('Invalid Minecraft settings');
      next.minecraft = { ...next.minecraft, ...value };
    }
    for (const key of ['webSearch','memory'] as const) if (key in patch) {
      const value = patch[key], allowed = key === 'webSearch' ? ['enabled','provider','searxngUrl','googleEngineId'] : ['enabled','model','extractionModel','extractionProvider','extractionConnectionId','embeddingProvider','embeddingPooling','embeddingDimensions','embeddingConnectionId','voyageRerankModel','allowCloudEmbedding','allowCloudMemory','allowCloudExtraction'];
      if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !allowed.includes(k))) throw new Error(`Invalid ${key} settings`);
      if ('enabled' in value && typeof value.enabled !== 'boolean') throw new Error(`Invalid ${key} enabled setting`);
      if (key === 'webSearch') {
        if ('provider' in value && !searchProviders.includes(value.provider)) throw new Error('Choose a supported search provider');
        if ('googleEngineId' in value && (typeof value.googleEngineId!=='string'|| !/^[a-zA-Z0-9:_-]{0,128}$/.test(value.googleEngineId))) throw new Error('Enter a valid Google search engine ID');
        if ('searxngUrl' in value) {
          if (typeof value.searxngUrl !== 'string') throw new Error('Enter a SearXNG base URL');
          if (value.searxngUrl) { const url = webUrl(value.searxngUrl, true); if (url.search || url.hash) throw new Error('Use a SearXNG base URL without query or fragment'); value.searxngUrl = url.href.replace(/\/+$/, ''); }
        }
        next.webSearch = { ...next.webSearch, ...value };
        if (next.webSearch.enabled && next.webSearch.provider === 'searxng' && !next.webSearch.searxngUrl) throw new Error('Enter your SearXNG server URL first');
      } else {
        if ('model' in value && (typeof value.model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,511}$/.test(value.model))) throw new Error('Enter an embedding model name');
        if ('extractionModel' in value && (typeof value.extractionModel !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,511}$/.test(value.extractionModel))) throw new Error('Enter an extraction model name');
        if ('extractionProvider' in value && !['ollama','google','anthropic'].includes(value.extractionProvider)) throw new Error('Choose Ollama, Gemini or Claude for extraction');
        if ('embeddingProvider' in value && !embeddingProviders.includes(value.embeddingProvider)) throw new Error('Choose a supported embedding provider');
        if ('embeddingPooling' in value && !['mean','cls'].includes(value.embeddingPooling)) throw new Error('Choose mean or CLS embedding pooling');
        if ('allowCloudEmbedding' in value && typeof value.allowCloudEmbedding !== 'boolean') throw new Error('Invalid cloud embedding permission');
        if ('allowCloudMemory' in value && typeof value.allowCloudMemory !== 'boolean') throw new Error('Invalid cloud memory permission');
        if ('allowCloudExtraction' in value && typeof value.allowCloudExtraction !== 'boolean') throw new Error('Invalid cloud extraction permission');
        if(value.voyageRerankModel!==undefined && (typeof value.voyageRerankModel!=='string'|| !/^[a-zA-Z0-9._-]{0,128}$/.test(value.voyageRerankModel))) throw new Error('Choose a Voyage reranking model');
        if ('extractionConnectionId' in value && typeof value.extractionConnectionId !== 'string') throw new Error('Choose a saved extraction account');
        next.memory = { ...next.memory, ...value };
        // An account belongs to one provider: choosing another provider returns to that provider's default key.
        if ('extractionProvider' in value && !('extractionConnectionId' in value)) next.memory.extractionConnectionId = '';
        if (next.memory.extractionConnectionId) {
          const account = this.chatConnections.get(next.memory.extractionConnectionId);
          if (account.kind === 'ollama' || account.kind !== (next.memory.extractionProvider || 'ollama')) throw new Error('Choose an account of the extraction provider');
        }
        if(next.memory.embeddingDimensions!==undefined && (!Number.isSafeInteger(next.memory.embeddingDimensions)||next.memory.embeddingDimensions!<0||next.memory.embeddingDimensions!>16384)) throw new Error('Choose an embedding dimension from 1 to 16384, or 0 for the model default');
        if(next.memory.embeddingConnectionId) {
          const account=this.chatConnections.get(next.memory.embeddingConnectionId);
          if(account.kind!==next.memory.embeddingProvider || account.kind==='ollama') throw new Error('Choose the matching hosted embedding account');
        }
        // The provider's own key is the absence of an account, not an empty one.
        for (const key of ['extractionConnectionId','embeddingConnectionId'] as const) if (!next.memory[key]) delete next.memory[key];
      }
    }
    if ('ollama' in patch) {
      const value = patch.ollama;
      if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !['host','model'].includes(k))) throw new Error('Invalid Ollama settings');
      if ('host' in value) { next.ollama.host = ollamaHost(value.host); if (next.ollama.host !== ollamaHost(this.settings.ollama.host)) next.ollama.model = ''; }
      if ('model' in value) {
        if (typeof value.model !== 'string' || value.model.length > 512) throw new Error('Invalid default model');
        if (value.model && (next.ollama.host !== ollamaHost(this.settings.ollama.host) || this.capabilities.ollama?.modelsStatus !== 'ready' || !this.capabilities.ollama.models.some((m: ModelOption) => m.id === value.model))) throw new Error('Refresh Ollama models and choose an available default');
        next.ollama.model = value.model;
      }
    }
    if ('conversationDefaults' in patch) next.conversationDefaults = conversationDefaults(patch.conversationDefaults);
    if ('compatible' in patch) next.compatible = validEndpoint(patch.compatible, next.compatible);
    if ('extensions' in patch) next.extensions = await validServers(patch.extensions);
    if ('customTools' in patch) next.customTools = await validTemplates(patch.customTools);
    if ('workbench' in patch) next.workbench = validWorkbenchSettings(patch.workbench, next.workbench);
    if ('time' in patch) next.time = validTimeSettings(patch.time, next.time);
    const endpointChanged = JSON.stringify(next.compatible) !== JSON.stringify(this.settings.compatible);
    for (const key of ['topmost','roaming','quiet','reducedMotion','expressiveCues','showMemoryCitations','hidden','paused','onboarding','bypassCliPermissions','bypassComputerPermissions','responsiveness','delegationUpdates','autoResume'] as const) if (key in patch) {
      if (typeof patch[key] !== 'boolean') throw new Error(`Invalid ${key}`); next[key] = patch[key];
    }
    if ('localServices' in patch) next.localServices = validateLocalServices(patch.localServices, next.localServices);
    if ('interfaceScale' in patch) {if(!Number.isFinite(patch.interfaceScale)||patch.interfaceScale<.8||patch.interfaceScale>1.5)throw new Error('Interface scale must be between 80% and 150%');next.interfaceScale=patch.interfaceScale;}
    if ('desktopProfile' in patch) {
      if(!['normal','focus','gaming','presentation'].includes(patch.desktopProfile))throw new Error('Unknown desktop profile');
      const keys=['hidden','quiet','reducedMotion','roaming'] as const;
      if(this.settings.desktopProfile==='normal')this.store.set('desktopProfilePrevious',Object.fromEntries(keys.map(key=>[key,this.settings[key]])));
      if(patch.desktopProfile==='normal')Object.assign(next,this.store.get('desktopProfilePrevious',{}));
      else Object.assign(next,{hidden:patch.desktopProfile!=='focus',quiet:true,reducedMotion:true,roaming:false});
      next.desktopProfile=patch.desktopProfile;
    }
    if ('homePositions' in patch) {
      const values=patch.homePositions;if(!values||typeof values!=='object'||Array.isArray(values)||Object.keys(values).length>32||Object.entries(values).some(([key,p]:[string,any])=>key.length>200||!p||![p.x,p.y].every(n=>Number.isFinite(n)&&n>=0&&n<=1)))throw new Error('Invalid monitor homes');next.homePositions=structuredClone(values);
    }
    if ('scale' in patch) { if (!Number.isFinite(patch.scale) || patch.scale < .5 || patch.scale > 3) throw new Error('Size must be between 50% and 300%'); next.scale = patch.scale; }
    if ('idleEnergy' in patch) { if (!['calm','lively'].includes(patch.idleEnergy)) throw new Error('Idle energy must be calm or lively'); next.idleEnergy = patch.idleEnergy; }
    if ('sendKey' in patch) { if (!['enter','ctrlEnter','button'].includes(patch.sendKey)) throw new Error('Choose Enter, Ctrl+Enter or the Send button for sending'); next.sendKey = patch.sendKey; }
    if ('motionIntensity' in patch) { if (!Number.isFinite(patch.motionIntensity) || patch.motionIntensity < 0 || patch.motionIntensity > 1) throw new Error('Motion intensity must be between 0 and 1'); next.motionIntensity = patch.motionIntensity; }
    if ('profile' in patch) { if (!['manual','scoped','broad'].includes(patch.profile)) throw new Error('Invalid permission profile'); next.profile = patch.profile; }
    if ('categories' in patch) {
      if (!Array.isArray(patch.categories) || !patch.categories.every((c: string) => [...actionDefinitions,...orchestrationDefinitions].some(a => a.category === c))) throw new Error('Invalid tool category');
      next.categories = [...new Set<string>(patch.categories)];
    }
    if ('position' in patch) {
      const p = patch.position;
      if (typeof p.output !== 'string' || ![p.x,p.y].every(n => Number.isFinite(n) && n >= 0 && n <= 1)) throw new Error('Invalid position'); next.position = p;
    }
    if ('roamArea' in patch) {
      const p = patch.roamArea;
      if (![p.left,p.right,p.top,p.bottom].every(n => Number.isFinite(n) && n >= 0 && n <= 1) || p.left >= p.right || p.top >= p.bottom) throw new Error('Invalid roaming bounds'); next.roamArea = p;
    }
    if ('grants' in patch) {
      if (!Array.isArray(patch.grants)) throw new Error('Invalid grants');
      next.grants = patch.grants.map((g: any) => {
        if (!next.categories.includes(g.category) || !isAbsolute(g.cwd) || !Number.isFinite(g.expires) || g.expires <= Date.now() || g.expires > Date.now()+86400000) throw new Error('Grants need a category, project, and expiry within 24 hours');
        return { category: g.category, cwd: g.cwd, expires: g.expires };
      });
    }
    if ('scripts' in patch) {
      if (!Array.isArray(patch.scripts) || patch.scripts.length > 100) throw new Error('Invalid script list');
      next.scripts = patch.scripts.map((s: any) => {
        if (!s.id || typeof s.id !== 'string' || typeof s.name !== 'string' || !isAbsolute(s.executable) || !isAbsolute(s.cwd) || !Array.isArray(s.args) || !s.args.every((v: any) => typeof v === 'string' && !v.includes('\0')) || !Number.isInteger(s.timeout) || s.timeout < 1000 || s.timeout > 600000) throw new Error('Scripts need absolute paths, argument arrays, and a 1–600 second timeout'); return s;
      });
    }
    if ('expectedIdentity' in patch) {
      if (['personality','assistantName','avatar'].some(key => (this.settings as any)[key] !== (baseline as any)[key]))
        throw remoteError('REVISION_CONFLICT','Name, avatar or personality changed on another client. Reload before saving.');
    } else if (patch.expectedRevision !== undefined && patch.expectedRevision !== this.store.get('settingsRevision','0'))
      throw remoteError('REVISION_CONFLICT','Settings changed on another client. Reload before saving.');
    // Revision-free patches merge their explicitly supplied fields into the latest state.
    // Arrays are replacements; nested configuration objects merge only supplied keys.
    const merge = (current: any, prepared: any, supplied: any, base: any): any => {
      if (!prepared || typeof prepared !== 'object' || Array.isArray(prepared) || supplied === null) return prepared;
      const result = {...current};
      const keys=new Set([...Object.keys(supplied || {}),...Object.keys(prepared).filter(key=>JSON.stringify(prepared[key])!==JSON.stringify(base?.[key]))]);
      for (const key of keys) if (Object.hasOwn(prepared,key)) result[key] = merge(current?.[key],prepared[key],supplied?.[key],base?.[key]);
      // What this change took out (a helper's account, for example) goes; what another change added meanwhile stays.
      if (base && typeof base === 'object' && !Array.isArray(base)) for (const key of Object.keys(base)) if (!Object.hasOwn(prepared,key)) delete result[key];
      return result;
    };
    const committed = structuredClone(this.settings);
    const changedKeys=new Set([...Object.keys(patch),...Object.keys(next).filter(key=>JSON.stringify((next as any)[key])!==JSON.stringify((baseline as any)[key]))]);
    for (const key of changedKeys) if (Object.hasOwn(next,key)) (committed as any)[key] = merge((committed as any)[key],(next as any)[key],patch[key],(baseline as any)[key]);
    next = committed;
    const hostChanged = next.ollama.host !== this.settings.ollama.host;
    this.store.transaction(() => {
      this.store.set('settings',next);
      this.store.set('settingsRevision',String(BigInt(this.store.get('settingsRevision','0'))+1n));
    });
    const previous = this.settings; this.settings = next;
    // The Settings endpoint and host are the default connections; editing them is editing those records.
    for(const kind of ['ollama','compatible'] as const){
      if(kind==='ollama' ? !hostChanged : !endpointChanged)continue;
      this.chatConnections.syncDefault(kind,next);
      const changed=this.chatConnections.list().find(row=>row.migrated && row.kind===kind);
      if(changed)await this.memory.service.bindingChanged('connection:'+changed.id);
    }
    // Off cancels every pending automatic continuation at once; on applies to the next interruption.
    if (previous.autoResume !== false && next.autoResume === false) this.quota.cancelAll('setting');
    if (JSON.stringify(next.webSearch) !== JSON.stringify(previous.webSearch) || next.paused !== previous.paused) { this.webController.abort(new Error('Web search settings changed')); this.webController = new AbortController(); }
    if (JSON.stringify(next.memory) !== JSON.stringify(previous.memory) || hostChanged || next.paused !== previous.paused) await this.memory.invalidate();
    if ('extensions' in patch) this.extensions.reconfigure(previous.extensions);
    if ('customTools' in patch) this.customTools.reconfigure();
    if ('minecraft' in patch && previous.minecraft?.enabled !== next.minecraft?.enabled) {
      await this.minecraft.setEnabled(next.minecraft?.enabled !== false);
    }
    this.changed();
    const effects=this.settingsEffects.catch(()=>{}).then(()=>this.telemetry.configure(this.settings.telemetry));
    this.settingsEffects=effects;
    await effects;
    // Resolve only matching permission requests; input questions must never receive invented answers.
    for (const { value } of [...this.approvals.values()]) if (this.automaticallyApprove(value.sessionId, value)) this.answer({ id: value.id, choice: 'allow' }, true);
    this.changed();
    if (hostChanged) { this.capabilities.ollama = {}; void this.refreshProviderModels('ollama').catch(() => {}); }
    if ('responsiveness' in patch) { this.spans.configure(next.responsiveness); if (!next.responsiveness) { this.turnTimers.clear(); this.stopRequests.clear(); } }
    if (endpointChanged) {
      // M13: a changed endpoint or declaration applies from a fresh connection. A reply in progress stops
      // rather than continuing against a different server or declaration; nothing is resent.
      for (const s of this.store.sessions()) if (s.provider === 'compatible') { if (busy(s)) await this.stop(s.id); await this.disconnect(s.id); }
      this.capabilities.compatible = {}; void this.refreshProviderModels('compatible').catch(() => {});
    }
    return next;
  }
  /**
   * Every PAL action runs under a controller registered to its session, combined
   * with the caller's signal, so Stop, disconnect and shutdown cancel MCP-originated
   * and model-originated work alike.
   */
  async action(name: string, args: any, sessionId?: string, signal?: AbortSignal) {
    if(this.recovery.pending)throw new Error('Recovery restart is pending');
    const controller = new AbortController(), owner = sessionId || '';
    const active = this.actionControllers.get(owner) || new Set<AbortController>();
    active.add(controller); this.actionControllers.set(owner, active);
    try { return await this.runAction(name, args, sessionId, signal ? AbortSignal.any([signal, controller.signal]) : controller.signal); }
    finally { active.delete(controller); if (!active.size && this.actionControllers.get(owner) === active) this.actionControllers.delete(owner); }
  }
  async runAction(name: string, args: any, sessionId?: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const def = validateAction(name,args);
    const memoryActionId=randomUUID(), memoryExecutionId=randomUUID();
    const recordMemory=(phase:string,exitCode?:number)=>sessionId&&this.memoryWritable(sessionId)?this.memory.actionEvent(this.store.session(sessionId),memoryActionId,memoryExecutionId,phase,name,exitCode,signal,()=>this.memoryAuthorized(sessionId,true,signal)):Promise.resolve();
    const scriptBefore=name==='script.run'?JSON.stringify(this.settings.scripts.find(s=>s.id===args.id)):undefined;
    if(this.memory.active())await recordMemory('proposed');
    // The source of this action's authority. Automatic authority (a broad project grant
    // or a permission bypass) is revalidated after every await before any side effect;
    // an explicit allow needs no unrelated grant, but the category must stay enabled.
    let authority: 'category' | 'grant' | 'bypass' | 'manual' = 'category';
    const grantValid = (settings: Settings, s: Session) => settings.profile === 'broad' && settings.grants.some(g => g.category === def.category && g.cwd === s.cwd && g.expires > Date.now());
    const authorized = () => {
      signal?.throwIfAborted();
      if (!sessionId) return;
      const current = this.settingsFor(sessionId), s = this.store.session(sessionId);
      if(s.remote&&limitedControlled(s)&&name==='files.open') { const path=realpathSync(args.path),rel=relative(s.cwd,path);if(isAbsolute(rel)||rel==='..'||rel.startsWith('../'))throw remoteError('SCOPE_DENIED','File is outside this session project.');args.path=path; }
      if (!categoryEnabled(current, def.category)) throw new Error('Desktop permission was revoked');
      if ((authority === 'grant' && !grantValid(current, s)) || (authority === 'bypass' && (current.paused || !bypassCategory(current, def.category))))
        throw new Error('The automatic permission for this action was revoked. Request it again.');
    };
    if (sessionId) {
      const s = this.store.session(sessionId);
      if (!categoryEnabled(this.settingsFor(sessionId), def.category)) throw new Error('This desktop tool is disabled in PAL settings');
      const grant = grantValid(this.settingsFor(sessionId), s);
      if (!def.readOnly && !grant && !['audio','media','timers'].includes(def.category)) {
        const detail=name==='script.run'?JSON.stringify(this.settings.scripts.find(s=>s.id===args.id) || args,null,2):JSON.stringify(args,null,2);
        const answer = await this.approval(sessionId, { kind: def.category === 'scripts' ? 'cli' : 'desktop', title: def.title, detail, choices: ['allow','deny'] });
        if (answer.choice !== 'allow') { await recordMemory('cancelled'); throw new Error('Desktop action declined'); }
        authority = answer.automatic ? 'bypass' : 'manual';
      } else if (!def.readOnly && grant) authority = 'grant';
      // A grant or enabled category can be revoked while a request awaits approval.
      authorized();
      const current = this.settingsFor(sessionId);
      if(name==='script.run'&&JSON.stringify(current.scripts.find(s=>s.id===args.id))!==scriptBefore)throw new Error('The saved script changed while approval was pending. Request it again.');
    }
    try {
      if(this.memory.active()){await recordMemory('authorized');await recordMemory('running');}
      authorized();
      if(sessionId && this.store.session(sessionId).remote && name === 'script.run' && !this.settingsFor(sessionId).scripts.some(s=>s.id===args.id))throw new Error('Saved script is not granted to this device');
      if(name==='script.run'&&JSON.stringify(this.store.settings().scripts.find(s=>s.id===args.id))!==scriptBefore)throw new Error('The saved script changed while approval was pending. Request it again.');
      let result: any;
      if (name === 'timer.list') { const remote=sessionId?this.store.session(sessionId).remote:undefined,scope=remote&&deviceRole(remote.role)!=='owner'?remote:undefined;return this.store.timers().filter(t=>!scope||t.remoteProjectId===scope.projectId); }
      if (name === 'timer.start') {
        const scope=sessionId?this.store.session(sessionId).remote:undefined;
        result = { id: randomUUID(), label: args.label || 'Timer', due: Date.now()+args.minutes*60000,...(scope?{remoteProjectId:scope.projectId}:{}) }; this.store.timer(result);
      } else result = await desktopAction(name,args,sessionId ? this.settingsFor(sessionId) : this.settings,signal,authorized);
      signal?.throwIfAborted();
      if(sessionId&&!this.store.temporary(sessionId)&&!result?.cancelled&&(typeof result?.exitCode==='number'||typeof result?.path==='string')){
        try { this.workflows.observeAction(sessionId,name,args,{...(typeof result.exitCode==='number'?{exitCode:result.exitCode}:{}),...(typeof result.path==='string'?{outputPaths:[result.path]}:{})}); } catch { /* An already-completed desktop action keeps its result even if workflow observation rejects its metadata. */ }
      }
      await recordMemory(result?.cancelled?'cancelled':'succeeded',typeof result?.exitCode==='number'?result.exitCode:undefined);
      if (def.readOnly) return result;
      if(result?.cancelled)return result;
      if(name==='screenshot.capture'&&sessionId&&result.path){
        const answer=await this.approval(sessionId,{kind:'image',title:'Share this capture with '+this.store.session(sessionId).provider+'?',detail:'The image is saved locally. Allow this session to read it?',image:result.path,choices:['allow','deny']});
        if(answer.choice!=='allow')result={message:'Capture saved locally; the user declined sharing it with this session.'};
        else if(Buffer.isBuffer(answer.verifiedImage))Object.defineProperty(result,'approvedImage',{value:answer.verifiedImage});
      }
      this.store.activity({ action: name, sessionId: sessionId || null, status: 'completed' }); this.changed();
      const reaction = def.category === 'capture' ? 'capture' : def.category === 'media' ? 'music' : 'success';
      this.emit('ui', { command: 'animate', name: reaction });
      return result;
    } catch (e: any) {
      await recordMemory('failed');
      this.store.activity({ action: name, sessionId: sessionId || null, status: 'failed', error: e.message }); this.changed();
      this.emit('ui', { command: 'animate', name: 'error' }); throw e;
    }
  }
  toolsFor(id: string): OllamaTool[] {
    const s = this.store.session(id);
    const settings = this.settingsFor(id);
    if ((s.provider !== 'ollama' && !isApiProvider(s.provider)) || settings.paused || !this.toolCalling(s)) return [];
    const definitions = [
      ...(s.ollama?.tools || s.api?.tools ? [...actionDefinitions, ...orchestrationDefinitions].filter(d => categoryEnabled(settings, d.category) && (!s.remote || d.category !== 'providers' || s.remote.caps.includes('providers.execute'))) : []),
      ...(settings.webSearch.enabled ? webDefinitions : []), ...(settings.memory.enabled && this.memory.active() && (!isApiProvider(s.provider)||settings.memory.allowCloudMemory) ? memoryDefinitions.filter(d=>!s.remote || d.readOnly || s.remote.caps.includes('memory.write')) : []),
    ];
    // A style's ceiling withholds whole tool families; it can never add one.
    const ceiling = this.resolvedBehavior(id).ceiling, inspection = this.workflows?.readOnly(id) === true;
    // A02: extension tools, already limited to tool-enabled desktop conversations in each server's scope.
    const extensions = ceiling.extensions === false || inspection ? [] : [...this.extensions.toolsFor(id), ...this.customTools.toolsFor(id)];
    const computer=!inspection&&(s.provider==='openai'||s.provider==='anthropic') && s.api?.tools && s.api.options?.nativeComputer===true && !s.temporary && !limitedControlled(s) && (!s.remote||s.remote.caps.includes('desktop.control')) && ceiling.desktop!==false && categoryEnabled(settings,'capture') && categoryEnabled(settings,'windows');
    const kept = definitions.filter(d => !(ceiling.desktop === false && actionDefinitions.includes(d)) && !(ceiling.delegation === false && orchestrationDefinitions.includes(d))
      && !((ceiling.web === false || inspection) && webDefinitions.includes(d)) && !(inspection && (orchestrationDefinitions.includes(d) || actionDefinitions.includes(d) || !d.readOnly)) && !(ceiling.memory === false && memoryDefinitions.includes(d)));
    return [...kept.map(d => {
      const offer = orchestrationDefinitions.includes(d) ? orchestrationOffer(d, settings.delegationUpdates) : d;
      return { type: 'function' as const, function: { name: d.name.replaceAll('.', '_'), description: offer.description,
        parameters: { type: 'object', properties: offer.schema, required: offer.required || Object.keys(offer.schema), additionalProperties: false } } };
    }), ...this.temporal.definitions(id).map(d => ({ type: 'function' as const, function: { name: d.name.replaceAll('.', '_'), description: d.description, parameters: { type: 'object', properties: d.schema, required: d.required || [], additionalProperties: false } } })),
      ...(computer?[computerTool]:[]),...extensions, ...this.workbench.tools(id)];
  }
  memoryToolsFor(id: string) {
    const s = this.store.session(id), settings = this.settingsFor(id);
    if (!settings.memory.enabled || !this.memory.active() || (s.provider !== 'ollama' && !settings.memory.allowCloudMemory) || this.withheld(id, 'memory') || !this.toolCalling(s)) return [];
    const inspection = this.workflows?.readOnly(id) === true;
    return memoryDefinitions.filter(d => d.readOnly || !inspection && (!s.remote || s.remote.caps.includes('memory.write')));
  }
  /** Turn-only postures for the turn in progress, and the behavior each running turn started with. */
  turnPostures = new Map<string, string>();
  /** Transcripts the running turn referred to; its replies keep them so a cited time can be opened. */
  private turnRecordings = new Map<string, NonNullable<Message['recordings']>>();
  turnBehavior = new Map<string, ResolvedBehavior>();
  /** M01: this conversation's behavior for its next request, resolved session → project → global, plus any posture. */
  resolvedBehavior(sessionId: string): ResolvedBehavior {
    const s = this.store.session(sessionId), project = this.store.db.prepare('SELECT data FROM projects WHERE cwd=?').get(s.cwd);
    const turn = this.turnPostures.get(sessionId);
    return resolveBehavior({ personality: this.settings.personality, profiles: this.presets.profiles(), projectProfileId: project ? JSON.parse(String(project.data)).behaviorProfileId : undefined,
      sessionProfileId: s.behavior?.profileId, instructions: s.behavior?.instructions, postureId: turn ?? s.behavior?.postureId, pinned: !turn && !!s.behavior?.postureId });
  }
  behaviorText(sessionId: string) { return behaviorInstructions(this.resolvedBehavior(sessionId), this.settings.assistantName); }
  /** Whether a style withholds a family of PAL tools from this conversation; styles only ever narrow. */
  withheld(sessionId: string, family: keyof ToolCeiling) { try { return this.resolvedBehavior(sessionId).ceiling[family] === false; } catch { return false; } }
  /** A posture must exist and be offered as one: a built-in posture or a style marked usable as a posture. */
  posture(id: unknown) {
    if (typeof id !== 'string' || !id) throw new Error('Choose a posture');
    const found = [...builtinPostures, ...this.presets.profiles().filter(profile => profile.posture)].find(profile => profile.id === id);
    if (!found) throw new Error('This posture no longer exists');
    return found;
  }
  /** Why memory is off for this conversation's turn, as a stable code for its recall outcome. */
  /**
   * Keeps the plan of a conversation's last request (A01): sizes, codes and source IDs, never text.
   * Reading it never repeats recall or any other work.
   */
  recordPlan(sessionId: string, plan: TurnPlan) {
    try {
      // The behavior snapshot of the request: where the style came from, any posture, and what it withheld.
      const behavior = this.turnBehavior.get(sessionId) || this.resolvedBehavior(sessionId);
      const layers = plan.layers.map(layer => layer.id !== 'personality' ? layer : { ...layer, detail: { ...(layer.detail || {}), source: behavior.source,
        ...(behavior.profile ? { style: behavior.profile.label } : {}), ...(behavior.posture ? { posture: behavior.posture.label + (behavior.posture.pinned ? ' (pinned)' : ' (this turn)') } : {}),
        ...(Object.keys(behavior.ceiling).length ? { withheld: Object.keys(behavior.ceiling) } : {}) } });
      this.store.set('turn-plan:' + sessionId, boundedPlan({ ...plan, layers, turnId: this.store.session(sessionId).turnId || '' }));
      this.usage.recordTurn(sessionId, { ...plan, turnId: plan.turnId || this.store.session(sessionId).turnId || '' });
    } catch { /* the conversation is gone */ }
  }
  /** Replaces a CLI plan's time line with the sample its adapter actually sent. */
  private recordTimeLayer(sessionId: string) {
    const plan = this.store.get<TurnPlan | null>('turn-plan:' + sessionId, null);
    if (!plan || plan.boundary !== 'cli-owned') return;
    this.store.set('turn-plan:' + sessionId, { ...plan, layers: plan.layers.map(layer => layer.id === 'temporal-context' ? this.temporal.cliLayer(sessionId, true) : layer) });
  }
  memoryOffReason(id: string) {
    const s = this.store.session(id);
    if (s.temporary) return 'temporary_conversation';
    if (!this.settings.memory.enabled) return 'setting_off';
    if (this.settings.paused) return 'paused';
    if (limitedControlled(s)) return 'remote_scope';
    return this.withheld(id, 'recall') ? 'style_withheld' : 'unavailable';
  }
  memoryWritable(id: string) { const execution=this.store.session(id).remote;return !execution||execution.caps.includes('memory.write'); }
  memoryAuthorized(id: string, write: boolean, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!this.settingsFor(id).memory.enabled || !this.memory.active() || (write && !this.memoryWritable(id))) throw remoteError('SCOPE_DENIED', 'Memory authority changed.');
  }
  async callTool(id: string, name: string, args: unknown, signal: AbortSignal) {
    signal.throwIfAborted();
    // A clock read is its own family: no desktop category, web access or memory decides it.
    const clock = timeToolNames.find(tool => tool.replaceAll('.', '_') === name);
    if (clock) return this.temporal.call(id, clock, args);
    const nativeMemory = this.store.session(id).provider !== 'ollama' && this.memoryToolsFor(id).some(d => d.name.replaceAll('.', '_') === name);
    if (!nativeMemory && !this.toolsFor(id).some(t => t.function.name === name)) throw new Error('This tool is disabled in PAL settings');
    if(name===computerToolName)return this.providerComputer.run(id,args,signal);
    if (this.workbench.registry.has(name)) return this.workbench.call(id, name, args, signal);
    if (name.startsWith('ext_')) return this.extensions.call(id, name, args, signal);
    if (name.startsWith('custom_')) return this.customTools.call(id, name, args, signal);
    const knowledge = [...webDefinitions, ...memoryDefinitions].find(d => d.name.replaceAll('.', '_') === name);
    if (knowledge) {
      if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(k => !(k in knowledge.schema)) || (knowledge.required || Object.keys(knowledge.schema)).some(k => !(k in args))) throw new Error('Invalid tool arguments');
      const p = args as Record<string, unknown>, s = this.store.session(id);
      if (name.startsWith('web_')) return this.webCall(name, p, signal, id);
      const authorize=()=>{
        this.memoryAuthorized(id,!knowledge.readOnly,signal);
        if (s.provider !== 'ollama' && !this.memoryToolsFor(id).some(d => d.name.replaceAll('.', '_') === name)) throw new Error('This tool is disabled in PAL settings');
      };
      authorize();
      const tagMemory = <T,>(value: T): T => (!this.settingsFor(id).memory.allowCloudMemory && value && typeof value === 'object') ? this.workbench.restricted(value as any, localOnly) : value;
      if (name === 'memory_search') { const result = await this.memory.recall(s, p.query, signal); authorize(); return tagMemory(this.memory.searched(s, result)); }
      if (name === 'memory_save') return tagMemory(await this.memory.save(s, p.text, p.id, undefined, true, signal, authorize));
      if (name === 'memory_forget') return tagMemory(await this.memory.forget(s, p.id, signal, authorize));
      if (name === 'memory_inspect') { const result = await this.memory.inspectForModel(s,p.id,signal,authorize); authorize(); return tagMemory(result); }
      if (name === 'memory_remember') return tagMemory(await this.memory.structured(s,'remember',p,signal,authorize));
      if (name === 'memory_correct') return tagMemory(await this.memory.structured(s,'correct',p,signal,authorize));
    }
    const orchestration = orchestrationDefinitions.find(d => d.name.replaceAll('.', '_') === name);
    if (orchestration) return orchestrate(this, id, orchestration.name, args, signal);
    const def = actionDefinitions.find(d => d.name.replaceAll('.', '_') === name);
    if (!def) throw new Error('Unknown tool');
    return this.action(def.name, args, id, signal);
  }
  /** Recent web searches per conversation, newest first: in memory only, bounded, never exported. */
  webTraces = new Map<string, SearchTrace[]>();
  recordWebTrace(sessionId: string, trace: SearchTrace) {
    const traces = [trace, ...(this.webTraces.get(sessionId) || [])].slice(0, 10);
    this.webTraces.delete(sessionId); this.webTraces.set(sessionId, traces);
    // Keep the most recently searched conversations only.
    while (this.webTraces.size > 50) this.webTraces.delete(this.webTraces.keys().next().value!);
  }
  async webCall(name: string, args: Record<string, unknown>, signal: AbortSignal, sessionId?: string) {
    if (!this.settings.webSearch.enabled || this.settings.paused) throw new Error('Web search is disabled in PAL settings');
    const guard = AbortSignal.any([signal, this.webController.signal]);
    const settings = { ...this.settings.webSearch };
    // M12: optional site and date constraints travel with the query; unknown fields are refused.
    const { query, ...constraints } = args;
    let result;
    if (name === 'web_search') {
      result = await this.web.search(query, settings, guard, sessionId ? trace => this.recordWebTrace(sessionId, trace) : undefined,
        Object.keys(constraints).length ? constraints : undefined);
    } else if (name === 'research_scholar') {
      result = await this.web.scholarly(query, guard);
    } else {
      const options = name === 'research_read' ? {
        sites: Array.isArray(args.sites) ? args.sites : undefined,
        parsePdf: (bytes:Buffer) => this.workbench.extractor.parseFile(bytes, 'source.pdf', 'application/pdf', guard),
      } : undefined;
      result = await this.web.read(args.url, guard, options);
    }
    guard.throwIfAborted(); return result;
  }
  /**
   * Per-conversation model options. Each one is accepted only for providers that take it, and an empty
   * value returns to the provider's default; nothing is sent optimistically to an endpoint.
   */
  setModelOptions(p: any) {
    const s = this.store.session(p.id), value = p.options;
    if (s.provider !== 'ollama' && !isApiProvider(s.provider)) throw new Error('These options apply to Ollama and API conversations; CLIs keep their own settings');
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !['temperature', 'maxOutputTokens', 'contextTokens', 'keepAlive'].includes(key))) throw new Error('Invalid model options');
    const next: Record<string, unknown> = {};
    if (value.temperature !== undefined && value.temperature !== null) { if (typeof value.temperature !== 'number' || value.temperature < 0 || value.temperature > 2) throw new Error('Temperature is 0–2'); next.temperature = Math.round(value.temperature * 100) / 100; }
    if (value.maxOutputTokens !== undefined && value.maxOutputTokens !== null) { if (!Number.isInteger(value.maxOutputTokens) || value.maxOutputTokens < 256 || value.maxOutputTokens > 1_000_000) throw new Error('Maximum output is 256–1,000,000 tokens'); next.maxOutputTokens = value.maxOutputTokens; }
    if (value.contextTokens !== undefined && value.contextTokens !== null) { if (s.provider !== 'ollama') throw new Error('Context allocation applies to Ollama models'); if (!Number.isInteger(value.contextTokens) || value.contextTokens < 2048 || value.contextTokens > 10_000_000) throw new Error('Context allocation is 2,048 tokens or more'); next.contextTokens = value.contextTokens; }
    if (value.keepAlive !== undefined && value.keepAlive !== null && value.keepAlive !== '') { if (s.provider !== 'ollama') throw new Error('Keep-alive applies to Ollama models'); if (typeof value.keepAlive !== 'string' || !/^(-1|0|\d{1,5}[smh])$/.test(value.keepAlive)) throw new Error('Keep-alive is a duration such as 10m, 0 to unload after each reply, or -1 to keep loaded'); next.keepAlive = value.keepAlive; }
    return this.updateSession(s.id, { modelOptions: Object.keys(next).length ? next as any : undefined });
  }
  /** Skills on the desktop: import (folder, archive, repository), review, enable, disable, remove. */
  private async skillRpc(method:string,p:any) {
    switch(method) {
      case 'skills.list':return {versions:this.skills.list(),revision:this.skills.revision()};
      case 'skills.importFolder':{if(typeof p.path!=='string'||!p.path.startsWith('/'))throw new Error('Choose a skill folder');return this.skills.importFolder(p.path);}
      case 'skills.importArchive':{if(typeof p.path!=='string'||!p.path.startsWith('/'))throw new Error('Choose a skill archive');const {readFile,stat}=await import('node:fs/promises');if((await stat(p.path)).size>25*1024*1024)throw new Error('Choose an archive up to 25 MiB');return this.skills.importArchive(await readFile(p.path),p.path);}
      case 'skills.importRepository':return this.skills.importRepository(String(p.url||''),p.ref===undefined?undefined:String(p.ref));
      case 'skills.review':return this.skills.review(String(p.versionId));
      case 'skills.enable':return this.skills.enable(p);
      case 'skills.disable':return this.skills.disable(String(p.versionId));
      case 'skills.remove':return this.skills.remove(String(p.skillId));
      default:throw new Error('Unknown skills request');
    }
  }
  /** The desktop's Terminal pane: the person at this computer is the local owner. */
  private async terminalRpc(method:string,p:any) {
    const local={kind:'local' as const},id=typeof p?.terminalId==='string'?p.terminalId:'';
    switch(method) {
      case 'terminal.profiles':return this.terminals.profiles();
      case 'terminal.list':return this.terminals.list();
      case 'terminal.create':{
        let cwd=typeof p.cwd==='string'&&p.cwd?p.cwd:undefined;
        if(!cwd&&typeof p.sessionId==='string'){const session=this.store.session(p.sessionId);cwd=session.cwd;}
        const created=this.terminals.create(local,{shell:typeof p.shell==='string'?p.shell:undefined,cwd,sessionId:typeof p.sessionId==='string'?p.sessionId:undefined,title:typeof p.title==='string'?p.title:undefined,rows:Number(p.rows)||undefined,cols:Number(p.cols)||undefined,accountVariables:p.accountVariables===true});
        return {...created,...this.terminals.snapshot(created.terminal.id)};
      }
      case 'terminal.snapshot':return this.terminals.snapshot(id);
      case 'terminal.acquireControl':return this.terminals.acquire(local,id,String(p.expectedControllerRevision),{rows:Number(p.rows)||undefined,cols:Number(p.cols)||undefined});
      case 'terminal.input':{
        if(!Array.isArray(p.events)||!p.events.length||p.events.length>64)throw new Error('Send 1–64 input events');
        for(const event of p.events){
          const keys=Object.keys(event||{});
          const ok=typeof event?.text==='string'&&keys.length===1||typeof event?.paste==='string'&&keys.length===1||(terminalKeys as readonly string[]).includes(event?.key)&&keys.every(k=>k==='key'||k==='mods')||Number.isInteger(event?.char)&&keys.every(k=>k==='char'||k==='mods');
          if(!ok)throw new Error('Invalid terminal input');
        }
        return this.terminals.input(local,id,String(p.leaseId),Number(p.epoch),Number(p.sequence),p.events);
      }
      case 'terminal.inputStatus':return this.terminals.inputStatus(local,id,String(p.leaseId),Number(p.epoch));
      case 'terminal.resize':return this.terminals.resize(local,id,String(p.leaseId),Math.max(4,Math.min(300,Number(p.rows)||24)),Math.max(10,Math.min(500,Number(p.cols)||80)));
      case 'terminal.interrupt':return this.terminals.interrupt(id);
      case 'terminal.release':return this.terminals.release(local,id);
      case 'terminal.close':return this.terminals.close(id);
      case 'terminal.forget':return this.terminals.forget(id);
      case 'terminal.history':return this.terminals.history(id,p.before===undefined?undefined:Number(p.before),Math.max(1,Math.min(1000,Number(p.limit)||200)));
      default:throw new Error('Unknown terminal request');
    }
  }
  /** Turns Workbench families on or off for one conversation. Narrowing applies to the next request at once. */
  setCapabilities(p: any) {
    const s = this.store.session(p.id), capabilities = validCapabilities(p.capabilities);
    if (s.provider !== 'ollama' && !isApiProvider(s.provider)) throw new Error('Files, Images and Analysis apply to Ollama and API conversations');
    if (s.temporary || limitedControlled(s)) throw new Error('Temporary conversations and conversations controlled from a limited phone stay without Files, Images and Analysis');
    if (s.mode !== 'managed') throw new Error('Hand this conversation to PAL first');
    if (p.expectedConfigRevision !== undefined && p.expectedConfigRevision !== (s.configRevision || '0')) throw remoteError('REVISION_CONFLICT', 'Conversation settings changed. Reopen them and try again.');
    const next = Object.fromEntries(workbenchFamilies.filter(family => capabilities[family]).map(family => [family, true]));
    this.store.activity({ action: 'session.capabilities', sessionId: s.id, capabilities: Object.keys(next) });
    return this.updateSession(s.id, { capabilities: Object.keys(next).length ? next : undefined });
  }
  async configureSession(p: any, authorize?: () => void, remoteExecution?: RemoteExecution) {
    if (this.deleting.has(p.id) || this.sending.has(p.id) || this.stopping.has(p.id)) throw new Error('This session is busy');
    this.sending.add(p.id);
    try {
      const s = this.store.session(p.id), api=isApiProvider(s.provider), local=s.provider==='ollama';
      if (s.mode!=='managed') throw new Error('Hand this session to PAL before changing its model');
      if (['starting','working','waiting','stopping'].includes(s.status)) throw new Error('Stop the current turn before changing its model');
      const remoteNative=limitedControlled(s)&&!local;
      if(remoteNative&&!remoteExecution)throw new Error('Detach this conversation from mobile control before changing its model on the desktop');
      const revision=s.configRevision||'0';
      const check=()=>{authorize?.();const current=this.store.session(s.id);if(remoteNative&&(!current.remote||current.remote.deviceId!==remoteExecution!.deviceId||current.remote.scopeVersion!==remoteExecution!.scopeVersion||!this.remoteAuthority?.(remoteExecution!,current)))throw remoteError('AUTH_REVOKED','Remote authority changed.');if((current.configRevision||'0')!==revision||(p.expectedConfigRevision!==undefined&&p.expectedConfigRevision!==revision))throw remoteError('REVISION_CONFLICT','Conversation settings changed. Reopen Model and try again.');};
      check();
      if(typeof p.model!=='string'||p.model.length>512||/[\x00-\x1f\x7f]/.test(p.model))throw new Error('Choose a valid model');
      // Moving to another named connection changes where the history goes: a reviewed change only.
      const target=p.connectionId!==undefined&&p.connectionId!==s.connectionId?this.chatConnections.get(p.connectionId,local?'ollama':api?s.provider as import('./provider-catalog.ts').ApiProvider:undefined):undefined;
      if(p.connectionId!==undefined&&p.connectionId!==s.connectionId&&!local&&!api)throw new Error('Only Ollama and compatible conversations use named connections');
      if(target&&p.destinationReviewed!==true)throw new Error('Moving a conversation to another connection changes where its history is sent. Review the destination and confirm.');
      if(target&&limitedControlled(s))throw new Error('Detach this conversation from mobile control before moving it');
      const modelId=p.model.trim(),oldTools=s.ollama?.tools||s.api?.tools||false;
      const tools=p.tools===undefined?oldTools:p.tools;
      if(typeof tools!=='boolean'||(!api&&!local&&tools))throw new Error('Choose a valid assistance mode');
      if(s.temporary&&tools)throw new Error('PAL tools are unavailable in temporary conversations');
      if(tools&&!this.toolCalling({...s,model:modelId,connectionId:target?.id??s.connectionId}))throw new Error('This endpoint is not declared to support tools. Turn on tool calling for it in Settings → Connections if it does.');
      if(tools&&!oldTools&&!p.trusted&&!this.settings.bypassCliPermissions)throw new Error('Confirm that you trust this project before enabling delegation');
      if((local||api)&&!modelId)throw new Error('Choose a model or enter its API model ID');
      const effort=p.effort===undefined?(modelId===s.model?s.effort||'':''):p.effort;
      if(typeof effort!=='string'||effort.length>32||/[\x00-\x1f\x7f]/.test(effort))throw new Error('Choose a valid reasoning effort');
      if(api)this.validateEffort(s.provider as import('./provider-catalog.ts').ApiProvider,modelId,effort,target?.id||s.connectionId);
      if(local&&effort)throw new Error('This provider uses the model’s default reasoning settings');
      if(local){
        if(!s.ollama)throw new Error('Missing Ollama connection settings');
        const models=await withOllamaCredential(this.ollamaKey(target?.id||s.connectionId),()=>ollamaModels(target?target.ollama!.host:s.ollama!.host)),model=models.find(m=>m.id===modelId);
        if(!model)throw new Error('Choose an available Ollama model');
        if(tools&&!model.capabilities?.includes('tools'))throw new Error('This model does not support tools');
        if(!model.capabilities?.includes('vision')&&this.store.get<OllamaMessage[]>('ollama:'+s.id,[]).some(m=>m.images?.length))throw new Error('This conversation contains images. Choose a model with Images, or start a new conversation.');
      }else if(!api&&(modelId!==s.model||effort!==s.effort&&!!effort)){
        const models:ModelOption[]=this.capabilities[s.provider]?.modelsStatus==='ready'?this.capabilities[s.provider].models:await this.refreshProviderModels(s.provider);
        const selected=modelId?models.find(m=>m.id===modelId):models.find(m=>m.isDefault);
        if(modelId&&!selected)throw new Error('Choose a model available to this provider');
        if(effort&&!selected?.efforts.some(e=>e.id===effort))throw new Error('Choose an effort available for this model');
      }
      check();
      const providerOptions = api && p.providerOptions !== undefined ? validateProviderOptions(s.provider as import('./provider-catalog.ts').ApiProvider, p.providerOptions, {variant:target?.variant ?? (s.connectionId ? this.chatConnections.get(s.connectionId).variant : undefined)}) : target&&target.id!==s.connectionId ? undefined : s.api?.options;
      if(JSON.stringify(providerOptions)===JSON.stringify(s.api?.options)&&modelId===s.model&&effort===(s.effort||'')&&tools===oldTools&&!target)return this.store.session(s.id);
      // Invalidate callbacks before closing; late events from the old adapter cannot
      // overwrite the newly chosen model, transcript, or completion status.
      await this.disconnect(s.id);check();
      if(api&&(modelId!==s.model||target))this.store.set('api:'+s.id,portableApiHistory(this.store.get<OllamaMessage[]>('api:'+s.id,[])));
      if(target)clearRouteCache();
      // A continuation after a usage limit keeps the original model and account: a change ends a pending one now.
      const configured=this.updateSession(s.id,{model:modelId,effort,...(local?{ollama:{...s.ollama!,...(target?{host:target.ollama!.host}:{}),tools}}:api?{api:{tools,...(providerOptions?{options:providerOptions}:{})}}:{}),...(target?{connectionId:target.id,connectionRevision:target.revision}:{}),error:undefined});
      this.quota.recheck(s.id);
      return this.store.findSession(s.id)??configured;
    } finally { this.sending.delete(p.id); this.pings.kick(p.id); }
  }
  /**
   * Deletes a saved conversation: transcript, draft, attachments, queued and recovery records,
   * completions, bookmarks and result cards. Memory derived from it stays under Forget.
   */
  async deleteSession(p: any) {
    const s = this.store.session(p.id);
    if (p.confirmed !== true) throw new Error('Confirm deleting this conversation');
    if (s.temporary) throw new Error('Discard temporary conversations instead');
    if (busy(s) || this.sending.has(s.id) || this.stopping.has(s.id) || (s.agents || []).some(a => this.agentActive(a)) || [...this.approvals.values()].some(a => a.value.sessionId === s.id))
      throw new Error('Stop this conversation before deleting it');
    if (this.power.effective(s).leaseId) throw new Error('End this conversation’s power session before deleting it');
    if (this.store.sessions().some(child => child.parentId === s.id && busy(child))) throw new Error('Stop its delegated conversations before deleting it');
    this.deleting.add(s.id);
    try { await this.disconnect(s.id); } catch(error) {
      this.updateSession(s.id,{status:'interrupted',error:'Deletion is incomplete because provider termination is unconfirmed. Retry deletion to finish cleanup; sending remains blocked.'});
      throw error;
    }
    try {await this.providerFiles.removeSession(s.id);}catch(error){this.deleting.delete(s.id);throw error;}
    this.sendQueue.cancel(s.id, 'Conversation deleted');
    this.workflows.finish(s.id); this.workflows.forgetSession(s.id); this.minecraft.forgetSession(s.id);
    this.attachments.removeSession(s.id);
    this.workbench.removeSession(s.id);
    this.store.deleteSession(s.id); this.quota.forget(s.id);
    for (const map of [this.settledReplies, this.deliveredReplies, this.turnReplies, this.pendingCompletions, this.unacknowledged, this.generations, this.turnOrigins]) map.delete(s.id);
    this.pings.forget(s.id); this.pings.forgetChild(s); this.temporal.forget(s.id);
    this.terminal.delete(s.id); this.memory.packets.delete(s.id); this.webTraces.delete(s.id); this.collections.forgetSession(s.id);
    this.completions = this.completions.filter(c => c.sessionId !== s.id); this.persistCompletions(); this.clearCompanion(s.id);
    for (const row of this.store.db.prepare("SELECT key,value FROM meta WHERE key LIKE 'memory-review:%'").all()) {
      const proposals = JSON.parse(String(row.value)) as { sessionId: string }[];
      if (proposals.some(proposal => proposal.sessionId === s.id)) this.store.set(String(row.key), proposals.filter(proposal => proposal.sessionId !== s.id));
    }
    const navigation = this.store.get<{ favorites: string[]; recents: string[] }>('navigation', { favorites: [], recents: [] });
    if ([...navigation.favorites, ...navigation.recents].includes('session:' + s.id))
      this.store.set('navigation', { favorites: navigation.favorites.filter(id => id !== 'session:' + s.id), recents: navigation.recents.filter(id => id !== 'session:' + s.id) });
    for (const child of this.store.sessions()) if (child.parentId === s.id) this.updateSession(child.id, { parentId: undefined });
    for (const owner of ['ui', 'overlay'] as const) if (this.attention[owner].sessionId === s.id) {
      this.attention[owner] = { owner, sessionId: '', listening: false };
      this.emit('ui', { command: 'attention', ...this.attention[owner] });
    }
    this.changed();
    return true;
  }
  checkingTimers = false;
  async checkTimers() {
    if (this.checkingTimers||this.recovery.pending) return;
    if (!this.closed) { this.workbench.timedMedia.tick(); void this.workbench.track(this.workbench.analyses.tick()).catch(() => {}); this.quota.tick(); }
    this.checkingTimers = true;
    try {
      for (const t of this.store.timers()) if (!t.paused && t.due <= Date.now()) {
        // Claim each timer atomically just before delivery: a stale sweep or a timer
        // cancelled during an earlier notification never produces a second notice.
        if (!this.store.removeTimer(t.id)) continue;
        if(t.repeatMinutes)this.store.timer({...t,due:Date.now()+t.repeatMinutes*60000});
        this.emit('notice', { kind: 'timer', text: t.label, timerId: t.id, ...(t.remoteProjectId ? { remoteProjectId: t.remoteProjectId } : {}) }); this.changed();
        if(!this.settings.quiet)await exec('notify-send', ['--app-name=PAL', 'PAL · Timer', t.label], { timeout: 5000 }).catch(() => {});
      }
    } finally { this.checkingTimers = false; }
  }
  async history(provider: string, signal?:AbortSignal) {
    signal?.throwIfAborted();
    if (provider === 'codex') {
      const process = new RpcProcess(providerExecutable('codex'), ['app-server'], homedir());
      process.on('fault', () => {});
      const abort=()=>{void process.close().catch(() => {});};signal?.addEventListener('abort',abort,{once:true});
      try {
        await process.request('initialize', { clientInfo: { name: 'pal-history', version: buildIdentity().version } }); process.write({ method: 'initialized' });
        const r = await process.request('thread/list', { limit: 100, useStateDbOnly: true });
        signal?.throwIfAborted();return (r.data || []).map((t: any) => ({ nativeId: t.id, title: t.name || t.preview || t.id, cwd: t.cwd, provider, mode: 'historical' }));
      } finally { signal?.removeEventListener('abort',abort);await process.close(); }
    }
    if (provider === 'antigravity') return antigravityHistory(signal);
    if (provider !== 'claude') throw new Error('Unknown provider');
    const root = join(homedir(), '.claude/projects'), candidates: {path:string;time:number}[] = [];
    for (const directory of await readdir(root).catch(() => [])) {
      const dir = join(root,directory);
      for (const file of await readdir(dir).catch(() => [])) if (file.endsWith('.jsonl')) {
        const path = join(dir,file); const s = await stat(path); candidates.push({path,time:s.mtimeMs});
      }
    }
    const entries = [];
    for (const c of candidates.sort((a,b) => b.time-a.time).slice(0,100)) {
      const f = await open(c.path,'r'); const buffer = Buffer.alloc(256*1024);
      try {
        const {bytesRead} = await f.read(buffer,0,buffer.length,0);
        const lines = buffer.subarray(0,bytesRead).toString().split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
        const meta = lines.find(v => v.sessionId && v.cwd); if (!meta) continue;
        entries.push({ provider, nativeId: meta.sessionId, cwd: meta.cwd, title: (claudeTranscriptTitle(lines) || meta.sessionId).slice(0,100), mode: 'historical' });
      } finally { await f.close(); }
    }
    return entries;
  }
  async rpc(method: string, p: any = {}) : Promise<any> {
    const readOnly=['state.field','session.hydrate','state','settings.inspect','projects.list','session.messages','session.messageText','session.recovery','session.context','navigation.search','sessions.list','session.search','bookmarks.list','capsules.get','recipes.list','recipes.versions','results.list','memoryReview.list','memoryReview.recalled','recovery.status','diagnostics.preview','utility.list','utility.calculate','utility.convert','ui.panel','ui.attention','session.stop','session.cancelResume','approval.answer','power.end','personality.preview','presets.list','behavior.postures','behavior.resolve','behavior.preview','session.export','models.local','memory.embeddingImpact','collections.list','packages.export','packages.preview','extensions.status','extensions.writes','extensions.importPreview','setups.list','setups.preview','setups.export','specialists.list','tables.preview','time.now','time.elapsed','time.conversation','time.zones','diagnostics.spans','diagnostics.uiLag','services.list','services.log','workspace.history','code.status','code.find','code.around','code.linkable'].includes(method)||Workbench.readOnly.includes(method);
    if(readOnly||method==='recovery.activate'||method==='recovery.cancel'||method==='recovery.backupCancel')return this.rpcInner(method,p);
    return this.withMutation(()=>this.rpcInner(method,p));
  }
  activeMutations=0;
  /** False once shutdown begins: changes already running finish, none starts. */
  acceptingMutations=true;
  private mutationsIdle=new Set<()=>void>();
  async withMutation<T>(work:()=>Promise<T>):Promise<T>{
    if(this.recovery.pending)throw new Error('Recovery is pending. Wait for the broker to restart before making changes.');
    if(!this.acceptingMutations||this.closed)throw new Error('PAL is shutting down; nothing new is started.');
    this.activeMutations++;
    try{return await work();}finally{if(--this.activeMutations===0)for(const idle of this.mutationsIdle)idle();}
  }
  /** Shutdown's first step: refuse new local and remote changes before owned services are torn down. */
  refuseMutations(){this.acceptingMutations=false;this.recovery.stopBackup();}
  /** Resolves when no change is running. */
  mutationsSettled():Promise<void>{
    if(!this.activeMutations)return Promise.resolve();
    return new Promise(resolve=>{const idle=()=>{this.mutationsIdle.delete(idle);resolve();};this.mutationsIdle.add(idle);});
  }
  private async rpcInner(method:string,p:any):Promise<any>{
    if(method==='telemetry.pause'){if(typeof p.paused!=='boolean')throw new Error('Invalid telemetry pause');return this.telemetry.pause(p.paused);}
    if(method==='telemetry.clear')return this.telemetry.clear();
    if(method==='telemetry.status')return this.telemetry.status;
    if(method==='session.read'){const result=this.organization.dispatch(method,p);this.completions=this.completions.filter(c=>c.sessionId!==p.id);this.persistCompletions();this.changed();return result;}
    if(method==='session.organize'){
      const result=this.organization.dispatch(method,p);
      if(!result.pinned || result.archived) this.clearCompanion(p.id);
      this.changed(); return result;
    }
    if(method.startsWith('terminal.'))return this.terminalRpc(method,p);
    if(method.startsWith('skills.'))return this.skillRpc(method,p);
    if(method==='evaluation.models')return jevModels(this.credentials.key('jev'));
    if(method.startsWith('providerManifests.'))return providerManifest(this,method.slice('providerManifests.'.length),p);
    if(method==='workspace.history')return this.workspaceHistory.list(p||{});
    if(method==='workspace.historyErase')return this.workspaceHistory.erase(p||{});
    if(method.startsWith('originalFiles.'))return this.providerFiles.rpc(method.slice('originalFiles.'.length),p);
    if(method.startsWith('providerInference.'))return this.providerInference.rpc(method,p);
    if(method.startsWith('providerBridge.'))return this.providerBridge.rpc(method,p);
    if(method.startsWith('media.timed.'))return this.workbench.timedMedia.rpc(method.slice('media.timed.'.length),p);
    if(method==='usage.summary')return this.usage.summary({days:Number(p.days)||30,...(typeof p.sessionId==='string'?{sessionId:p.sessionId}:{})});
    if(method==='usage.policy')return this.usage.policy();
    if(method==='usage.setPolicy')return this.usage.setPolicy(p);
    if(method.startsWith('projects.'))return this.projects.dispatch(method,p);
    if(['workspace.','files.','changes.','artifacts.','images.','recordings.','operations.','codelab.','commands.','references.','shelf.'].some(prefix=>method.startsWith(prefix)))return this.workbench.dispatch(method,p);
    if(method==='session.capabilities')return this.setCapabilities(p);
    if(method==='session.modelOptions')return this.setModelOptions(p);
    if(['capsules.','recipes.','results.'].some(prefix=>method.startsWith(prefix)))return this.workflows.dispatch(method,p);
    if(/^memory\.(curation|retention|models)\./.test(method)){
      const {sessionId,...params}=p;
      return this.memory.graph(sessionId?this.store.session(sessionId):undefined,method.slice(7).replaceAll('.','_'),params);
    }
    if(method.startsWith('memoryReview.'))return this.memoryReview.dispatch(method,p);
    if(method.startsWith('presets.'))return this.presets.dispatch(method,p);
    if(method.startsWith('recovery.'))return this.recovery.dispatch(method,p);
    if(method.startsWith('utility.')||method.startsWith('routine.')||['timer.pause','timer.resume','timer.repeat'].includes(method))return this.utilities.dispatch(method,p);
    if(['sessions.list','session.search','session.organize','session.read','folders.save','folders.delete','bookmarks.list','message.bookmark','navigation.search','navigation.record','navigation.favorite'].includes(method))return this.organization.dispatch(method,p);
    switch (method) {
      case 'state': return this.snapshot();
      // The desktop's own clock: exact without a model, and available whatever models are told.
      case 'time.now': { const choice = p.sessionId ? this.temporal.preview(this.store.session(p.sessionId).id) : this.temporal.preview(); return { ...this.temporal.now(p.sessionId ? this.store.session(p.sessionId).id : undefined, p.timeZone), ...(p.timeZone === undefined && choice.reason ? { reason: choice.reason } : {}) }; }
      case 'time.elapsed': { const q = validTimeArguments('time.elapsed', { anchor: p.anchor, ...(p.messageId === undefined ? {} : { messageId: p.messageId }) }); return this.temporal.elapsed(this.store.session(p.sessionId).id, q.anchor!, q.messageId); }
      case 'time.conversation': return this.temporal.conversation(this.store.session(p.sessionId).id);
      case 'time.zones': return zoneList(this.temporal.service.read().wall);
      case 'session.timeZone': {
        const s = this.store.session(p.id);
        if (p.expectedConfigRevision !== undefined && p.expectedConfigRevision !== (s.configRevision || '0')) throw remoteError('REVISION_CONFLICT', 'Conversation settings changed on another client. Review them and try again.');
        return this.temporal.setZone(s.id, p.timeZone);
      }
      case 'settings.inspect': return { bypassCliPermissions: this.settings.bypassCliPermissions, settingsRevision: this.store.get('settingsRevision','0') };
      case 'state.field': return this.snapshotField(p);
      case 'session.create': return this.create(p);
      case 'session.configure': return this.configureSession(p);
      case 'session.send': if(this.recovery.pending)throw new Error('Recovery restart is pending');return this.send(p);
      case 'session.stop': return this.stop(p.id);
      // Cancel auto-resume: the pending continuation goes, and one already handed over is stopped.
      case 'session.cancelResume': {
        const s = this.store.session(p.id), running = !!this.quota.attemptOf(s) && busy(s);
        const cancelled = this.quota.cancel(s.id, 'user');
        if (running) await this.stop(s.id);
        return cancelled;
      }
      case 'session.disconnect': return this.disconnect(p.id);
      case 'session.discardTemporary': {const s=this.store.session(p.id);if(!s.temporary)throw new Error('This is a saved conversation');await this.stopAndClose(s.id);this.webTraces.delete(s.id);this.completions=this.completions.filter(c=>c.sessionId!==s.id);this.clearCompanion(s.id);this.settledReplies.delete(s.id);this.deliveredReplies.delete(s.id);this.temporal.forget(s.id);this.store.discardTemporary(s.id);this.quota.forget(s.id);this.turnOrigins.delete(s.id);this.changed();return true;}
      case 'session.delete': return this.deleteSession(p);
      case 'session.detachRemote': { await this.disconnect(p.id); const detached=this.updateSession(p.id,{remote:undefined,effectivePolicy:undefined}); this.quota.recheck(p.id); return this.store.findSession(p.id) ?? detached; }
      // Byte-bounded pages, newest first by cursor; clients load older pages on request.
      case 'session.hydrate': { const {id,revision,draftRevision,draft,draftAttachments,view}=this.store.session(p.id); return {version:1,session:{id,revision,draftRevision,draft,draftAttachments,view}}; }
      case 'session.messages': this.flush(); return messagePage(this.store, p.id, p.before, p.maxBytes);
      case 'session.messageText': this.flush(); return messageChunk(this.store, p.id, p.messageId, p.offset, p.expectedRevision);
      case 'session.draft': return this.draft(p.id, p.text, p.expectedRevision, Number(p.scroll) || 0,p.attachmentIds,p.view);
      case 'attachments.import': {const asset=await this.attachments.import(p.sessionId,p.path,this.imageRefusal(this.store.session(p.sessionId)));this.changed();return asset;}
      case 'attachments.remove': return this.attachments.remove(p.sessionId,p.id);
      case 'attachments.keepInDraft': {const s=this.store.session(p.sessionId),assets=this.attachments.resolve(s.id,[p.attachmentId]);if(!(s.draftAttachments||[]).some(a=>a.id===p.attachmentId)){const next=[...(s.draftAttachments||[]),...assets];this.attachments.resolve(s.id,next.map(a=>a.id));s.draftAttachments=next;this.store.saveSession(s);this.changed();}return s;}
      case 'session.recovery': return this.store.get('submission:'+this.store.session(p.id).id,null);
      case 'session.dismissRecovery': {const session=this.store.session(p.id);this.store.set('submission:'+session.id,null);this.attachments.prune(session.id);return true;}
      case 'session.recoverDraft': {
        const s=this.store.session(p.id),record=this.store.get<any>('submission:'+s.id,null);
        if(!record?.text)throw new Error('No recoverable submission');
        return this.draft(s.id,record.text,p.expectedRevision,s.scroll,record.attachmentIds||[]);
      }
      case 'session.context': {
        const s=this.store.session(p.id),packet=this.memory.packets.get(s.id);
        const text=typeof p.text==='string'?p.text:s.draft;
        const attachments=p.attachmentIds===undefined?s.draftAttachments||[]:this.attachments.resolve(s.id,p.attachmentIds);
        return {destination:{provider:s.provider,model:s.model||'Provider default',cwd:s.cwd,host:s.ollama?.host},attachments,
          estimatedTokens:Math.ceil((text.length+attachments.filter(a=>a.kind==='text').reduce((n,a)=>n+a.size,0))/3),
          estimateLabel:'Estimate for this text and attached text files; excludes images, instructions and provider history.',
          memories:packet?.evidence||[],memoryLabel:'Evidence supplied for the most recent turn. Recall for the next turn is selected at submission.',
          recallOutcome:this.memory.outcomes(s.id)[0]||null,webSearches:this.webTraces.get(s.id)||[],
          // The plan of the last request actually sent, distinct from the estimate above for the draft.
          lastPlan:this.store.get('turn-plan:'+s.id,null),
          behavior:this.resolvedBehavior(s.id),
          ...(await this.workbench.contextFacts(s,AbortSignal.timeout(4000)).catch(()=>({}))),
          time:{enabled:this.temporal.enabled(),timing:this.temporal.timingEnabled(),override:s.timeZone||null,...this.temporal.preview(s.id)},
          nativeContext:s.provider==='ollama'||isApiProvider(s.provider)?'Conversation context is managed by PAL.':'The native CLI may additionally read its session history, project instructions and files. PAL cannot measure all of that context.'};
      }
      case 'session.nativeFork': {const source=this.store.session(p.id);const nativeId=source.provider==='antigravity'?await forkAntigravity(source):await forkCodex(source);return this.create({provider:source.provider,nativeId,handoffConfirmed:true,cwd:source.cwd,model:source.model,...(source.effort?{effort:source.effort}:{}),title:'Fork · '+source.title,trusted:true});}
      case 'session.branch': {
        const source=this.store.session(p.id);
        if(typeof p.text!=='string'||!p.text.trim()||p.text.length>100000)throw new Error('Review the selected context first');
        const branch=await this.create({provider:p.provider||source.provider,cwd:source.cwd,...(!p.provider||p.provider===source.provider?{connectionId:source.connectionId,providerOptions:source.api?.options,effort:source.effort}:{}),model:p.provider&&p.provider!==source.provider?(p.model||''):source.model,title:'Branch · '+source.title,temporary:source.temporary===true,trusted:p.trusted===true,tools:source.ollama?.tools||source.api?.tools});
        if (!branch.temporary) {
          for (const root of this.workbench.roots.list(source.id)) {
            if (root.kind !== 'folder') continue;
            await this.workbench.roots.add(branch.id, root.path, root.policy, root.primary).catch(() => {});
          }
        }
        return this.draft(branch.id,p.text);
      }
      case 'pal.importFromStock.preview': return previewStockPalImport(typeof p?.sourceDir === 'string' ? p.sourceDir : undefined);
      case 'pal.importFromStock.apply': {
        const result = applyStockPalImport(this.store, { personality: p?.personality === true, presets: p?.presets === true, recipes: p?.recipes === true, ollamaHost: p?.ollamaHost === true, ...(typeof p?.sourceDir === 'string' ? { sourceOverride: p.sourceDir } : {}) });
        const saved = this.store.get<Partial<Settings>>('settings', {});
        this.settings = { ...this.settings, ...saved, ollama: { ...this.settings.ollama, ...(saved.ollama || {}) } };
        this.changed();
        return result;
      }
      case 'session.rename': return this.updateSession(p.id, { title: sessionTitle(p.title) });
      case 'session.link': {
        if (!['codex','claude','antigravity'].includes(p.provider)) throw new Error('Terminal linking is available for Codex, Claude and AntiGravity');
        const s=await this.create({...p,trusted:true,nativeId:null});
        this.store.set('link:'+s.id,{pid:p.pid,address:p.address || ''});
        return this.updateSession(s.id,{mode:'linked',title:p.title || `${p.provider} · terminal`,status:'idle'});
      }
      case 'session.linkEnded': return this.updateSession(p.id,{status:'disconnected'});
      case 'session.terminal': {
        const link=this.store.get<any>('link:'+p.id,null);if(!link?.address)throw new Error('The terminal window could not be identified; switch to it manually');
        return this.action('windows.focus',{address:link.address});
      }
      case 'session.history': return this.history(p.provider);
      case 'provider.models': {
        if(p.operation && p.operation!=='chat'){
          if(!isApiProvider(p.provider)||!catalogOperations.includes(p.operation))throw new Error('Choose a supported service catalog');
          const s=p.sessionId?this.store.session(p.sessionId):undefined;if(s&&s.provider!==p.provider)throw new Error('Choose the conversation provider');
          return apiModels(p.provider,this.accountAccess(p.provider,p.connectionId||s?.connectionId),p.operation,this.ending.signal);
        }
        if (p.sessionId) { const s = this.store.session(p.sessionId); if(p.provider!==s.provider)throw new Error('Choose this conversation’s provider'); return this.sessionModels(s); }
        if(!(providerIds as readonly string[]).includes(p.provider))throw new Error('Unknown provider');
        return this.refreshProviderModels(p.provider);
      }
      // Who serves one OpenRouter model: a free question that names only the model.
      case 'provider.modelEndpoints': {
        if (p.provider !== 'openrouter') throw new Error('Only OpenRouter names who serves a model');
        const access = this.accountAccess('openrouter', p.connectionId || undefined);
        return { endpoints: await modelEndpoints(p.model, path => apiGet('openrouter', access, path, AbortSignal.timeout(20_000))) };
      }
      case 'approval.answer': return this.answer(p);
      case 'companion.dismiss': {
        if (typeof p.id !== 'string') throw new Error('Invalid reply');
        this.companionReplies = this.companionReplies.filter(reply => reply.id !== p.id);
        this.changed(); return true;
      }
      case 'completion.dismiss': {
        if (typeof p.id !== 'string') throw new Error('Invalid completion');
        this.completions = this.completions.filter(c => c.id !== p.id);this.persistCompletions();
        this.changed(); return true;
      }
      case 'provider.credentials': {
        if (p.provider==='ollama_cloud' && p.connectionId){
          const account=this.chatConnections.get(p.connectionId,'ollama');
          if(!isDirectOllama(account.ollama!.host))throw new Error('Choose an Ollama Cloud account');
          const status=this.credentials.update(p.provider,p.key,'https://ollama.com','connection:'+account.id);
          for(const session of this.store.sessions().filter(s=>s.connectionId===account.id))await this.retireAccountSession(session.id);
          this.changed();return status.ollama_cloud;
        }
        if ((serviceCredentialIds as readonly string[]).includes(p.provider) && p.provider!=='elevenlabs') {
          if (p.connectionId) throw new Error('Choose the service credential');
          const status=this.credentials.update(p.provider,p.key); this.changed(); return status[p.provider];
        }
        if (!isApiProvider(p.provider)) throw new Error('Choose an API provider');
        // M13: a compatible endpoint's key is saved for the endpoint's current origin only.
        const account = p.connectionId ? this.chatConnections.get(p.connectionId,p.provider) : undefined;
        const origin = account ? credentialDestination(account) : p.provider === 'compatible' ? endpointOrigin(this.settings.compatible.baseUrl) : undefined;
        const status = this.credentials.update(p.provider,p.key,origin,account ? 'connection:'+account.id : undefined);
        this.memory.service.controller.abort(new Error('API credentials changed'));
        this.memory.service.controller = new AbortController();
        this.memory.service.extractor = undefined;
        await this.memory.ready;
        const changedRef=account?.id || (p.provider==='compatible'?this.chatConnections.list().find(row=>row.kind==='compatible'&&row.migrated)?.id:undefined);
        if(p.provider!=='compatible'||changedRef)await this.memory.service.bindingChanged(changedRef?'connection:'+changedRef:'native:'+p.provider);
        this.modelGenerations.set(p.provider,(this.modelGenerations.get(p.provider)||0)+1);
        if (!account) this.capabilities[p.provider]={...status[p.provider],available:false,models:[],modelsStatus:'unknown',remoteRestricted:false,label:apiLabel(p.provider,this.apiAccess(p.provider)),...(p.provider==='compatible'?{endpoint:this.settings.compatible.baseUrl,declared:declared(this.settings.compatible)}:{})};
        // Revoking a key also stops an in-flight tool loop before another request can leave.
        for(const s of this.store.sessions())if(s.provider===p.provider && (s.connectionId===account?.id || !!changedRef && s.connectionId===changedRef)){await this.retireAccountSession(s.id); this.store.set('api:'+s.id,portableApiHistory(this.store.get<OllamaMessage[]>('api:'+s.id, [])));}
        this.changed(); return status[p.provider];
      }
      case 'settings.update': return this.updateSettings(p);
      // Pure: renders with the runtime renderer, never writes, recalls or starts a provider.
      case 'personality.preview': return personalityPreview(p,{personality:this.settings.personality,assistantName:this.settings.assistantName,revision:this.store.get('settingsRevision','0')});
      // M15: the text of a reviewed export; the interface saves it through the system save dialog.
      case 'session.export': this.flush(); return exportConversation(this.store, p.id, this.settings.assistantName, p);
      case 'behavior.postures': return { postures: [...builtinPostures, ...this.presets.profiles().filter(profile => profile.posture)].map(({ id, label, instructions, ceiling, builtin }) => ({ id, label, instructions, ceiling, builtin: !!builtin })) };
      // Pure: how a style would render, with the runtime renderer; it binds and saves nothing.
      case 'behavior.preview': {
        if (Object.keys(p).some(key => !['profileId','postureId','instructions'].includes(key))) throw new Error('A style preview takes a style, a posture and instructions');
        if (p.postureId !== undefined) this.posture(p.postureId);
        const resolved = resolveBehavior({ personality: this.settings.personality, profiles: this.presets.profiles(), sessionProfileId: p.profileId, instructions: typeof p.instructions === 'string' ? p.instructions.slice(0, 4000) : undefined, postureId: p.postureId });
        const text = behaviorInstructions(resolved, this.settings.assistantName);
        return { text, characters: text.length, warnings: resolved.warnings, conflicts: resolved.conflicts, scope: 'pal-behavior-block', note: 'PAL’s behavior block. Provider and project instructions may add other context.' };
      }
      case 'behavior.resolve': { const s = this.store.session(p.id), resolved = this.resolvedBehavior(s.id); return { ...resolved, characters: behaviorInstructions(resolved, this.settings.assistantName).length }; }
      // A conversation's style, pinned posture and standing instructions. Each field left out stays as it is.
      case 'session.behavior': {
        const s = this.store.session(p.id), next = { ...(s.behavior || {}) };
        if (Object.keys(p).some(key => !['id','profileId','postureId','instructions'].includes(key))) throw new Error('A conversation style takes only a style, a posture and instructions');
        if ('profileId' in p) { if (p.profileId === null) delete next.profileId; else { if (!this.presets.profiles().some(profile => profile.id === p.profileId)) throw new Error('This style no longer exists'); next.profileId = p.profileId; } }
        if ('postureId' in p) { if (p.postureId === null) delete next.postureId; else next.postureId = this.posture(p.postureId).id; }
        if ('instructions' in p) {
          if (typeof p.instructions !== 'string' || p.instructions.length > 4000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(p.instructions)) throw new Error('Standing instructions are up to 4,000 characters without control characters');
          if (p.instructions.trim()) next.instructions = p.instructions.trim(); else delete next.instructions;
        }
        const saved = this.updateSession(s.id, { behavior: Object.keys(next).length ? next : undefined });
        return { session: saved, behavior: this.resolvedBehavior(s.id) };
      }
      case 'health.inspect': return healthReport(this);
      case 'diagnostics.preview': return this.diagnostics.preview();
      case 'diagnostics.export': return this.diagnostics.export(p.id,p.digest);
      case 'power.start': return this.power.start(p);
      case 'power.end': return this.power.end(p.id);
      case 'permissions.inspect': {
        const sessions=p.sessionId?[this.store.session(p.sessionId)]:this.store.snapshotSessions();
        return {paused:this.settings.paused,profile:this.settings.profile,categories:this.settings.categories,grants:this.settings.grants,
          persistent:{cli:this.settings.bypassCliPermissions,computer:this.settings.bypassComputerPermissions},
          providers:Object.entries(this.capabilities).map(([provider,value])=>({provider,...(value as object)})),power:this.power.snapshot(),
          effective:sessions.map(s=>{const lease=this.power.effective(s);let resolved:Settings|undefined;try{resolved=s.remote&&ownerControlled(s)?ordinarySettings(this.settings,s.remote,this.remoteProfile?.(s.remote.deviceId)):undefined;}catch{resolved=undefined;}const persistentCli=ownerControlled(s)&&(resolved??this.settings).bypassCliPermissions,persistentComputer=ownerControlled(s)&&(resolved??this.settings).bypassComputerPermissions;const powerUnavailableReason=this.power.startUnavailableReason(s);return{sessionId:s.id,title:s.title,cwd:s.cwd,provider:s.provider,status:s.status,mode:s.mode,remote:!!s.remote,remoteRole:s.remote?deviceRole(s.remote.role):null,temporary:!!s.temporary,canStartPower:!powerUnavailableReason,powerUnavailableReason,termination:s.error||'',...lease,persistentCli,persistentComputer,cli:persistentCli||lease.cli,computer:persistentComputer||lease.computer};}),
          warning:'Pause PAL actions blocks PAL tools. Stop provider ends the selected turn. CLI shell access is not sandboxed by PAL grants.'};
      }
      case 'permissions.revoke': return this.updateSettings({grants:this.settings.grants.filter(g=>g.category!==p.category||g.cwd!==p.cwd)});
      case 'jobs.cancel': return this.jobs.cancel(p.id);
      // §15.2: columns, inferred types, missing values and parse problems of a CSV before analysis.
      case 'tables.preview': {
        const { previewTable, tableLimits } = await import('./table-preview.ts');
        if (p.artifactId) { const { version, data } = await this.workbench.artifacts.bytes(p.sessionId, p.artifactId, p.versionId); if (data.length > tableLimits.bytes) throw new Error('Preview tables up to 64 MB'); return { name: version.name, ...previewTable(data.toString('utf8'), version.name) }; }
        return this.workbench.dispatch('files.table', { sessionId: p.sessionId, rootId: p.rootId, path: p.path });
      }
      case 'memory.check': return this.memory.check();
      // A05: whether two remembered things are the same, in the person's own words; undone through memory.graph.
      case 'memory.identityDecide': {
        if(!['same','not_same','possible'].includes(p.decision)||typeof p.statement!=='string'||!p.statement.trim()||p.statement.length>2000)throw new Error('Say whether they are the same, and why');
        return this.memory.userGraph(this.store.session(p.sessionId),'identity',{left_id:p.leftId,right_id:p.rightId,decision:p.decision,statement:p.statement.trim()});
      }
      case 'memory.graph': return this.memory.graph(p.sessionId ? this.store.session(p.sessionId) : undefined, p.method, p.params || {});
      case 'memory.models': return ollamaModels(this.settings.ollama.host, 'embedding');
      case 'memory.embeddingImpact': return this.memory.embeddingImpact(p.model);
      // M06: document collections.
      case 'collections.list': return this.collections.list(p);
      // A06: portable styles and recipes; importing is previewed first.
      case 'packages.export': return this.packages.export(p);
      case 'packages.preview': return this.packages.preview(p);
      case 'packages.import': return this.packages.import(p);
      case 'packages.discard': this.packages.discard(p.token); return true;
      case 'extensions.status': return this.extensions.snapshot();
      case 'code.status': return this.code.status(p);
      case 'code.configure': return this.code.configure(p);
      case 'code.refresh': { const cwd = this.store.session(p.sessionId).cwd; if (!this.code.enabled(cwd)) throw new Error('This project’s code is not indexed'); await this.code.refresh(cwd); return this.code.status(p); }
      case 'code.find': return this.code.find(p);
      case 'code.around': return this.code.around(p);
      case 'code.linkable': return this.code.linkable(p);
      case 'code.link': return this.code.link(p);
      case 'code.unlink': return this.code.unlink(p);
      case 'services.list': return this.services.list();
      case 'services.start': return this.services.start(p.id);
      case 'services.stop': return this.services.stop(p.id);
      case 'services.restart': return this.services.restart(p.id);
      case 'services.log': return this.services.log(p.id);
      case 'diagnostics.spans': return this.spans.summary();
      case 'diagnostics.uiLag': return this.spans.uiLag(p);
      case 'diagnostics.clearSpans': this.spans.clear(); this.turnTimers.clear(); this.stopRequests.clear(); return this.spans.summary();
      case 'extensions.restart': return this.extensions.restart(p.id);
      case 'extensions.secret': return this.extensions.setSecret(p);
      case 'connections.importMigrations': return this.store.get('providerImportMigrations',[]);
      case 'connections.importPreview': return importProviderData(this,'preview',p);
      case 'connections.importApply': {const result=importProviderData(this,'apply',p);this.changed();return result;}
      case 'connections.list': return this.chatConnections.snapshot();
      case 'connections.save': {
        await this.memory.ready;
        const previous=p.id?this.chatConnections.get(p.id):undefined;
        const result=this.chatConnections.save(p);
        if (previous?.kind==='compatible' && (previous.compatible?.baseUrl!==result.compatible?.baseUrl || credentialDestination(previous)!==credentialDestination(result)) && this.credentials.key('compatible',credentialDestination(previous),'connection:'+previous.id))
          this.credentials.update('compatible','',credentialDestination(result),'connection:'+result.id);
        for (const session of this.store.sessions().filter(s=>s.connectionId===result.id)) {
          await this.retireAccountSession(session.id);
          if (isApiProvider(session.provider)) this.store.set('api:'+session.id,portableApiHistory(this.store.get<OllamaMessage[]>('api:'+session.id,[])));
          this.updateSession(session.id,{connectionRevision:result.revision, ...(result.ollama && session.ollama ? {ollama:{...session.ollama,host:result.ollama.host}} : {})});
        }
        await this.memory.service.bindingChanged('connection:'+result.id);
        return result;
      }
      case 'connections.remove': await this.memory.ready;return this.chatConnections.remove(p.id);
      // What an account can do, what depends on it, and moving those to another one.
      case 'connections.check': return this.connectionTools.check(p);
      case 'connections.uses': return this.connectionTools.uses(p.id);
      case 'connections.reassign': return this.connectionTools.reassign(p);
      case 'connections.models': {
        const connection = this.chatConnections.get(p.id);
        return { models: await this.accountModels(connection,p.operation) };
      }
      // Resources and prompt templates are the user's own operations; models never invoke them.
      case 'extensions.resources': return this.extensions.resources(p.id, p.cursor);
      case 'extensions.resource': return this.extensions.readResource(p);
      case 'extensions.prompts': return this.extensions.prompts(p.id);
      case 'extensions.prompt': return this.extensions.prompt(p);
      // PAL Everywhere §14: desktop sign-in (loopback redirect), reviewable imports and the external-write ledger.
      case 'extensions.oauthStart': return this.oauth.start({ id: p.id, ...(p.clientId ? { clientId: p.clientId } : {}), ...(p.clientSecret ? { clientSecret: p.clientSecret } : {}) });
      case 'extensions.oauthSignOut': return this.oauth.signOut(p.id);
      case 'extensions.importPreview': return this.extensions.importPreview(p);
      case 'extensions.importApply': return this.extensions.importApply(p);
      case 'extensions.writes': return this.extensions.writeReviews();
      case 'extensions.resolveWrite': return this.extensions.resolveWrite(p);
      // PAL Everywhere §12.3: working setups.
      case 'setups.list': return this.setups.list();
      case 'setups.save': return this.setups.save(p);
      case 'setups.delete': return this.setups.remove(p);
      case 'setups.preview': return this.setups.preview(p);
      case 'setups.apply': return this.setups.apply(p);
      case 'setups.start': return this.setups.start(p);
      case 'setups.export': return this.setups.export(p);
      case 'setups.import': return this.setups.import(p);
      // PAL Everywhere §17.2: specialist configurations and how many run at once.
      case 'specialists.list': return this.specialists.list();
      case 'specialists.save': return this.specialists.save(p);
      case 'specialists.delete': return this.specialists.remove(p);
      case 'specialists.setConcurrency': return this.specialists.setConcurrency(p);
      // Minecraft Workspace Intelligence (PALForMC v0.1.0)
      case 'mc.detect': return this.minecraft.detect(p.path);
      case 'mc.link.add': return this.minecraft.addLink(p);
      case 'mc.link.defaults': return this.minecraft.linkDefaults(typeof p?.sessionId === 'string' ? p.sessionId : undefined);
      case 'mc.link.list': return this.minecraft.listLinks(p?.sourceCwd);
      case 'mc.link.setPolicy': return this.minecraft.setLinkPolicy(p.id, p.policy);
      case 'mc.link.remove': return this.minecraft.removeLink(p.id);
      case 'mc.link.select': return this.minecraft.selectLink(p.id);
      case 'mc.link.checkRuns': return this.minecraft.runs.set(p.id, p.on === true);
      case 'mc.status': return this.minecraft.status();
      case 'mc.invalidate': return this.minecraft.invalidate(p?.path);
      case 'mc.parity': return this.minecraft.checkParity(p);
      case 'mc.resolveResource': return this.minecraft.resolveResource(p);
      // Local owner inspection by operation name, its cancellation, and the exact reason behind a refusal a model got.
      case 'mc.run': return this.minecraft.inspect(p.name, p.args || {}, { cwd: typeof p.cwd === 'string' ? p.cwd : '', requestId: p.requestId, fresh: p.fresh === true });
      case 'mc.cancel': return this.minecraft.cancel(p.requestId);
      case 'mc.running': return this.minecraft.runningRequests();
      case 'mc.catalog': return this.minecraft.catalog();
      case 'mc.page': return this.minecraft.page(p.reportId, String(p.field || ''), Number.isInteger(p.offset) && p.offset >= 0 ? p.offset : 0, 256 * 1024, request => localTarget(this, request, typeof p.cwd === 'string' ? p.cwd : ''));
      case 'mc.report': return this.minecraft.whole(p.reportId, request => localTarget(this, request, typeof p.cwd === 'string' ? p.cwd : ''));
      case 'mc.source': return this.minecraft.source(p.reportId, p, request => localTarget(this, request, typeof p.cwd === 'string' ? p.cwd : ''));
      case 'mc.pin': return this.minecraft.pin(p.reportId, p.fingerprint, p.pinned !== false, request => localTarget(this, request, typeof p.cwd === 'string' ? p.cwd : ''));
      case 'mc.build.preview': { const plan = await this.minecraft.builds.preview(p.cwd, { tasks: p.tasks, module: p.module, network: p.network, include: p.include, properties: p.properties, timeoutMinutes: p.timeoutMinutes, memoryGb: p.memoryGb }); return { ...plan, review: Builds.review(plan) }; }
      case 'mc.build.start': return this.minecraft.builds.start(p.sessionId, p.digest);
      case 'mc.build.list': { const access = await localTarget(this, { path: p.cwd }), { builds } = this.minecraft; return { active: builds.running(access.scope.path), runs: builds.list(access.scope.path).map(receipt => { const { output: _output, ...view } = receiptView(receipt); return view; }), usage: await builds.usage() }; }
      case 'mc.build.get': { const receipt = this.minecraft.builds.get(p.id); return { ...receiptView(receipt), stale: await this.minecraft.builds.stale(receipt) }; }
      case 'mc.build.propose': return this.minecraft.builds.propose(p.sessionId, p.id, p.what);
      case 'mc.build.clear': await this.minecraft.builds.clear(typeof p?.cwd === 'string' ? (await localTarget(this, { path: p.cwd })).scope.path : undefined); return true;
      case 'mc.release.state': return this.minecraft.releases.state(p.cwd);
      case 'mc.release.setProject': return this.minecraft.releases.setProject(p.cwd, p.project);
      case 'mc.release.saveKey': return this.minecraft.releases.saveKey(p.purpose, p.key);
      case 'mc.release.notes': return this.minecraft.releases.notes(p.cwd, String(p.module || ''), String(p.version || ''));
      case 'mc.release.saveNotes': return this.minecraft.releases.saveNotes(p.cwd, p.module, p.version, p.text);
      case 'mc.release.disclosure': return this.minecraft.releases.disclosure(p.cwd);
      case 'mc.release.fetch': return this.minecraft.releases.fetch(p.cwd, p.providers, p.consent);
      case 'mc.release.repositories': return this.minecraft.releases.repositories(p.cwd, p.consent);
      case 'mc.release.preview': return this.minecraft.releases.preview(p.request, p.consent);
      case 'mc.release.publish': return this.minecraft.releases.publish(p.sessionId, p.digest);
      case 'mc.release.reconcile': return this.minecraft.releases.reconcile(p.cwd, p.operationId, p.consent);
      case 'mc.denial': return this.minecraft.denials.get(p.reference);
      case 'mc.evidence.attach': {
        const report = this.minecraft.reports.get(p.reportId);
        if (!report) throw new Error('That Minecraft report is no longer kept. Run the check again, then attach it.');
        return this.minecraft.evidence.attach(p.sessionId, report, p.findings);
      }
      case 'mc.evidence.preview': return this.minecraft.evidence.preview(p.sessionId, String(p.id || ''));
      case 'mc.profile.get': return this.minecraft.getProfile();
      case 'mc.profile.save': return this.minecraft.saveProfile(p.profile, { expectedRevision: p.expectedRevision, recover: p.recover });
      case 'mc.profile.patch': return this.minecraft.patchProfile({ set: p.set, clear: p.clear, expectedRevision: p.expectedRevision, recover: p.recover });
      case 'mc.tool': {
        const outcome = await this.minecraft.runTool(p.sessionId, p.name, p.args || {});
        return outcome.ok ? outcome.payload : outcome.denied;
      }
      case 'customTools.credential': return this.customTools.setCredential(p);
      case 'collections.create': return this.collections.create(p);
      case 'collections.update': return this.collections.update(p);
      case 'collections.search': return this.collections.search(p);
      case 'collections.addSource': return this.collections.addSource(p);
      case 'collections.removeSource': return this.collections.removeSource(p);
      case 'collections.bind': return this.collections.bind(p);
      case 'collections.addUrl': return this.collections.addUrl(p);
      case 'collections.addArtifact': return this.collections.addArtifact(p);
      case 'collections.setWatch': return this.collections.setWatch(p);
      case 'collections.index': return this.collections.index(p);
      case 'collections.cancel': return this.collections.cancel();
      case 'collections.delete': return this.collections.remove(p);
      // M09: local model management on the configured Ollama server.
      case 'models.choices': return this.modelChoices.choices(p);
      case 'models.local': return this.localModels.list();
      case 'models.pull': return this.localModels.pull(p.model, { idleMinutes: p.idleMinutes, totalHours: p.totalHours });
      case 'models.cancelPull': return this.localModels.cancel();
      case 'models.dismissPull': return this.localModels.dismiss();
      case 'models.delete': return this.localModels.remove(p.model, p.confirmed);
      case 'models.load': return this.localModels.keepAlive(p.model, true);
      case 'models.unload': return this.localModels.keepAlive(p.model, false);
      case 'memory.list': return this.memory.list(this.store.session(p.sessionId), p.kind, p.offset, p.filter);
      case 'memory.save':
        // Management clients must prove which revision they edited; only the model's
        // assistant-attributed memory_save tool may replace a note without one.
        if (p.id !== undefined && p.id !== '' && !Number.isSafeInteger(p.expected_revision)) throw Object.assign(new Error('Editing a saved memory requires its current revision'), { code: 'INVALID_ARGUMENT' });
        return this.memory.save(this.store.session(p.sessionId), p.text, p.id, p.expected_revision);
      case 'memory.forget': return this.memory.forget(this.store.session(p.sessionId), p.id);
      case 'memory.clear': return this.memory.clear(this.store.session(p.sessionId));
      case 'apps.list': return applications();
      case 'windows.list': return windows();
      case 'audio.status': return audioStatus();
      case 'media.status': return mediaStatus(p.player);
      case 'action.run': {if(p.name==='script.run'&&!isDeepStrictEqual(p.expectedScript,this.settings.scripts.find(s=>s.id===p.args?.id)))throw new Error('The executable action changed. Review it again.');return this.action(p.name,p.args || {});}
      case 'timer.cancel': this.store.removeTimer(p.id); this.changed(); return true;
      case 'ui.toggle': await this.updateSettings({ hidden: false }); this.emit('ui', { command:'toggle' }); return true;
      case 'ui.expand': this.emit('ui', { command:'expand' }); return true;
      case 'ui.newConversation': {
        if(typeof p.cwd!=='string'||!isAbsolute(p.cwd)||p.cwd.includes('\0'))throw new Error('Choose an absolute project folder');
        if(!(await stat(p.cwd)).isDirectory())throw new Error('Project must be a folder');
        this.emit('ui',{command:'newConversation',cwd:p.cwd});return true;
      }
      case 'ui.animate':
        if (typeof p.name !== 'string' || !/^[a-zA-Z][a-zA-Z0-9]{0,31}$/.test(p.name)) throw new Error('Invalid animation name');
        this.emit('ui', { command:'animate', name:p.name }); return true;
      case 'ui.panel': return this.panel(p.owner,p.visible);
      case 'ui.attention': {
        if (p.owner !== 'ui' && p.owner !== 'overlay') throw new Error('Invalid attention owner');
        if (typeof p.sessionId !== 'string') throw new Error('Invalid attention session');
        if (typeof p.listening !== 'boolean') throw new Error('Invalid attention state');
        if (p.sessionId) this.store.session(p.sessionId);
        const previous=this.attention[p.owner as 'ui'|'overlay'].sessionId;
        this.attention[p.owner as 'ui'|'overlay'] = { owner:p.owner, sessionId:p.sessionId, listening:p.listening };
        if(previous!==p.sessionId)this.changed();
        this.emit('ui', { command:'attention', ...this.attention[p.owner as 'ui'|'overlay'] }); return true;
      }
      case 'ui.quit': this.emit('ui',{command:'quit',stopTasks:!!p.stopTasks}); return true;
      case 'mcp.tools': {
        const id = this.tokens.get(p.token); if (!id) throw new Error('Session capability expired');
        if (p.sessionId && p.sessionId !== id) throw new Error('Session capability mismatch');
        const session = this.store.session(id);
        await this.minecraft.recognize(session.cwd);
        const mcDefs = minecraftEligibility(this, this.store.session(id)) ? [] : mcpMinecraftToolDefinitions.filter(definition => definition.readOnly || !this.workflows?.readOnly(id));
        return [...(this.withheld(id, 'desktop') ? [] : actionDefinitions.filter(d => categoryEnabled(this.settingsFor(id), d.category))), ...this.memoryToolsFor(id), ...this.temporal.definitions(id), ...mcDefs];
      }
      case 'mcp.call': {
        const id = this.tokens.get(p.token); if (!id) throw new Error('Session capability expired');
        if (p.sessionId && p.sessionId !== id) throw new Error('Session capability mismatch');
        if (p.name === 'approve') {
          const s = this.store.session(id); if (s.provider !== 'claude') throw new Error('Approval tool is only available to Claude');
          if (p.args?.tool_name === 'AskUserQuestion') {
            const input = p.args.input || {}, questions = claudeQuestions(input);
            const answer = await this.approval(id, {kind:'question',title:'Claude has a question',detail:'',questions,choices:['answer','deny']});
            if (answer.choice !== 'answer') return {behavior:'deny',message:'The user did not answer these questions. Do not invent answers.'};
            const answers = Object.fromEntries(questions.map(q => [q.question,answer.answers[q.id].answers.join(', ')]));
            return {behavior:'allow',updatedInput:{...input,answers}};
          }
          // PAL's own two clock reads need no question. Only these exact names, offered now and with valid arguments;
          // anything else, however similar, is asked about as usual, and the call itself is checked again.
          if (claudeTimeTools.has(p.args?.tool_name)) {
            const clock = timeToolNames.find(tool => String(p.args.tool_name).endsWith('__' + tool.replaceAll('.', '_')))!;
            let valid = this.temporal.offered(id, clock);
            if (valid) try { validTimeArguments(clock, p.args.input || {}); } catch { valid = false; }
            if (valid) return { behavior: 'allow', updatedInput: p.args.input || {} };
          }
          // Minecraft inspection enforces its own permissions inside mcp.call, and a Gradle run asks the user there itself.
          const minecraftName = /^mcp__pal__mc_(\w+)$/.exec(String(p.args?.tool_name || ''))?.[1];
          if (minecraftName && mcpMinecraftToolNames.has('mc.' + minecraftName) && !minecraftEligibility(this, s)) {
            return { behavior: 'allow', updatedInput: p.args.input || {} };
          }
          // Claude also asks before entering our MCP bridge. Use the same category
          // as the underlying action, so computer bypass does not need CLI bypass.
          const tool = actionDefinitions.find(d => ['mcp__pal__', 'mcp__cere__'].some(prefix => p.args.tool_name === prefix + d.name.replaceAll('.', '_')));
          const kind = tool ? (tool.category === 'scripts' ? 'cli' : 'desktop') : 'provider';
          const answer = await this.approval(id, { kind, title:`Allow Claude to use ${String(p.args.tool_name || 'a tool')}?`, detail:JSON.stringify(p.args.input || {},null,2), choices:['allow','deny'] });
          return answer.choice === 'allow' && (!answer.automatic || this.tokens.get(p.token) === id && this.automaticallyApprove(id,{kind,choices:['allow']})) ? { behavior:'allow', updatedInput:p.args.input || {} } : { behavior:'deny', message:'Declined in PAL or automatic permission was revoked' };
        }
        if (timeToolNames.includes(p.name)) return this.temporal.call(id, p.name, p.args);
        if (mcpMinecraftToolNames.has(p.name)) {
          const toolName = p.name.replace('.', '_');
          const controller = new AbortController(), active = this.actionControllers.get(id) || new Set<AbortController>();
          active.add(controller); this.actionControllers.set(id, active);
          try {
            if (toolName === gradleRunTool.name) {
              const run = await runGradleTool(this, id, p.args || {}, undefined, controller.signal);
              return run.ok ? run.payload : 'declined' in run ? { status: 'declined', reason: 'The user declined this Gradle run.' } : run.denied;
            }
            const outcome = await this.minecraft.runTool(id, toolName, p.args || {}, controller.signal);
            return outcome.ok ? outcome.payload : outcome.denied;
          } finally {
            active.delete(controller); if (!active.size && this.actionControllers.get(id) === active) this.actionControllers.delete(id);
          }
        }
        if (memoryDefinitions.some(d => d.name === p.name)) {
          const controller = new AbortController(), active = this.actionControllers.get(id) || new Set<AbortController>();
          active.add(controller); this.actionControllers.set(id, active);
          try { return await this.callTool(id, p.name.replaceAll('.', '_'), p.args, AbortSignal.any([controller.signal, this.memory.controller.signal])); }
          finally { active.delete(controller); if (!active.size && this.actionControllers.get(id) === active) this.actionControllers.delete(id); }
        }
        if (this.withheld(id, 'desktop')) throw new Error('This conversation’s style withholds desktop tools');
        return this.action(p.name,p.args,id);
      }
      default: throw new Error('Unknown PAL method: '+method);
    }
  }
  closing?: Promise<void>;
  /** Closes once; a second caller (a server error followed by shutdown, a test hook) awaits the same close. */
  close(): Promise<void> { return this.closing ??= this.closeOnce(); }
  private async closeOnce() {
    // A pending continuation is kept for the next start; none is taken from here on.
    this.recovery.stopBackup();this.quota.close();
    for (const controller of this.preparations.values()) controller.abort(new Error('Broker shutting down'));
    this.closed = true; this.acceptingMutations = false;
    this.ending.abort(new Error('PAL is closing')); for (const load of this.modelLoads.values()) load.abort(new Error('PAL is closing'));
    if (this.stateTimer) { clearTimeout(this.stateTimer); this.stateTimer=undefined; }
    for (const session of this.store.sessions()) this.sendQueue.cancel(session.id, 'PAL closed before sending');
    await this.telemetry.close();
    this.remoteView.end();
    await this.terminals.closeAll();
    this.collections.closeWatchers();
    this.providerBridge.close();this.jobs.cancelAll();await this.workbench.close();this.workflows.close();this.utilities.close();this.localModels.cancel();this.collections.cancel();this.packages.close();await this.extensions.close().catch(error=>this.emit('notice',{kind:'error',text:error.message}));this.oauth.close();await this.power.close();
    this.services.close(); const codeClosed = this.code.close();
    const mcClosed = this.minecraft.close();
    this.memory.invalidate(); this.webController.abort(new Error('PAL is closing'));
    clearInterval(this.ticker); this.flush();
    for(const timer of this.stopTimers)clearTimeout(timer);this.stopTimers.clear();
    // Shutdown cancels owned work (captures, scripts, tool calls) and never waits unboundedly.
    for (const id of [...this.actionControllers.keys()]) this.abortActions(id, new Error('PAL is closing'));
    for (const turn of this.nativeMemoryTurns.values()) turn.controller.abort(new Error('PAL is closing'));
    this.nativeMemoryTurns.clear();
    for (const id of new Set([...this.approvals.values()].map(a => a.value.sessionId))) this.cancelApprovals(id);
    const bounded = (work: unknown[]) => Promise.race([Promise.allSettled(work), new Promise(resolve => setTimeout(resolve, 5000).unref())]);
    await bounded([...this.adapters.values()].map(a => a.close()));
    await bounded([...this.stopping.values()]);
    await bounded([...this.memoryCaptures]);
    // Changes already running see their aborts and settle before the memory service and the store close beneath them; past the bound, closing continues.
    await bounded([this.mutationsSettled()]);
    for(const timer of this.stopTimers)clearTimeout(timer);this.stopTimers.clear();
    await this.memory.close();
    await codeClosed;
    await mcClosed;
    this.store.close();
  }
}
