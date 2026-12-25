/**
 * Versioned v1 schemas and contracts for PAL for Minecraft workspace intelligence,
 * scoped read-only LinkGrants, SHA-256 build parity, effective resource resolution,
 * and optional local modding profiles.
 */
import { z } from 'zod';
import type { DestinationPolicy } from '../tools/contracts.ts';
import type { DeclaredDependency, PackFormat } from './descriptors.ts';

export const targetKindSchema = z.enum([
  'mod_repo',
  'modpack_instance',
  'resource_pack',
  'data_pack',
  'pack_archive',
  'general_folder',
]);
export type TargetKind = z.infer<typeof targetKindSchema>;

export const loaderKindSchema = z.enum([
  'forge',
  'neoforge',
  'fabric',
  'quilt',
  'vanilla',
  'mixed',
  'unknown',
]);
export type LoaderKind = z.infer<typeof loaderKindSchema>;

export const subprojectSchema = z.strictObject({
  name: z.string(),
  path: z.string(),
  loader: loaderKindSchema,
  mcVersion: z.string().nullable(),
  loaderVersion: z.string().nullable(),
  modIds: z.array(z.string()),
});
export type ModSubproject = z.infer<typeof subprojectSchema>;

export const targetIdentitySchema = z.strictObject({
  schema: z.literal(1),
  rootPath: z.string(),
  kind: targetKindSchema,
  loader: loaderKindSchema,
  loaderVersion: z.string().nullable(),
  mcVersion: z.string().nullable(),
  modId: z.string().nullable(),
  modIds: z.array(z.string()),
  displayName: z.string().nullable(),
  version: z.string().nullable(),
  packFormat: z.number().int().nullable(),
  javaVersion: z.number().int().nullable(),
  subprojects: z.array(subprojectSchema),
  markers: z.array(z.string()),
  optionalDeps: z.array(z.string()).optional(),
  confidence: z.enum(['verified', 'partial', 'none']),
  notes: z.array(z.string()),
  /** Where the game's own files live, relative to rootPath: "" when they are the same folder, null when that is undecided. */
  gameRoot: z.string().nullable().optional(),
  gameRootChoices: z.array(z.string()).optional(),
  /** What this target can answer. A manifest-only export has no binaries to compare. */
  capabilities: z.array(z.enum(['parity_source', 'parity_target', 'resources', 'logs', 'content', 'release'])).optional(),
  reportId: z.string().optional(),
});
export type TargetIdentity = z.infer<typeof targetIdentitySchema>;

export const destinationPolicySchema = z.strictObject({
  remote: z.boolean(),
  cloud: z.boolean(),
});

export const linkGrantSchema = z.strictObject({
  id: z.string(),
  sourceCwd: z.string(),
  targetPath: z.string(),
  dev: z.string(),
  ino: z.string(),
  access: z.literal('read_only'),
  policy: destinationPolicySchema,
  targetKind: targetKindSchema,
  label: z.string(),
  created: z.number().int(),
  updated: z.number().int(),
  status: z.enum(['available', 'missing', 'replaced', 'relink']).optional(),
  revision: z.number().int().optional(),
  /** The target the user last chose for this project. */
  selected: z.boolean().optional(),
});
export type LinkGrant = z.infer<typeof linkGrantSchema>;

export type JarModMetadata = {
  path: string;
  fileName: string;
  size: number;
  mtimeMs: number;
  sha256: string;
  loader: LoaderKind;
  loaders: LoaderKind[];
  modIds: string[];
  primaryModId: string | null;
  version: string | null;
  displayName: string | null;
  authors?: string[];
  mcVersionRange: string | null;
  packFormat: number | null;
  packFormats: PackFormat | null;
  hasBuiltinPacks: string[];
  isAuxiliary: boolean;
  auxiliaryReason: string | null;
  /** Whether the archive could be listed, separately from whether its descriptor could be understood. */
  archiveState: 'ok' | 'unreadable';
  descriptorState: 'ok' | 'partial' | 'invalid' | 'missing';
  declared: { modId: string; version: string | null; loader: LoaderKind }[];
  dependencies: DeclaredDependency[];
  mixins: string[];
  embedded: { path: string; id: string; version: string | null }[];
  problems: string[];
  zipError?: string;
};

export const coverageSchema = z.strictObject({
  considered: z.number().int(), read: z.number().int(), skipped: z.number().int(), omitted: z.number().int(),
  reasons: z.record(z.string(), z.number().int()), examples: z.array(z.strictObject({ path: z.string(), reason: z.string() })), complete: z.boolean(),
});

export const parityVerdictSchema = z.enum([
  'exact_match',
  'exact_match_renamed',
  'older_build_installed',
  'same_name_sha_mismatch',
  'version_mismatch',
  'not_installed',
  'duplicate_mod_id',
  'unbuilt',
  'mismatch_and_unbuilt_source',
  'selection_required',
]);
export type ParityVerdict = z.infer<typeof parityVerdictSchema>;

export const parityArtifactSchema = z.strictObject({
  path: z.string(),
  fileName: z.string(),
  size: z.number().int(),
  mtimeMs: z.number(),
  sha256: z.string(),
  modIds: z.array(z.string()),
  version: z.string().nullable(),
  loader: loaderKindSchema,
  staleSidecar: z.boolean().optional(),
  sidecarExpectedSha256: z.string().nullable().optional(),
  auxiliaryReason: z.string().nullable().optional(),
  /** Gradle path of the module that produced it, for a built file. */
  module: z.string().optional(),
  archiveState: z.enum(['ok', 'unreadable']).optional(),
  descriptorState: z.enum(['ok', 'partial', 'invalid', 'missing']).optional(),
  /** `fresh` was hashed for this answer from one open file; `cached` comes from the index. */
  hashState: z.enum(['fresh', 'cached']).optional(),
  /** Why a file that looks related was left out of the comparison. */
  excluded: z.string().optional(),
});
export type ParityArtifact = z.infer<typeof parityArtifactSchema>;

export const logCorrelationSchema = z.strictObject({
  /** `matched` needs a line that shows the mod loaded in the newest launch. A mere mention is `mentioned`. */
  status: z.enum(['matched', 'version_conflict', 'absent', 'log_older_than_mods_dir', 'no_log', 'mentioned', 'failed', 'unreadable']),
  logPath: z.string().nullable(),
  logMtimeMs: z.number().nullable(),
  modsDirMtimeMs: z.number().nullable(),
  /** Where each observation stands in the log, written from parsed fields rather than copied lines. */
  evidence: z.array(z.string()),
  loadedVersion: z.string().nullable().optional(),
  launches: z.number().int().optional(),
  complete: z.boolean().optional(),
});
export type LogCorrelation = z.infer<typeof logCorrelationSchema>;
const checkSchema = z.strictObject({ result: z.enum(['yes', 'no', 'unknown']), reason: z.string() });

export const parityReportSchema = z.strictObject({
  schema: z.literal(1),
  checkedAt: z.number().int(),
  modRoot: z.string(),
  packRoot: z.string(),
  modId: z.string().nullable(),
  loader: loaderKindSchema.optional(),
  mcVersion: z.string().nullable().optional(),
  gitBranch: z.string().nullable(),
  gitDirty: z.boolean().nullable(),
  gitDirtyFiles: z.array(z.string()),
  verdict: parityVerdictSchema,
  summary: z.string(),
  confidence: z.enum(['verified', 'partial', 'unknown']).optional(),
  /** Four separate questions. A yes to one never implies another. */
  checks: z.strictObject({ installedMatchesBuild: checkSchema, buildMatchesSource: checkSchema, testedHashMatches: checkSchema, launchLoaded: checkSchema }).optional(),
  builtArtifacts: z.array(parityArtifactSchema),
  auxiliaryArtifacts: z.array(parityArtifactSchema),
  installedArtifacts: z.array(parityArtifactSchema),
  /** Built or installed files that could be meant but were not compared, each with its reason. */
  otherArtifacts: z.array(parityArtifactSchema).optional(),
  choices: z.array(z.strictObject({ modId: z.string(), loader: loaderKindSchema, module: z.string(), fileName: z.string() })).optional(),
  strayModJars: z.array(z.strictObject({
    fileName: z.string(),
    path: z.string(),
    reason: z.string(),
    sha256: z.string(),
  })),
  logCorrelation: logCorrelationSchema,
  optionalDependencies: z.array(z.strictObject({
    modId: z.string(),
    optionalStatus: z.enum(['present', 'absent']),
    owner: z.string().optional(),
    versionRange: z.string().optional(),
    installedVersion: z.string().optional(),
    range: z.enum(['satisfied', 'unsatisfied', 'unresolved']).optional(),
  })).optional(),
  staleAgainstTestedSha: z.boolean().optional(),
  coverage: coverageSchema.optional(),
  notes: z.array(z.string()),
  reportId: z.string().optional(),
});
export type ParityReport = z.infer<typeof parityReportSchema>;

export const resourceLayerEntrySchema = z.strictObject({
  sourceKind: z.enum(['mod_jar', 'builtin_pack', 'resource_pack', 'data_pack', 'workspace_source']),
  /** Whether this copy takes part. Only `active` layers can win or contribute. */
  state: z.enum(['active', 'disabled', 'indeterminate', 'incompatible', 'unreadable', 'legacy_path']).optional(),
  view: z.enum(['source', 'generated', 'installed', 'pack']).optional(),
  /** What the state and position rest on. */
  basis: z.string().optional(),
  problem: z.string().optional(),
  sourceName: z.string(),
  sourcePath: z.string(),
  entryPath: z.string(),
  orderIndex: z.number().int().nullable(),
  enabled: z.boolean().nullable(),
  sha256: z.string(),
  size: z.number().int(),
  packFormat: z.number().int().nullable(),
  replace: z.boolean().nullable().optional(),
  tagValues: z.array(z.string()).optional(),
  syntaxNote: z.enum(['strict_json', 'non_strict_json', 'non_json', 'invalid_json']).optional(),
});
export type ResourceLayerEntry = z.infer<typeof resourceLayerEntrySchema>;

export const programmaticHookSchema = z.strictObject({
  kind: z.enum(['AddPackFindersEvent', 'SimpleJsonResourceReloadListener', 'PackPosition', 'DynamicNormalizer']),
  file: z.string(),
  line: z.number().int(),
  snippet: z.string(),
  /** Whether it can change this answer. Others are listed for context only. */
  relevant: z.boolean().optional(),
});
export type ProgrammaticHook = z.infer<typeof programmaticHookSchema>;

export const resourceResolutionSchema = z.strictObject({
  schema: z.literal(1),
  checkedAt: z.number().int(),
  targetRoot: z.string(),
  resourceId: z.string(),
  namespace: z.string(),
  domain: z.enum(['assets', 'data']),
  normalizedPath: z.string(),
  isTag: z.boolean(),
  semantics: z.enum(['override', 'merge']),
  /** `datapack_enabled` is reserved: it needs a world's own list, and worlds are never opened. */
  orderSource: z.enum(['options_txt', 'datapack_enabled', 'pack_default', 'unknown']),
  view: z.enum(['installed', 'pack_contents', 'source_preview', 'export_overrides']).optional(),
  confidence: z.enum(['verified_static', 'partial_static', 'unknown']),
  winner: resourceLayerEntrySchema.nullable(),
  layers: z.array(resourceLayerEntrySchema),
  mergedTagValues: z.array(z.string()).nullable(),
  /** Every value that survives, with the copy it comes from. */
  contributors: z.array(z.strictObject({ value: z.string(), source: z.string(), required: z.boolean().optional() })).optional(),
  /** Keys that more than one active copy of a language file sets. */
  keyConflicts: z.array(z.strictObject({ key: z.string(), values: z.array(z.strictObject({ source: z.string(), value: z.string() })) })).optional(),
  /** Copies in the linked mod's source. They are a preview and never take part in the installed answer. */
  sourcePreview: z.array(resourceLayerEntrySchema).optional(),
  coverage: coverageSchema.optional(),
  programmaticHooks: z.array(programmaticHookSchema),
  packFormatWarnings: z.array(z.string()),
  runtimeCheckHint: z.string().nullable(),
  notes: z.array(z.string()),
  reportId: z.string().optional(),
});
export type ResourceResolution = z.infer<typeof resourceResolutionSchema>;

/** Where a statement rests: a location relative to one of the report's targets, never an absolute path. */
export const spanSchema = z.strictObject({
  target: z.string().optional(), path: z.string(), member: z.string().optional(), line: z.number().int().optional(), endLine: z.number().int().optional(),
  digest: z.string().optional(), excerpt: z.string().optional(),
});
export type Span = z.infer<typeof spanSchema>;
export const findingSchema = z.strictObject({
  rule: z.string(), severity: z.enum(['error', 'warning', 'info']), confidence: z.enum(['verified', 'likely', 'possible']),
  title: z.string(), detail: z.string().optional(), evidence: z.array(spanSchema), next: z.string().optional(),
  /** Stable while the statement and its evidence are unchanged, for comparing runs and pinning intentional differences. */
  fingerprint: z.string().optional(),
});
export type Finding = z.infer<typeof findingSchema>;
export const reportTableSchema = z.strictObject({ id: z.string(), title: z.string(), columns: z.array(z.string()), rows: z.array(z.array(z.string())), total: z.number().int() });
export type ReportTable = z.infer<typeof reportTableSchema>;
/** The shared shape of every deeper analysis, so one card on each client can show all of them. */
export const analysisReportSchema = z.strictObject({
  schema: z.literal(1), operation: z.string(), checkedAt: z.number().int(),
  targets: z.array(z.strictObject({ role: z.string(), label: z.string() })),
  verdict: z.string(), confidence: z.enum(['verified', 'partial', 'unknown']), summary: z.string(),
  findings: z.array(findingSchema), tables: z.array(reportTableSchema), limitations: z.array(z.string()), next: z.array(z.string()),
  /** Findings the user marked as intended. A mark holds only while the statement and its evidence stay the same. */
  intended: z.array(findingSchema).optional(),
  coverage: coverageSchema.optional(),
  /** Structured facts of one kind of analysis, for tools that build on it. */
  data: z.record(z.string(), z.unknown()).optional(),
  reportId: z.string().optional(),
});
export type AnalysisReport = z.infer<typeof analysisReportSchema>;

export const minecraftProfileSchema = z.strictObject({
  schema: z.literal(1),
  label: z.string().max(120).optional(),
  defaultMcVersion: z.string().max(32).optional(),
  defaultLoader: loaderKindSchema.optional(),
  defaultPackRoot: z.string().max(4096).optional(),
  notes: z.string().max(2000).optional(),
  conventions: z.array(z.string().max(400)).max(24).optional(),
  aliases: z.record(z.string().max(64), z.string().max(4096)).optional(),
  firstPartyAuthors: z.array(z.string().max(120)).max(32).optional(),
  thirdPartyReadOnlyGuard: z.boolean().optional(),
  copyConventions: z.record(z.string().max(64), z.record(z.string().max(64), z.unknown())).optional(),
  optionalToolAdapters: z.record(z.string().max(64), z.string().max(4096)).optional(),
});
export type MinecraftProfile = z.infer<typeof minecraftProfileSchema>;

export type MinecraftStatus = {
  enabled: boolean;
  workerRunning: boolean;
  indexPath: string;
  indexBytes: number;
  /** What recorded builds, their kept files and PAL's own Gradle folder take up. */
  builds: { bytes: number; receipts: number };
  linkCount: number;
  cachedJars: number;
  /** Recognition of projects on its own; explicit inspection works either way. */
  autoDetect: boolean;
  running: number;
  /** Derived data that could not be removed yet. Access already ended; PAL tries again. */
  cleanup: { pending: number; problem: string };
};

/** What a content review can look at. */
export const contentAreas = ['data', 'scripts', 'quests', 'rewards', 'progression', 'configs', 'keybinds', 'language'] as const;
export type ContentArea = typeof contentAreas[number];
