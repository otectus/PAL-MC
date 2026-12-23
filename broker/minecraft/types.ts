/**
 * Versioned v1 schemas and contracts for PAL for Minecraft workspace intelligence,
 * scoped read-only LinkGrants, SHA-256 build parity, effective resource resolution,
 * and optional local modding profiles.
 */
import { z } from 'zod';
import type { DestinationPolicy } from '../tools/contracts.ts';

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
  dev: z.number().int(),
  ino: z.number().int(),
  access: z.literal('read_only'),
  policy: destinationPolicySchema,
  targetKind: targetKindSchema,
  label: z.string(),
  created: z.number().int(),
  updated: z.number().int(),
  status: z.enum(['available', 'missing', 'replaced']).optional(),
});
export type LinkGrant = z.infer<typeof linkGrantSchema>;

export type JarModMetadata = {
  path: string;
  fileName: string;
  size: number;
  mtimeMs: number;
  sha256: string;
  loader: LoaderKind;
  modIds: string[];
  primaryModId: string | null;
  version: string | null;
  displayName: string | null;
  mcVersionRange: string | null;
  packFormat: number | null;
  hasBuiltinPacks: string[];
  isAuxiliary: boolean;
  auxiliaryReason: string | null;
  zipError?: string;
};

export const parityVerdictSchema = z.enum([
  'exact_match',
  'exact_match_renamed',
  'same_name_sha_mismatch',
  'version_mismatch',
  'not_installed',
  'duplicate_mod_id',
  'unbuilt',
  'mismatch_and_unbuilt_source',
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
});
export type ParityArtifact = z.infer<typeof parityArtifactSchema>;

export const logCorrelationSchema = z.strictObject({
  status: z.enum(['matched', 'version_conflict', 'absent', 'log_older_than_mods_dir', 'no_log']),
  logPath: z.string().nullable(),
  logMtimeMs: z.number().nullable(),
  modsDirMtimeMs: z.number().nullable(),
  evidence: z.array(z.string()),
});
export type LogCorrelation = z.infer<typeof logCorrelationSchema>;

export const parityReportSchema = z.strictObject({
  schema: z.literal(1),
  checkedAt: z.number().int(),
  modRoot: z.string(),
  packRoot: z.string(),
  modId: z.string().nullable(),
  gitBranch: z.string().nullable(),
  gitDirty: z.boolean().nullable(),
  gitDirtyFiles: z.array(z.string()),
  verdict: parityVerdictSchema,
  summary: z.string(),
  builtArtifacts: z.array(parityArtifactSchema),
  auxiliaryArtifacts: z.array(parityArtifactSchema),
  installedArtifacts: z.array(parityArtifactSchema),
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
  })).optional(),
  staleAgainstTestedSha: z.boolean().optional(),
  notes: z.array(z.string()),
});
export type ParityReport = z.infer<typeof parityReportSchema>;

export const resourceLayerEntrySchema = z.strictObject({
  sourceKind: z.enum(['mod_jar', 'builtin_pack', 'resource_pack', 'data_pack', 'workspace_source']),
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
  syntaxNote: z.enum(['strict_json', 'non_strict_json', 'non_json']).optional(),
});
export type ResourceLayerEntry = z.infer<typeof resourceLayerEntrySchema>;

export const programmaticHookSchema = z.strictObject({
  kind: z.enum(['AddPackFindersEvent', 'SimpleJsonResourceReloadListener', 'PackPosition', 'DynamicNormalizer']),
  file: z.string(),
  line: z.number().int(),
  snippet: z.string(),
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
  orderSource: z.enum(['options_txt', 'datapack_enabled', 'pack_default', 'unknown']),
  confidence: z.enum(['verified_static', 'partial_static', 'unknown']),
  winner: resourceLayerEntrySchema.nullable(),
  layers: z.array(resourceLayerEntrySchema),
  mergedTagValues: z.array(z.string()).nullable(),
  programmaticHooks: z.array(programmaticHookSchema),
  packFormatWarnings: z.array(z.string()),
  runtimeCheckHint: z.string().nullable(),
  notes: z.array(z.string()),
});
export type ResourceResolution = z.infer<typeof resourceResolutionSchema>;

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
  linkCount: number;
  cachedJars: number;
  policySummary?: DestinationPolicy;
};
