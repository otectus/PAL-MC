/**
 * The closed table of Minecraft operations and the one way to run them for a conversation.
 *
 * Desktop, phone, Workbench and PAL's tool server all dispatch through this table: an unknown name is refused before
 * anything is read, arguments are checked by the schema that also describes them to providers, and the targets each
 * operation needs are named here and authorized by access.ts. A conversation receives the same bounded projection
 * whichever way it asked. Reading a target again just before delivery means a narrowed permission always wins.
 */
import { z } from 'zod';
import type { Core } from '../core.ts';
import type { Workbench } from '../workbench.ts';
import { completed, declined, failed, type DestinationPolicy, type ToolResultV1 } from '../tools/contracts.ts';
import { providerSchema } from '../tools/registry.ts';
import { accessRoute, authorize, eligibility, McDenied, recheck, type McDeniedPayload, type TargetAccess, type TargetRequest } from './access.ts';
import { MC_TOOL_DEFAULT_MAX_BYTES, MC_TOOL_VERBOSE_MAX_BYTES, pageReport, projectReport } from './evidence.ts';
import { receiptView } from './builds.ts';
import { askFailure, askInstalled, askPort, askQuest, askRelease, questions, questName, type StepRunner } from './guided.ts';
import { insidePin, pinnedArguments, pinProblem } from './recipes.ts';
import { redactText } from './redact.ts';
import type { MinecraftWorkspaceService } from './service.ts';
import { contentAreas, type AnalysisReport, type ParityReport, type ResourceResolution, type TargetIdentity } from './types.ts';
export { fenceMinecraftEvidence, MC_TOOL_DEFAULT_MAX_BYTES, MC_TOOL_VERBOSE_MAX_BYTES } from './evidence.ts';
export type { McDeniedPayload } from './access.ts';

const path = (text: string) => z.string().min(1).max(4096).optional().describe(text);
const linkId = z.string().min(1).max(128).optional().describe('Link ID of a target of this project, instead of a path.');
const verbose = z.boolean().optional().describe('Allow up to 32 KiB output instead of the default 8 KiB summary.');
const gameRoot = z.string().max(400).optional().describe('Game folder inside a launcher instance, relative to it, when the report offers more than one.');
export const mcInspectInputSchema = z.strictObject({
  path: path('Absolute path of an authorized project folder, workspace root, or linked Minecraft pack/archive. Defaults to the session project folder.'),
  linkId, verbose,
});
export const mcParityInputSchema = z.strictObject({
  modRoot: path('Absolute path of an authorized mod repository. Defaults to the session project folder.'),
  packRoot: path('Absolute path of an authorized Minecraft instance. Defaults to the instance the user chose for this project.'),
  linkId,
  modId: z.string().min(1).max(128).optional().describe('Which mod to compare, when the project builds more than one.'),
  loader: z.enum(['forge', 'neoforge', 'fabric', 'quilt']).optional().describe('Which loader’s build to compare, when the project builds for more than one.'),
  module: z.string().min(1).max(300).optional().describe('Gradle path of the module to compare, such as :neoforge.'),
  gameRoot,
  testedSha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional().describe('Optional previously verified SHA-256 to check staleness against.'),
  verbose,
});
export const mcResolveResourceInputSchema = z.strictObject({
  resourceId: z.string().min(1).max(512).describe('Minecraft resource or data identifier (e.g. data/ns/loot_tables/chests/a.json, assets/ns/lang/en_us.json, ns:recipes/item.json, or #minecraft:blocks/mineable/axe).'),
  targetRoot: path('Absolute path of an authorized modpack, resource pack, or mod repo. Defaults to the linked target the user chose, or the session folder.'),
  linkId,
  domain: z.enum(['assets', 'data']).optional().describe('Optional explicit assets or data domain.'),
  gameRoot,
  modRoot: path('Optional authorized mod repository, shown as a source preview beside the installed answer.'),
  verbose,
});
const modRoot = path('Absolute path of an authorized mod repository. Defaults to the session project folder.');
const packRoot = path('Absolute path of an authorized instance. Defaults to the instance the user chose for this project, when there is one.');
const moduleId = z.string().min(1).max(300).optional().describe('Gradle path of one module, such as :neoforge. Every module when left out.');
const loaderId = z.enum(['forge', 'neoforge', 'fabric', 'quilt']).optional();
export const mcModuleMapInputSchema = z.strictObject({ modRoot, packRoot, linkId, module: moduleId, gameRoot, verbose });
export const mcLinkageInputSchema = z.strictObject({ modRoot, packRoot, linkId, module: moduleId, loader: loaderId.describe('Which loader’s build to follow, when the project builds for more than one.'), optionalMod: z.string().min(1).max(128).optional().describe('Follow only references into this mod ID.'), gameRoot, verbose });
const editionId = (which: string) => z.string().min(1).max(300).optional().describe(`Gradle path of the module that is the ${which} edition, such as :forge. Chosen by loader and game version when left out.`);
export const mcPortReviewInputSchema = z.strictObject({
  modRoot,
  otherRoot: path('Absolute path of an authorized mod repository that holds the other edition, when it is not a module of the same project.'),
  otherLinkId: z.string().min(1).max(128).optional().describe('Link ID of the project that holds the other edition, instead of a path.'),
  from: editionId('older'), to: editionId('newer'),
  map: z.array(z.string().min(3).max(300)).max(60).optional().describe('Pairs that match under different names, as area:old=new. Areas: item, block and other registries, event, field, payload. Example: field:Mana=mana.'),
  verbose,
});
export const mcGradlePlanInputSchema = z.strictObject({ modRoot, module: moduleId, verbose });
export const mcGradleRunInputSchema = z.strictObject({
  modRoot, module: moduleId,
  tasks: z.array(z.string().min(1).max(200)).min(1).max(12).describe('Task paths from mc_gradle_plan, such as :neoforge:build. No options.'),
  purpose: z.string().min(1).max(300).describe('Why this run is needed; the user reads it in the review.'),
  network: z.boolean().optional().describe('Allow network access. Leave out unless an offline run showed a missing dependency.'),
  include: z.array(z.string().min(1).max(400)).max(20).optional().describe('Folders to bring into the copy that are left out by default, such as .git for a version taken from tags.'),
  properties: z.record(z.string().max(80), z.string().max(200)).optional().describe('Project properties passed as -Pname=value.'),
  timeoutMinutes: z.number().int().min(1).max(60).optional(), memoryGb: z.number().int().min(2).max(64).optional(), verbose,
});
const contentRoot = path('Absolute path of an authorized instance, unpacked data pack or mod repository. Defaults to the instance the user chose for this project, then the session folder.');
const contentMod = path('Absolute path of an authorized mod repository to check together with the instance, in place of its installed copy.');
const contentView = z.enum(['installed', 'source', 'generated', 'packaged']).optional().describe('Which copy of the mod to read: the installed JAR, its source, only its generated files, or the JAR it built. Source when a mod is given.');
const draftFiles = z.array(z.strictObject({ path: z.string().min(1).max(400).describe('Path inside the target, such as kubejs/server_scripts/a.js.'), content: z.string().max(256 * 1024).nullable().describe('The whole proposed file, or null for a file that would be deleted.') })).max(40).optional().describe('Proposed files to check in memory in place of the ones on disk. Nothing is written.');
const external = z.array(z.string().min(1).max(256)).max(200).optional().describe('Items or #tags that players get in a way no file shows, such as a shop or a drop made in code.');
const singleModule = z.string().min(1).max(300).optional().describe('Gradle path of the edition to check, such as :neoforge. Chosen to fit the instance when left out.');
export const mcContentReviewInputSchema = z.strictObject({
  targetRoot: contentRoot, linkId, modRoot: contentMod, module: singleModule, view: contentView,
  areas: z.array(z.enum(contentAreas)).max(contentAreas.length).optional().describe(`What to check: ${contentAreas.join(', ')}. Everything when left out.`),
  namespace: z.string().regex(/^[a-z0-9_.-]{1,128}$/).optional().describe('Judge the files of this mod ID, also inside its JAR. Otherwise only files written for the pack or project are judged.'),
  external, tiers: z.array(z.string().min(1).max(256)).max(60).optional().describe('Items of the progression from early to late, to show rewards that come before their tier.'),
  locale: z.string().regex(/^[A-Za-z]{2,8}(?:_[A-Za-z0-9]{2,8})?$/).optional().describe('One language to compare with English, such as de_de.'),
  snapshotLinkId: z.string().min(1).max(128).optional().describe('Link ID of an earlier copy of the instance, to show which settings changed.'),
  gameRoot, draft: draftFiles, verbose,
});
export const mcTraceContentInputSchema = z.strictObject({
  subject: z.string().min(1).max(256).describe('What to follow: an item such as create:brass_ingot, a #tag, recipe:ns:path, or a quest by ID or as quest:Name.'),
  targetRoot: contentRoot, linkId, modRoot: contentMod, module: singleModule, view: contentView, external, gameRoot, draft: draftFiles, verbose,
});
export const mcTriageInputSchema = z.strictObject({
  targetRoot: path('Absolute path of an authorized instance, mod repository with a run folder, or a single log or crash report. Defaults to the instance the user chose for this project, then the session folder.'), linkId,
  file: z.string().min(1).max(400).refine(value => !value.startsWith('/') && !value.includes('\\') && !value.split('/').includes('..'), 'must be a path inside the target').optional().describe('One log or crash report inside the target, such as logs/2026-05-01-1.log.gz or crash-reports/crash-….txt. The newest run when left out.'),
  launch: z.number().int().min(0).max(1000).optional().describe('Which launch of that file, counted from 0. The last one when left out.'),
  modRoot: path('Absolute path of an authorized mod repository, to link stack frames to its source lines.'),
  gameRoot, verbose,
});
const profileFile = (which: string) => z.string().min(1).max(400).refine(value => !value.startsWith('/') && !value.includes('\\') && !value.split('/').includes('..') && /\.sparkprofile$/i.test(value), 'must be a .sparkprofile path inside the target').optional().describe(`The ${which} .sparkprofile file inside its target. The newest one in config/spark when left out.`);
export const mcCompareProfilesInputSchema = z.strictObject({
  targetRoot: path('Absolute path of an authorized instance, or of one .sparkprofile file. The profile to read, or the earlier of two. Defaults to the instance the user chose for this project, then the session folder.'), linkId, file: profileFile('first'),
  otherRoot: path('Absolute path of an authorized instance or .sparkprofile file with the later profile. The first target when only otherFile is given.'), otherLinkId: z.string().min(1).max(128).optional().describe('Link ID of the target with the later profile, instead of a path.'), otherFile: profileFile('later'),
  thread: z.string().min(1).max(100).optional().describe('Part of a thread name. The server and render threads when left out.'), drill: z.string().min(2).max(200).optional().describe('Part of a class or method name, to list every way it is called.'), verbose,
});
const gitRef = (text: string) => z.string().min(1).max(200).optional().describe(text);
export const mcReleaseReviewInputSchema = z.strictObject({
  modRoot, module: z.string().min(1).max(300).optional().describe('Gradle path of one edition, such as :neoforge. Every edition when left out.'),
  from: gitRef('Tag or commit of the last release. The newest earlier tag when left out.'), to: gitRef('Tag, branch or commit to release. The current commit when left out.'),
  compare: z.enum(['merge-base', 'endpoints']).optional().describe('Compare files with the place where the two ends parted (merge-base, the default) or with the start itself (endpoints).'),
  version: z.string().min(1).max(200).optional().describe('The version to release. The project’s own when left out.'), channel: z.enum(['release', 'beta', 'alpha']).optional(),
  file: z.string().min(1).max(400).optional().describe('File name of the JAR to release, when several fit.'), verbose,
});
/** The questions take the few inputs a person can answer; the analyses behind them have more. */
export const mcAskInstalledInputSchema = z.strictObject({ modRoot, packRoot: mcParityInputSchema.shape.packRoot, linkId, modId: z.string().min(1).max(128).optional().describe('The mod you mean. An answer about another mod is refused.'), module: mcParityInputSchema.shape.module, loader: mcParityInputSchema.shape.loader, gameRoot, verbose });
export const mcAskPortInputSchema = mcPortReviewInputSchema;
export const mcAskQuestInputSchema = z.strictObject({ quest: questName, targetRoot: contentRoot, linkId, modRoot: contentMod, module: singleModule, view: contentView, external, gameRoot, draft: draftFiles, verbose });
export const mcAskFailureInputSchema = z.strictObject({ targetRoot: mcTriageInputSchema.shape.targetRoot, linkId, file: mcTriageInputSchema.shape.file, launch: mcTriageInputSchema.shape.launch, profile: profileFile('matching'), modRoot: mcTriageInputSchema.shape.modRoot, gameRoot, verbose });
export const mcAskReleaseInputSchema = mcReleaseReviewInputSchema;
export const mcReportPageInputSchema = z.strictObject({
  reportId: z.string().regex(/^mcr-[0-9a-f]{24}$/).describe('The reportId of an earlier Minecraft result.'),
  field: z.string().min(1).max(200).describe('A field named in that result’s omissions, such as builtArtifacts.'),
  offset: z.number().int().min(0).max(1_000_000).optional().describe('Where to continue; use nextOffset from the previous page.'),
  verbose,
});

export type McToolName = `mc_${string}`;
/** How an operation finds targets the request did not name. */
export type Picker = { cwd: string; choose(suitable: (kind: string) => boolean): Promise<TargetRequest | null> };
export type McTool = {
  name: McToolName; title: string; description: string; input: z.ZodObject; core: boolean; /** Where clients list it. */ group?: string;
  /** Which targets it reads, by role. Everything it opens is one of these. */
  targets(args: any, pick: Picker): Promise<Record<string, TargetRequest>>;
  run(service: MinecraftWorkspaceService, targets: Record<string, TargetAccess>, args: any, signal: AbortSignal | undefined): Promise<Record<string, any>>;
  summary(result: any): string;
};
export const named = (explicit: string | undefined, link: string | undefined): TargetRequest | null => explicit || link ? { ...(explicit ? { path: explicit } : {}), ...(link ? { linkId: link } : {}) } : null;
const instance = (kind: string) => kind === 'modpack_instance';
const undecided = () => new McDenied('TARGET_SELECTION_REQUIRED', 'Choose one of this project’s linked targets in the Minecraft pane.');

/** The project, and an instance beside it when one was named or chosen. Without one the answer says what it could not check. */
const projectAndPack = async (args: any, pick: Picker, suitable = instance): Promise<Record<string, TargetRequest>> => { const pack = named(args.packRoot, args.linkId) || await pick.choose(suitable); return { mod: { path: args.modRoot || pick.cwd }, ...(pack ? { pack } : {}) }; };
/** An instance or project, with a mod's own files in place of its installed copy when one was named. */
const contentTargets = async (args: any, pick: Picker): Promise<Record<string, TargetRequest>> => ({ target: named(args.targetRoot, args.linkId) || await pick.choose(instance) || { path: pick.cwd }, ...(args.modRoot ? { mod: { path: args.modRoot } } : {}), ...(args.snapshotLinkId ? { snapshot: { linkId: args.snapshotLinkId } } : {}) });
const checkedDraft = (draft: { path: string; content: string | null }[] | undefined) => {
  if (!draft) return undefined; const paths = draft.map(item => item.path);
  if (paths.some(name => name.startsWith('/') || name.includes('\\') || name.split('/').some(part => !part || part === '.' || part === '..')) || new Set(paths).size < paths.length) throw Object.assign(new Error('Name each proposed file once, by its path inside the target.'), { code: 'INVALID_ARGUMENTS' });
  if (draft.reduce((sum, item) => sum + Buffer.byteLength(item.content || ''), 0) > 1024 * 1024) throw Object.assign(new Error('The proposed files are over 1 MB together. Check fewer at once.'), { code: 'INVALID_ARGUMENTS' }); return draft;
};
const contentInput = async (service: MinecraftWorkspaceService, { target, mod }: Record<string, TargetAccess>, args: any) => ({ target: target.scope, mod: mod?.scope, module: args.module, view: args.view, external: args.external, gameRoot: args.gameRoot, draft: checkedDraft(args.draft), mcVersion: (await service.getProfile()).profile?.defaultMcVersion });
const summarized = (report: AnalysisReport) => `${report.verdict}: ${report.summary}`;

/** Runs a listed operation inside a question. Its own report is kept, so the short answer can point to all of it. */
const stepsOf = (service: MinecraftWorkspaceService, signal: AbortSignal | undefined): StepRunner => async (name, targets, args) => {
  signal?.throwIfAborted(); const tool = minecraftTool(name), used = Object.values(targets), payload = service.pins.apply(used[0].scope.path, tool.name, await tool.run(service, targets, validArguments(tool, args), signal));
  return { title: tool.title, payload, reportId: service.reports.add(tool.name, redactText(tool.summary(payload), 500), payload, used).id };
};
const modAndPack = async (args: any, pick: Picker): Promise<Record<string, TargetRequest>> => ({ mod: { path: args.modRoot || pick.cwd }, pack: named(args.packRoot, args.linkId) || await pick.choose(instance) || (() => { throw undecided(); })() });
const portTargets = async (args: any, pick: Picker): Promise<Record<string, TargetRequest>> => { const other = named(args.otherRoot, args.otherLinkId); return { mod: { path: args.modRoot || pick.cwd }, ...(other ? { other } : {}) }; };
const runTargets = async (args: any, pick: Picker): Promise<Record<string, TargetRequest>> => ({ target: named(args.targetRoot, args.linkId) || await pick.choose(instance) || { path: pick.cwd }, ...(args.modRoot ? { mod: { path: args.modRoot } } : {}) });

const table: McTool[] = [
  {
    name: 'mc_inspect_target', title: 'Inspect target', core: true, input: mcInspectInputSchema,
    description: 'Inspect an authorized Minecraft mod repository, modpack instance, resource/data pack, or .mrpack archive strictly using structural markers (read-only, offline, never runs Gradle).',
    targets: async (args, pick) => ({ target: named(args.path, args.linkId) || { path: pick.cwd } }),
    run: (service, { target }, _args, signal) => service.detectScope(target.scope, signal),
    summary: (identity: TargetIdentity) => `${identity.displayName || identity.rootPath.split('/').at(-1)}: ${identity.kind} (${identity.loader}${identity.mcVersion ? ` · MC ${identity.mcVersion}` : ''})`,
  },
  {
    name: 'mc_check_parity', title: 'Compare build and installed mod', core: true, input: mcParityInputSchema,
    description: 'Compare one mod’s built JAR with the JAR installed in a modpack instance by freshly computed SHA-256 and internal metadata, never by file name or .sha256 sidecar. Reports separately whether the file matches the build, the build matches the source, and the newest launch loaded it.',
    targets: modAndPack,
    run: (service, { mod, pack }, args, signal) => service.parity(mod.scope, pack.scope, args, signal),
    summary: (report: ParityReport) => `${report.verdict}: ${report.summary}`,
  },
  {
    name: 'mc_resolve_resource', title: 'Resolve resource layers', core: true, input: mcResolveResourceInputSchema,
    description: 'Resolve the layers of one Minecraft asset or data file across installed mod JARs, embedded packs, resource packs and data packs. Says which layer wins only when enablement and order are established, and merges tags and language files by their own rules.',
    targets: async (args, pick) => ({ target: named(args.targetRoot, args.linkId) || await pick.choose(() => true) || { path: pick.cwd }, ...(args.modRoot ? { mod: { path: args.modRoot } } : {}) }),
    run: (service, { target, mod }, args, signal) => service.resource(target.scope, mod?.scope, args, signal),
    summary: (result: ResourceResolution) => result.winner
      ? `${result.normalizedPath}: winner ${result.winner.sourceName} (${result.confidence}, ${result.layers.length} layer${result.layers.length === 1 ? '' : 's'})`
      : result.mergedTagValues ? `${result.normalizedPath}: ${result.mergedTagValues.length} merged value${result.mergedTagValues.length === 1 ? '' : 's'} from ${result.layers.length} layer${result.layers.length === 1 ? '' : 's'} (${result.confidence})`
      : `${result.normalizedPath}: ${result.layers.length} layer${result.layers.length === 1 ? '' : 's'} (order ${result.orderSource}, winner unknown)`,
  },
  {
    name: 'mc_ask_installed', title: questions.mc_ask_installed, core: false, group: 'Questions', input: mcAskInstalledInputSchema,
    description: 'Answer whether the mod installed in an instance is the build of the current source: compares the build receipt and SHA-256, checks that the match is the mod that was asked for, looks at the newest launch, and gives exactly one next check. Says yes only when every part was shown.',
    targets: modAndPack, run: (service, targets, args, signal) => askInstalled(stepsOf(service, signal), targets, args), summary: summarized,
  },
  {
    name: 'mc_ask_port', title: questions.mc_ask_port, core: false, group: 'Questions', input: mcAskPortInputSchema,
    description: 'Compare two editions of a mod by behavior and by the mods they need, rank what has no match, and propose what to try in single player, on a dedicated server and from a client. Never claims that two editions behave the same, and never starts a build.',
    targets: portTargets, run: (service, targets, args, signal) => askPort(stepsOf(service, signal), targets, args), summary: summarized,
  },
  {
    name: 'mc_ask_quest', title: questions.mc_ask_quest, core: false, group: 'Questions', input: mcAskQuestInputSchema,
    description: 'Follow one FTB quest through its prerequisites, items, tags, recipes and scripts, and show what is missing with the file and line, the smallest correction that would open it, and what only the game can settle. Can check a proposed file first.',
    targets: contentTargets, run: (service, targets, args, signal) => askQuest(stepsOf(service, signal), targets, args), summary: summarized,
  },
  {
    name: 'mc_ask_failure', title: questions.mc_ask_failure, core: false, group: 'Questions', input: mcAskFailureInputSchema,
    description: 'Take one run of the game, put its causes in order with the mod and version each belongs to, add a saved Spark profile when one was named or no failure was found, say when log and profile are from different runs, and propose one controlled retest with a single changed factor.',
    targets: runTargets, run: (service, targets, args, signal) => askFailure(stepsOf(service, signal), targets, args), summary: summarized,
  },
  {
    name: 'mc_ask_release', title: questions.mc_ask_release, core: false, group: 'Questions', input: mcAskReleaseInputSchema,
    description: 'Say which editions of a mod are ready to review for release, which have open points and which are blocked and why: resolves the commit range, checks the built files, recorded checks and dependency mappings, and drafts notes per loader. Stops there; it never uploads, tags or changes anything.',
    targets: async (args, pick) => ({ mod: { path: args.modRoot || pick.cwd } }), run: (service, targets, args, signal) => askRelease(stepsOf(service, signal), targets, args), summary: summarized,
  },
  {
    name: 'mc_module_map', title: 'Map modules and dependencies', core: false, group: 'Project', input: mcModuleMapInputSchema,
    description: 'Map a mod project’s Gradle modules, loaders, versions and mod IDs with the file and line each value comes from, compare the source, generated and packaged descriptors, and check every declared dependency against a linked instance. Reads build scripts as text and never runs Gradle.',
    targets: projectAndPack, run: (service, { mod, pack }, args, signal) => service.analyze('moduleMap', { mod: mod.scope, pack: pack?.scope, module: args.module, gameRoot: args.gameRoot }, signal), summary: summarized,
  },
  {
    name: 'mc_linkage_review', title: 'Check optional mods, mixins and access rules', core: false, group: 'Project', input: mcLinkageInputSchema,
    description: 'Follow how a built mod loads and find classes of optional mods or of the client that are reached without a presence or side check. Also checks mixin configurations, targets, overloads and ordinals, access transformers and access wideners against the game and mod classes available. Reads compiled classes without running them.',
    targets: projectAndPack, run: (service, { mod, pack }, args, signal) => service.analyze('linkageReview', { mod: mod.scope, pack: pack?.scope, module: args.module, loader: args.loader, optionalMod: args.optionalMod, gameRoot: args.gameRoot }, signal), summary: summarized,
  },
  {
    name: 'mc_port_review', title: 'Compare two editions of a mod', core: false, group: 'Project', input: mcPortReviewInputSchema,
    description: 'Compare what a mod does in two editions, such as Forge 1.20.1 and NeoForge 1.21.1: registry IDs, events and tick phases, item data against components, saved and synchronized state, payload fields and handler checks, resources, pack formats and datagen. Matches by behavior before class names and shows the source on both sides. Reads source without building it.',
    targets: portTargets,
    run: async (service, { mod, other }, args, signal) => service.analyze('portReview', { mod: mod.scope, other: other?.scope, from: args.from, to: args.to, map: args.map, mcVersion: (await service.getProfile()).profile?.defaultMcVersion }, signal), summary: summarized,
  },
  {
    name: 'mc_content_review', title: 'Review recipes, quests, configs and texts', core: false, group: 'Content', input: mcContentReviewInputSchema,
    description: 'Check what a pack or mod defines as one connected whole: recipes, tags, loot, advancements, KubeJS edits, FTB quests, rewards, progression, configs, key bindings and translations. Finds references to things that do not exist, quests and items nobody can reach, duplicate or conflicting definitions, shared shortcuts and wrong text arguments. Scripts are read, never run, and what depends on run time is reported as open. Can check proposed files before they are applied.',
    targets: contentTargets, run: async (service, targets, args, signal) => service.analyze('contentReview', { ...await contentInput(service, targets, args), areas: args.areas, namespace: args.namespace, tiers: args.tiers, locale: args.locale, snapshot: targets.snapshot?.scope }, signal), summary: summarized,
  },
  {
    name: 'mc_trace_content', title: 'Trace an item, tag, recipe or quest', core: false, group: 'Content', input: mcTraceContentInputSchema,
    description: 'Follow one item, tag, recipe or quest through a pack: every file and script line that defines, changes or removes it, one complete way to get it, or the exact step where every way stops, including closed cycles. Reads files only.',
    targets: contentTargets, run: async (service, targets, args, signal) => service.analyze('traceContent', { ...await contentInput(service, targets, args), subject: args.subject }, signal), summary: summarized,
  },
  {
    name: 'mc_triage_run', title: 'Find why a run failed', core: false, group: 'Diagnosis', input: mcTriageInputSchema,
    description: 'Read one run of the game from its log and crash report: a timeline, then the causes in order with the mod each belongs to, how that was established, the file and line, what speaks against it, and the smallest next test. Covers missing or wrong dependencies, mixins, missing classes and members, registration, networking, skipped data, stalls and memory. Compares the run with the mods installed now, says when they changed since, and keeps earlier launches apart. Private text is removed.',
    targets: runTargets,
    run: (service, { target, mod }, args, signal) => service.analyze('triageRun', { target: target.scope, mod: mod?.scope, file: args.file, launch: args.launch, gameRoot: args.gameRoot }, signal), summary: summarized,
  },
  {
    name: 'mc_compare_profiles', title: 'Read or compare Spark profiles', core: false, group: 'Diagnosis', input: mcCompareProfilesInputSchema,
    description: 'Read a saved .sparkprofile file: busy and waiting time of the server and render threads, methods by their own time and with what they call, kinds of work, mods, tick times and minutes with long ticks. With a second profile it lists what else differs between the runs before it gives changes in ms per tick or in shares. Never uploads a profile and never concludes frame rates or graphics load from it.',
    targets: async (args, pick) => { const other = named(args.otherRoot, args.otherLinkId); return { target: named(args.targetRoot, args.linkId) || await pick.choose(instance) || { path: pick.cwd }, ...(other ? { other } : {}) }; },
    run: (service, { target, other }, args, signal) => service.analyze('compareProfiles', { target: target.scope, other: other?.scope, file: args.file, otherFile: args.otherFile, thread: args.thread, drill: args.drill }, signal), summary: summarized,
  },
  {
    name: 'mc_release_review', title: 'Review a release', core: false, group: 'Release', input: mcReleaseReviewInputSchema,
    description: 'Prepare a release without publishing anything: resolve a commit range to exact commits, draft notes per loader where every line names its commits or files, and check each edition’s built JAR against the project (version, mod IDs, game and loader ranges, dependencies, unfilled placeholders, hashes, recorded builds and tests). Compares with published versions only as far as the user already read them from Modrinth, CurseForge or GitHub. Reads Git locally; never fetches, builds or contacts a provider.',
    targets: async (args, pick) => ({ mod: { path: args.modRoot || pick.cwd } }), run: (service, { mod }, args, signal) => service.releases.review(mod.scope, args, signal), summary: summarized,
  },
  {
    name: 'mc_gradle_plan', title: 'Plan a Gradle run', core: false, group: 'Build', input: mcGradlePlanInputSchema,
    description: 'List the build, test, datagen, server and GameTest tasks each module most likely has, the Gradle and Java versions they need and whether this computer has them, and the runs PAL already recorded with whether the source changed since. Reads files only; it never starts Gradle.',
    targets: async (args, pick) => ({ mod: { path: args.modRoot || pick.cwd } }),
    run: async (service, { mod }, args, signal) => service.analysis(await service.worker.run('gradlePlan', { mod: mod.scope, module: args.module, ...await service.builds.planInput(mod.scope, signal) }, signal)), summary: summarized,
  },
];
/** Starts project code, so it is not in the table of reads: every run is reviewed by the person, whatever is granted. */
export const gradleRunTool = { name: 'mc_gradle_run' as const, title: 'Run Gradle', description: 'Run Gradle tasks such as a build, tests, datagen or a GameTest server in an isolated, disposable copy of the project, offline unless network is requested. The user reviews every run. Returns compiler errors with file and line, test results, built JARs with their hashes and generated files that differ. The project itself is not changed; propose those files separately.', input: mcGradleRunInputSchema };
export const minecraftTools: ReadonlyMap<string, McTool> = new Map(table.map(tool => [tool.name, tool]));
/** Pages an earlier report; it reads no target and runs no analysis. */
export const pageTool = { name: 'mc_report_page' as const, title: 'Read more of a report', description: 'Read the entries an earlier Minecraft result left out, one bounded page at a time.', input: mcReportPageInputSchema };
/** Offered by default; the others are found through the tool catalog, so a request does not carry every schema. */
export const minecraftToolNames: string[] = [...table.filter(tool => tool.core).map(tool => tool.name), pageTool.name];

export function minecraftTool(name: unknown): McTool {
  const tool = typeof name === 'string' ? minecraftTools.get(name) : undefined;
  if (!tool) throw Object.assign(new Error('Unknown Minecraft operation'), { code: 'UNKNOWN_OPERATION' });
  return tool;
}
export function validArguments(tool: { name: string; input: z.ZodObject }, args: unknown): any {
  const parsed = tool.input.safeParse(args ?? {});
  if (!parsed.success) throw Object.assign(new Error(`Invalid arguments for ${tool.name}: ${parsed.error.issues.slice(0, 5).map(issue => `${issue.path.join('.') || 'arguments'}: ${issue.message}`).join('; ')}`.slice(0, 600)), { code: 'INVALID_ARGUMENTS' });
  return parsed.data;
}

export type McToolExecution =
  | { ok: true; summary: string; payload: Record<string, unknown>; policy: DestinationPolicy; reportId: string }
  | { ok: false; denied: McDeniedPayload };

/** Runs one operation for a conversation, under that conversation's permissions and destination. */
export async function runMinecraftTool(core: Core, sessionId: string, name: string, rawArgs: unknown, signal?: AbortSignal): Promise<McToolExecution> {
  const service = core.minecraft, session = core.store.session(sessionId), targets: Record<string, TargetAccess> = {};
  try {
    // A run of a reviewed recipe stays with the inputs and targets it was reviewed with.
    const tool = name === pageTool.name ? null : minecraftTool(name), pin = core.workflows?.minecraftPin(sessionId), given = validArguments(tool || pageTool, rawArgs), args = await service.unalias(pin && tool ? pinnedArguments(pin, tool.name, given) : given);
    const blocked = eligibility(core, session); if (blocked) throw new McDenied(blocked);
    const changed = pin && pinProblem(core, pin); if (changed) throw new McDenied('ACCESS_CHANGED', changed);
    const within = (request: TargetRequest) => { if (pin && !insidePin(pin, request)) throw new McDenied('UNAUTHORIZED_TARGET', 'This recipe was reviewed for other targets.'); return request; };
    const route = await accessRoute(core, session, signal), limit = args.verbose ? MC_TOOL_VERBOSE_MAX_BYTES : MC_TOOL_DEFAULT_MAX_BYTES;
    if (!tool) {
      const report = service.reports.get(args.reportId);
      if (!report) throw Object.assign(new Error('That report is no longer kept. Run the check again.'), { code: 'REPORT_EXPIRED' });
      const read = await Promise.all(report.targets.map(target => authorize(core, session, within({ path: target.path }), route)));
      const payload = pageReport(report, args.field, args.offset || 0, limit), policy = await recheck(core, sessionId, read, signal);
      return { ok: true, summary: `${payload.field}: ${payload.items.length} of ${payload.total}`, payload, policy, reportId: report.id };
    }
    const wanted = await tool.targets(args, pin ? { cwd: session.cwd, choose: async suitable => { const link = pin.links.find(item => item.as === 'linkId' && suitable(item.kind)); return link ? { linkId: link.id } : null; } } : service.picker(session.cwd));
    for (const [role, request] of Object.entries(wanted)) targets[role] = await authorize(core, session, within(request), route);
    const result = service.pins.apply(Object.values(targets)[0].scope.path, tool.name, await tool.run(service, targets, args, signal)); signal?.throwIfAborted();
    const summary = redactText(tool.summary(result), 500), policy = await recheck(core, sessionId, Object.values(targets), signal);
    const report = service.reports.add(tool.name, summary, result, Object.values(targets));
    return { ok: true, summary: report.summary, payload: projectReport(report, limit), policy, reportId: report.id };
  } catch (error: any) {
    if (error?.code === 'TARGET_SELECTION_REQUIRED' && !(error instanceof McDenied)) error = new McDenied('TARGET_SELECTION_REQUIRED', `Linked targets that fit: ${(error.choices || []).join(', ')}`);
    if (error instanceof McDenied) return { ok: false, denied: service.denials.payload(error, sessionId) };
    if (error?.name === 'AbortError' || signal?.aborted) throw error;
    // A failure message can quote a file name or a line of it; it leaves in the same cleaned form as evidence.
    throw Object.assign(new Error(redactText(String(error?.message || error), 600)), { code: error?.code });
  } finally { await service.settle(targets); }
}

/** Asks for a Gradle run on behalf of a conversation and returns its receipt. */
export async function runGradleTool(core: Core, sessionId: string, rawArgs: unknown, turnId?: string, signal?: AbortSignal): Promise<McToolExecution | { ok: false; declined: true }> {
  const service = core.minecraft, session = core.store.session(sessionId);
  try {
    if (core.workflows?.readOnly(sessionId)) throw Object.assign(new Error('This recipe only inspects, so it does not start builds.'), { code: 'READ_ONLY' });
    const args = validArguments(gradleRunTool, rawArgs), blocked = eligibility(core, session); if (blocked) throw new McDenied(blocked);
    const target = async () => { const route = await accessRoute(core, core.store.session(sessionId), signal); return await authorize(core, core.store.session(sessionId), { path: args.modRoot || session.cwd }, route); };
    const access = await target(), { purpose, modRoot: _root, verbose: _verbose, ...request } = args, receipt = await service.builds.request(sessionId, access, request, purpose, target, turnId, signal); if (!receipt) return { ok: false, declined: true };
    const policy = await recheck(core, sessionId, [access], signal), report = service.reports.add(gradleRunTool.name, redactText(receipt.summary, 500), receiptView(receipt), [access]);
    return { ok: true, summary: report.summary, payload: projectReport(report, args.verbose ? MC_TOOL_VERBOSE_MAX_BYTES : MC_TOOL_DEFAULT_MAX_BYTES), policy, reportId: report.id };
  } catch (error: any) {
    if (error instanceof McDenied) return { ok: false, denied: service.denials.payload(error, sessionId) };
    if (error?.name === 'AbortError' || signal?.aborted) throw error;
    throw Object.assign(new Error(redactText(String(error?.message || error), 600)), { code: error?.code });
  }
}

/** Registers every operation on the Workbench, charging what each result releases to the turn's evidence budget. */
export function registerMinecraftTools(workbench: Workbench) {
  registerGradle(workbench);
  const available = () => workbench.core.minecraft.isEnabled() ? '' : 'Minecraft workspace tools are disabled in Settings';
  for (const tool of [...table, { ...pageTool, core: true }]) workbench.registry.register({
    name: tool.name, family: 'minecraft', core: tool.core, effects: { read: true }, description: tool.description, input: tool.input, available,
    run: async ({ sessionId, signal, turnId }, args): Promise<ToolResultV1> => {
      const outcome = await runMinecraftTool(workbench.core, sessionId, tool.name, args, signal);
      if (!outcome.ok) return { schema: 1, status: 'declined', summary: outcome.denied.reason, data: outcome.denied, error: { code: outcome.denied.code, message: outcome.denied.reason, retry: 'never' } };
      const result = completed(outcome.summary, outcome.payload);
      if (!workbench.spendEvidence(sessionId, turnId, Buffer.byteLength(JSON.stringify(result)))) return failed('turn_limit', 'This turn already read as much evidence as PAL releases at once. Answer from what you have, or ask the user to continue.', 'never');
      return workbench.restricted(result, outcome.policy);
    },
  });
}

function registerGradle(workbench: Workbench) {
  workbench.registry.register({
    name: gradleRunTool.name, family: 'minecraft', core: false, effects: { read: true, execute: true }, description: gradleRunTool.description, input: gradleRunTool.input, available: () => workbench.core.minecraft.isEnabled() ? '' : 'Minecraft workspace tools are disabled in Settings',
    run: async ({ sessionId, signal, turnId }, args): Promise<ToolResultV1> => {
      let outcome; try { outcome = await runGradleTool(workbench.core, sessionId, args, turnId, signal); } catch (error: any) { if (signal.aborted) throw error; return failed(error?.code || 'failed', String(error?.message || error).slice(0, 600), 'explicit'); }
      if (!outcome.ok) return 'declined' in outcome ? declined('The user declined this Gradle run.') : { schema: 1, status: 'declined', summary: outcome.denied.reason, data: outcome.denied, error: { code: outcome.denied.code, message: outcome.denied.reason, retry: 'never' } };
      const result = completed(outcome.summary, outcome.payload);
      if (!workbench.spendEvidence(sessionId, turnId, Buffer.byteLength(JSON.stringify(result)))) return failed('turn_limit', 'The run finished, but this turn already read as much evidence as PAL releases at once. Ask the user to continue.', 'never');
      return workbench.restricted(result, outcome.policy);
    },
  });
}

/** The same operations as PAL's own tool server describes them, from the same schemas. */
export const mcpMinecraftToolDefinitions = [...table, pageTool, gradleRunTool].map(tool => {
  const schema = providerSchema(tool.input) as { properties: Record<string, unknown>; required?: string[] };
  return { name: tool.name.replace('_', '.'), category: 'minecraft', readOnly: tool.name !== gradleRunTool.name, description: tool.description, schema: schema.properties, required: schema.required || [] };
});
export const mcpMinecraftToolNames = new Set(mcpMinecraftToolDefinitions.map(definition => definition.name));
