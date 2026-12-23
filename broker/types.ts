import { defaultExtractionModel } from './graph-memory/models.ts';
import { defaultPersonality, defaultAssistantName, defaultAvatar, type AvatarId } from './personality.ts';
import type { RemoteExecution } from './execution.ts';
import { defaultTimeSettings } from './time.ts';

export type Provider = typeof import('./provider-catalog.ts').providerIds[number];
export type EffortOption = { id: string; displayName: string; description?: string };
export type ModelOption = {
  id: string; displayName: string; description: string; efforts: EffortOption[];
  defaultEffort: string; isDefault: boolean; resolvedModel?: string;
  capabilities?: string[]; cloud?: boolean; contextLength?: number;
  /** The provider's advertised output-token ceiling, when its catalog states one. */
  maxOutputTokens?: number;
  inputModalities?:string[];outputModalities?:string[];supportedParameters?:string[];
  pricing?:Record<string,string>;routeProvider?:string;
  /** What the catalog states, in plain words: context, price, what it reads and makes. */
  detail?:string;free?:boolean;
  /** The day the provider says it stops serving the model. */
  expires?:string;
};
export type Status = 'idle' | 'starting' | 'working' | 'waiting' | 'stopping' | 'error' | 'interrupted' | 'disconnected';
export type SessionActivity = 'recalling' | 'thinking' | 'speaking' | 'working' | 'delegating' | 'waitingForAgents' | 'compacting' | 'planning';
export type AgentActivity = {
  id: string; name: string; task?: string;
  status: 'starting' | 'running' | 'waiting' | 'completed' | 'failed' | 'interrupted' | 'closed';
  detail?: string; parentId?: string; delegatedTurnId?: string; updated: number;
};
export type Session = {
  id: string; provider: Provider; nativeId: string | null; title: string; cwd: string;
  mode: 'managed' | 'linked' | 'historical'; status: Status; created: number; updated: number;
  draft: string; scroll: number; model: string; effort?: string; error?: string; activity?: SessionActivity;
  ollama?: { host: string; tools: boolean }; parentId?: string;
  /** The named connection this conversation was created on (connections.ts) and its revision then. */
  connectionId?: string; connectionRevision?: number;
  api?: { tools: boolean; options?: Record<string, unknown> };
  revision?: string; draftRevision?: string; configRevision?: string; turnId?: string;
  /**
   * The authorization snapshot of the phone controlling this conversation now (authority.ts). `effectivePolicy`
   * is the provider launch policy that snapshot established: `restricted` (a limited phone's verified
   * restricted mode), `desktop` (an owner phone: the desktop's normal launch policy) or `unknown`.
   */
  remote?: RemoteExecution; effectivePolicy?: 'restricted' | 'desktop' | 'unknown';
  /** The owner phone that last controlled this conversation, kept for attribution after control returned to the desktop. */
  remoteOrigin?: { deviceId: string; role: import('./authority.ts').DeviceRole; at: number };
  agents?: AgentActivity[];
  folderId?: string; pinned?: boolean; archived?: boolean; readAt?: number; unread?:boolean;
  draftAttachments?: Attachment[];
  queuedCount?: number;
  temporary?: boolean;
  view?: DraftView;
  /** M01: this conversation's own style, pinned posture and standing instructions. Style only, never authority. */
  behavior?: { profileId?: string; postureId?: string; instructions?: string };
  /**
   * Workbench families this managed conversation selected: Files, Images, Analysis. Absent is off, so
   * conversations from before the Workbench gain nothing on upgrade. Independent of `tools`, which keeps
   * meaning desktop tools and delegation.
   */
  capabilities?: import('./tools/contracts.ts').SessionCapabilities;
  /** Per-conversation model options, sent only where the provider supports them. */
  modelOptions?: ModelOptions;
  /** This conversation's own time zone; absent follows Settings › Application › Time awareness. */
  timeZone?: string;
  /** A05: the project task the person said this conversation works on; it ends with the task. */
  task?: { id: string; cwd: string; revision: string; text: string };
  /**
   * The one pending automatic continuation of a turn its provider stopped at a usage limit (broker/quota.ts).
   * Stored with the conversation so the pause is one write; clients receive only its public view.
   */
  quotaWait?: import('./quota.ts').QuotaWait;
};
/** Overrides of a provider's defaults; an absent field keeps the provider's default. */
export type ModelOptions = { temperature?: number; maxOutputTokens?: number; contextTokens?: number; keepAlive?: string };
/** Desktop composer and reading position, carried between the compact panel and the workspace. */
export type DraftView = {
  cursor: number; selectionStart: number; selectionEnd: number;
  webSearch: boolean; activityExpanded: boolean;
  // The message at the top of the conversation; the offset is how far into it, in ten-thousandths of its height.
  anchorId: string; anchorOffset: number; atEnd: boolean;
  focus: '' | 'composer';
};
export type Attachment = { id: string; path: string; name: string; mime: string; kind: 'image' | 'text'; size: number; sha256: string };
export type SessionFolder = { id: string; name: string; revision: string; created: number; updated: number };
export type ProjectDefaults = { provider: Provider; model: string; effort: string; tools: boolean; trusted: boolean; temporary: boolean };
/** What "Save as my defaults" keeps for new general conversations. Trust is confirmed for each conversation's folder instead. */
export type ConversationDefaults = Omit<ProjectDefaults, 'trusted'>;
export type Project = { cwd: string; name: string; revision: string; updated: number; favorite: boolean; defaults: ProjectDefaults; behaviorProfileId?: string;
  /** A06: whether PAL-managed API/Ollama turns read the project's convention files. */
  conventions?: boolean };
export type Source = { title: string; url: string; provider?:string;responseId?:string;resultId?:string;sourceType?:'web'|'x'|'file'|'document'|'unknown';startOffset?:number;endOffset?:number;offsetUnit?:'unicode-code-point'|'utf16-code-unit'|'utf8-byte'|'unknown' };
/** Small display fields retained when a provider replaces a tool's input with its result. */
export type ToolActivity = {
  name?: string; target?: string; description?: string; summary?: string; action?: 'read' | 'search' | 'listFiles';
  status?: AgentActivity['status'] | 'started' | 'declined' | 'pending' | 'unknown' | 'notice';
  exitCode?: number; durationMs?: number; agentId?: string; agentName?: string;
};
/**
 * `kind` refines `role`: tool rows are 'tool' or 'agent', assistant rows may be 'question', and user rows may be
 * 'answer', 'queued' or 'queue-cancelled'. A 'delegation' row is user-role text that PAL writes itself when
 * delegated work reports back to the conversation that started it; it is never the user's words. A
 * 'continuation' row is PAL's own note of the message it sent to continue a task after a provider usage limit.
 */
export type Message = { id: string; sessionId: string; role: string; text: string; time: number; kind?: string; sources?: Source[]; revision?: string; turnId?: string;
  toolActivity?: ToolActivity;
  /** When PAL received this message and the zone it was read in; `time` keeps ordering the transcript. */
  timing?: import('./temporal-context.ts').AcceptedMessageTime;
  /** M02: formatting checks this reply did not meet. A note only: the text is never changed. */
  styleNotes?: { constraint: string; label: string; count: number }[];
  /** Broker-issued artifact versions this row produced or refers to; cards resolve them through the broker. */
  artifacts?: import('./tools/contracts.ts').ArtifactRef[];
  /** Transcripts the turn referred to: times the reply cites, such as [12:34], open them there. */
  recordings?: { artifactId: string; versionId: string; name: string }[];
  /** A durable Workbench operation (image job, change set, run) this row reports on. */
  operationId?: string;
  /** A change set this row asks the user to review. */
  changeSetId?: string;
  /** Destination policy propagated from restricted workspace/memory/collection/minecraft inputs (F-01). */
  restricted?: import('./tools/contracts.ts').DestinationPolicy };
export type RunCompletion = {
  id: string; sessionId: string; turnId?: string; title: string; provider: Provider; cwd: string; time: number;
  kind?: 'complete' | 'failed';
  message: Message & { truncated?: boolean };
  companion?: boolean;
  verification?: 'not-run' | 'passed' | 'failed' | 'inconclusive';
  evidence?: { label: string; path?: string; command?: string; exitCode?: number; observedAt: number }[];
};
export type SearchProvider = 'auto' | 'duckduckgo' | 'brave' | 'mojeek' | 'searxng' | 'perplexity' | 'google_custom';
export type Settings = {
  telemetry: import('./telemetry/protocol.ts').TelemetryConfig;
  personality: string;
  assistantName: string;
  avatar: AvatarId;
  minecraft: { enabled: boolean; autoDetect: boolean };
  ollama: { host: string; model: string };
  /** The new-conversation dialog's starting choices for general conversations; null keeps its stock choices. Projects keep their own defaults. */
  conversationDefaults: ConversationDefaults | null;
  webSearch: { enabled: boolean; provider: SearchProvider; googleEngineId?:string; searxngUrl: string };
  memory: { enabled: boolean; model: string; extractionModel?: string; extractionProvider?: 'ollama' | 'google' | 'anthropic'; /** The named account extraction uses; unset uses the provider's default key. */ extractionConnectionId?: string; embeddingProvider?: import('./graph-memory/hosted-embeddings.ts').EmbeddingProvider; embeddingPooling?:'mean'|'cls'; voyageRerankModel?:string; embeddingConnectionId?:string; embeddingDimensions?:number; allowCloudEmbedding?: boolean; allowCloudMemory?: boolean; allowCloudExtraction?: boolean };
  desktopProfile: 'normal'|'focus'|'gaming'|'presentation'; interfaceScale:number; homePositions:Record<string,{x:number;y:number}>;
  topmost: boolean; scale: number; roaming: boolean; quiet: boolean; reducedMotion: boolean;
  motionIntensity: number; expressiveCues: boolean; idleEnergy: 'calm' | 'lively';
  /** Show memory citation markers ([evidence:ID]) in replies; stored replies keep them either way. */
  showMemoryCitations: boolean;
  /** Which key sends from the composer; Shift+Enter always adds a line. */
  sendKey: 'enter' | 'ctrlEnter' | 'button';
  /** M13: one OpenAI-compatible chat endpoint. Its capabilities are the user's declaration, not verified. */
  compatible: CompatibleEndpoint;
  /** A02: outbound MCP tool servers. Secret values live in the owner-only secrets file, never here. */
  extensions: import('./extensions.ts').ExtensionServer[];
  /** M23: declarative HTTP and command tools. Credentials live in the owner-only secrets file. */
  customTools: import('./custom-tools.ts').CustomTool[];
  /** Workbench: image connections, the vision helper, OCR, Code Lab and the low-memory profile. No secrets. */
  workbench: import('./workbench.ts').WorkbenchSettings;
  /** A07: local services PAL may start, and which of them start with it. Both are empty until chosen. */
  localServices: import('./service-manager.ts').LocalServiceSettings;
  /** M16: measure responsiveness (durations only) while on. */
  responsiveness: boolean;
  /** When a delegated Codex or Claude turn ends, its parent conversation takes an automatic turn to report it. */
  delegationUpdates: boolean;
  /** When a provider stops a turn at a usage limit, PAL continues the same task after the reported reset (broker/quota.ts). */
  autoResume: boolean;
  /** Time awareness: what models are told about the current date and time, and how PAL shows it. */
  time: import('./time.ts').TimeSettings;
  hidden: boolean; profile: 'manual' | 'scoped' | 'broad'; paused: boolean;
  bypassCliPermissions: boolean; bypassComputerPermissions: boolean;
  categories: string[]; grants: { category: string; cwd: string; expires: number }[];
  position: { output: string; x: number; y: number }; roamArea: { left: number; right: number; top: number; bottom: number };
  onboarding: boolean; scripts: { id: string; name: string; executable: string; args: string[]; cwd: string; timeout: number }[];
};
export type Question = {
  id: string; question: string; header?: string;
  options?: { label: string; description?: string }[];
  multiSelect?: boolean; isSecret?: boolean; allowOther?: boolean; required?: boolean;
};
export type Approval = {
  id: string; sessionId: string; kind: string; title: string; detail: string;
  choices: string[]; questions?: Question[];
  time: number;
  nativeRequestId?: string | number;
  nativeThreadId?: string;
  image?: string;
  url?: string;
  fields?: Record<string, any>;
  remoteAllow?: boolean;
};
/** `quota` is a terminal outcome: the turn stopped at a replenishing usage limit; `data` is a QuotaOutcome (broker/quota.ts). */
export type ProviderEvent = { type: string; id?: string; text?: string; data?: any; toolActivity?: ToolActivity };
export type SendOptions = {
  originalFiles?:string[];
  /** Sources the user referenced with @, resolved and re-authorized by the Workbench; kept apart from the user's words. */
  references?: { text: string; images: string[]; restricted?: import('./tools/contracts.ts').DestinationPolicy };
  webSearch?: boolean;
  /** M12: site and date constraints for this message's web search. */
  webConstraints?: import('./web-plan.ts').SearchConstraints;
  /** Reauthorize immediately before the provider request can leave the broker. */
  beforeAccept?: () => void;
  /** The serialized request as it should leave now: a later attempt, or one that waited, carries a newer clock sample. */
  refresh?: (payload: string) => string;
  /** The request left the broker, so a missing acknowledgement has an unknown outcome. */
  onDispatched?: () => void;
  /** The provider positively acknowledged the turn. */
  onAccepted?: () => void;
  /** The provider positively rejected the dispatched turn without starting it. */
  onRejected?: () => void;
  /** The provider accepted the turn. Unlike onAccepted, send() does not wait for it. */
  acknowledged?: () => void;
  /** The transcript message of the user's turn, kept with PAL-managed history as its source. */
  messageId?: string;
};
export interface Adapter {
  /** Refuses input this provider cannot accept, before the turn is recorded or dispatched. */
  preflight?(images: string[], signal: AbortSignal): Promise<void>;
  send(text: string, images?: string[], options?: SendOptions): Promise<void>;
  interrupt(): Promise<void>;
  close(): Promise<void>;
}
export const defaultSettings: Settings = {
  telemetry: { enabled:false, roots:[], ignores:[], commands:false, output:false },
  personality: defaultPersonality,
  assistantName: defaultAssistantName, avatar: defaultAvatar,
  minecraft: { enabled: true, autoDetect: true },
  ollama: { host: 'http://127.0.0.1:11434', model: '' },
  conversationDefaults: null,
  webSearch: { enabled: false, provider: 'auto', searxngUrl: '' },
  memory: { enabled: false, model: 'nomic-embed-text', extractionModel: defaultExtractionModel },
  desktopProfile: 'normal', interfaceScale:1, homePositions:{},
  topmost: true, scale: 1, roaming: false, quiet: false, reducedMotion: false, motionIntensity: .7, expressiveCues: true, idleEnergy: 'lively', hidden: false,
  showMemoryCitations: false, sendKey: 'enter',
  compatible: { baseUrl: '', label: '', requiresKey: true, tools: false, images: false, streaming: true, usage: false, contextLength: 0, maxOutputTokens: 0 },
  extensions: [], customTools: [], workbench: { imageConnections: [], vision: { provider: '', model: '' }, helper: { provider: '', model: '' }, ocr: { languages: 'eng' }, codeLab: { enabled: false }, lowMemory: false }, localServices: { managed: [], autostart: [] }, responsiveness: false, delegationUpdates: true, autoResume: true, time: { ...defaultTimeSettings },
  profile: 'scoped', paused: false, bypassCliPermissions: false, bypassComputerPermissions: false, categories: [], grants: [],
  position: { output: '', x: 0.86, y: 0.78 }, roamArea: { left: 0.05, right: 0.95, top: 0.5, bottom: 0.95 },
  onboarding: true, scripts: [],
};

export type CompatibleEndpoint = { baseUrl: string; label: string; requiresKey: boolean; tools: boolean; images: boolean; streaming: boolean; usage: boolean; contextLength: number; maxOutputTokens: number;
  /** One reviewed API-key header name for a named account. Omitted means Authorization: Bearer. */
  authHeader?: string;
  /** Where the endpoint processes requests, as the user declared it; 'unknown' is never treated as local. */
  processing?: import('./tools/contracts.ts').ProcessingRoute };
export type ToolDefinition = { name: string; title: string; category: string; description: string; schema: Record<string, any>; required?: string[]; readOnly?: boolean };
