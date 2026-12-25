import { catalogOperations } from '../api-providers.ts';
import { connectionTests } from '../connection-tools.ts';
import { apiProviders, providerIds } from '../provider-catalog.ts';
import { serviceCredentialIds } from '../credentials.ts';
import { lookupOriginal, uploadOriginal } from '../artifacts/provider-files.ts';
import { z } from 'zod';
import { huggingFaceTasks } from '../provider-inference/contracts.ts';
import { destinationPolicySchema, minecraftProfileSchema } from '../minecraft/types.ts';

/**
 * Wire contracts of the operations an owner PMC Mobile phone gains. Each operation is enumerated here
 * with a strict schema, its kind and the protocol feature that introduces it; the gateway advertises
 * and enforces them from these descriptors (schemas.ts) and broker/remote/owner.ts implements them on
 * the desktop's own services. Nothing here forwards an arbitrary Core method.
 *
 * Pruned non-Minecraft PAL surfaces (accounts, canvas, documents, notebook, research, schedules,
 * realtime audio, voice/TTS, xAI collections) are intentionally absent.
 */
export const ownerFeatures = [
  'owner.policy.v1',
  'workbench.remote.v1',
  'artifacts.transfer.v1',
  'settings.owner.v1',
  'terminal.v1',
  'provider.inference.v1',
  'provider.bridge.v1',
  'minecraft.v1',
  'minecraft.analysis.v1',
] as const;
export type OwnerFeature = (typeof ownerFeatures)[number];
export type OwnerKind = 'read' | 'mutation' | 'signed' | 'stream';

const uuid = z.uuid(), revision = z.string().regex(/^(0|[1-9][0-9]{0,18})$/);
const ref = z.string().min(1).max(200).regex(/^[A-Za-z0-9._:-]+$/);
const sessionId = uuid, relPath = z.string().max(4096), absPath = z.string().min(1).max(4096).startsWith('/');
const destinations = z.strictObject({ remote: z.boolean(), cloud: z.boolean() });
const rootPolicy = z.strictObject({ write: z.boolean().optional(), organize: z.boolean().optional(), hidden: z.boolean().optional(), execute: z.boolean().optional(), destinations: destinations.partial().optional() });
const bounded = (bytes: number) => z.record(z.string(), z.unknown()).refine(value => JSON.stringify(value).length <= bytes, `At most ${bytes} bytes`);
const families = z.strictObject({ files: z.boolean().optional(), images: z.boolean().optional(), analysis: z.boolean().optional(), host: z.boolean().optional() });

const labLanguage = z.enum(['python', 'sql']);
const labInputs = z.array(z.strictObject({ artifactId: uuid, versionId: uuid.optional() })).max(8);
const labCells = z.array(z.strictObject({ name: z.string().min(1).max(120), code: z.string().min(1).max(65536), language: labLanguage })).max(12);
const labProgram = {
  sessionId, sharedPython: z.boolean().optional(), inputs: labInputs.optional(), parameters: bounded(16384).optional(), code: z.string().max(65536),
  language: labLanguage.optional(), steps: labCells.optional(), parentId: uuid.optional(), analysisId: uuid.optional(),
};

type Entry = { schema: z.ZodType; kind: OwnerKind; feature: OwnerFeature; sensitive?: string[] };
const stream = (feature: OwnerFeature, schema: z.ZodType): Entry => ({ schema, kind: 'stream', feature });
const read = (feature: OwnerFeature, schema: z.ZodType): Entry => ({ schema, kind: 'read', feature });
const mutation = (feature: OwnerFeature, schema: z.ZodType): Entry => ({ schema, kind: 'mutation', feature });
const signed = (feature: OwnerFeature, schema: z.ZodType, sensitive?: string[]): Entry => ({ schema, kind: 'signed', feature, ...(sensitive ? { sensitive } : {}) });
const O = 'owner.policy.v1', W = 'workbench.remote.v1', T = 'artifacts.transfer.v1', S = 'settings.owner.v1', X = 'terminal.v1', P = 'provider.inference.v1', B = 'provider.bridge.v1', M = 'minecraft.v1', MA = 'minecraft.analysis.v1';

/** Settings an owner phone edits, by family: aligned strictly with PAL for MC desktop settings. */
export const settingsFamilies = {
  companion: ['personality', 'assistantName', 'showMemoryCitations', 'sendKey', 'delegationUpdates', 'autoResume'],
  appearance: ['desktopProfile', 'interfaceScale', 'topmost', 'scale', 'quiet', 'reducedMotion', 'motionIntensity'],
  models: ['ollama', 'conversationDefaults', 'compatible'],
  search: ['webSearch'],
  memory: ['memory'],
  workbench: ['workbench'],
  minecraft: ['minecraft'],
  permissions: ['profile', 'paused', 'bypassCliPermissions', 'bypassComputerPermissions', 'categories', 'grants'],
  scripts: ['scripts'],
  toolServers: ['extensions'],
  customTools: ['customTools'],
  telemetry: ['telemetry', 'responsiveness'],
  time: ['time'],
} as const;
export type SettingsFamily = keyof typeof settingsFamilies;

export const terminalKeys = ['enter', 'tab', 'backspace', 'escape', 'up', 'down', 'left', 'right', 'insert', 'delete', 'home', 'end', 'pageup', 'pagedown',
  'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f9', 'f10', 'f11', 'f12'] as const;
const terminalEvent = z.union([
  z.strictObject({ text: z.string().min(1).max(65_536) }),
  z.strictObject({ paste: z.string().min(1).max(65_536) }),
  z.strictObject({ key: z.enum(terminalKeys), mods: z.number().int().min(0).max(7).optional() }),
  z.strictObject({ char: z.number().int().min(0).max(0x10ffff), mods: z.number().int().min(0).max(7).optional() }),
]);

export const ownerOperations: Record<string, Entry> = {
  // Negotiation (every role): what this client understands.
  'client.features': { schema: z.strictObject({ features: z.array(z.string().max(64)).max(32) }), kind: 'read', feature: O },
  'devices.setSelfRole': { schema: z.strictObject({ role: z.enum(['limited', 'observer']), expectedScopeVersion: revision }), kind: 'mutation', feature: O },

  // Device, profile, power and permissions.
  'owner.access': read(O, z.strictObject({})),
  'owner.profile.set': signed(O, z.strictObject({ profile: z.enum(['desktop', 'review', 'automatic']), expectedProfileRevision: revision })),
  'owner.devices.list': read(O, z.strictObject({})),
  'owner.devices.revoke': signed(O, z.strictObject({ deviceId: uuid })),
  'owner.devices.setRole': signed(O, z.strictObject({ deviceId: uuid, role: z.enum(['limited', 'observer']), expectedScopeVersion: revision })),
  'owner.permissions.get': read(O, z.strictObject({ sessionId: sessionId.optional() })),
  'owner.permissions.revokeGrant': mutation(O, z.strictObject({ category: z.string().max(64), cwd: absPath })),
  'owner.power.start': signed(O, z.strictObject({ sessionIds: z.array(sessionId).min(1).max(8), minutes: z.number().int().min(1).max(480), cli: z.boolean(), computer: z.boolean() })),
  'owner.power.end': mutation(O, z.strictObject({ id: ref })),
  'owner.sessions.capabilities': signed(O, z.strictObject({ sessionId, capabilities: families, expectedConfigRevision: revision })),
  'owner.sessions.delete': signed(O, z.strictObject({ sessionId, expectedRevision: revision })),
  'owner.sessions.branch': signed(O, z.strictObject({ sessionId, text: z.string().min(1).max(100000), provider: z.string().max(32).optional(), model: z.string().max(512).optional() })),
  'owner.sessions.export': read(O, z.strictObject({ sessionId, includeActivity: z.boolean().optional() })),
  'owner.sessions.setFolder': mutation(O, z.strictObject({ sessionId, folderId: z.string().max(100).nullable(), expectedRevision: revision })),
  'owner.folders.list': read(O, z.strictObject({})),
  'owner.folders.save': mutation(O, z.strictObject({ id: z.string().max(100).optional(), name: z.string().min(1).max(80), expectedRevision: revision.optional() })),
  'owner.folders.delete': mutation(O, z.strictObject({ id: z.string().max(100), expectedRevision: revision })),

  // Minecraft Workspace management (minecraft.v1): LinkGrants, cache invalidation, and modding profile.
  'owner.mc.links.add': signed(M, z.strictObject({
    sourceCwd: absPath,
    targetPath: absPath,
    policy: destinationPolicySchema.optional(),
    label: z.string().min(1).max(120).optional(),
    sessionId: sessionId.optional(),
  })),
  'owner.mc.links.setPolicy': signed(M, z.strictObject({
    id: ref,
    policy: destinationPolicySchema,
  })),
  'owner.mc.links.select': mutation(MA, z.strictObject({ id: ref })),
  'owner.mc.profile.patch': signed(MA, z.strictObject({
    set: minecraftProfileSchema.omit({ schema: true }).partial().optional(),
    clear: z.array(z.enum(Object.keys(minecraftProfileSchema.omit({ schema: true }).shape) as [string, ...string[]])).max(20).optional(),
    expectedRevision: z.string().max(64),
    recover: z.enum(['previous', 'replace']).optional(),
  })),
  'owner.mc.links.remove': signed(M, z.strictObject({
    id: ref,
  })),
  'owner.mc.invalidate': mutation(M, z.strictObject({
    targetPath: absPath.optional(),
  })),
  'owner.mc.profile.get': read(M, z.strictObject({})),
  'owner.mc.profile.save': signed(M, z.strictObject({
    profile: minecraftProfileSchema,
  })),

  // Workbench: folders, files, reviewed changes, artifacts, runs and images of one conversation.
  'workbench.roots': read(W, z.strictObject({ sessionId })),
  'workbench.addRoot': signed(W, z.strictObject({ sessionId, path: absPath, policy: rootPolicy.optional(), primary: z.boolean().optional() })),
  'workbench.conversationRoot': signed(W, z.strictObject({ sessionId, policy: rootPolicy.optional() })),
  'workbench.updateRoot': signed(W, z.strictObject({ sessionId, rootId: ref, policy: rootPolicy, expectedRevision: z.string().max(40), primary: z.boolean().optional() })),
  'workbench.removeRoot': mutation(W, z.strictObject({ sessionId, rootId: ref })),
  'workbench.grantEdits': signed(W, z.strictObject({ sessionId, rootId: ref, minutes: z.number().int().min(1).max(480), maxOperations: z.number().int().min(1).max(500).optional(), maxBytes: z.number().int().min(1).max(50 * 1024 * 1024).optional(), paths: z.array(relPath).max(50).optional() })),
  'workbench.revokeGrant': mutation(W, z.strictObject({ sessionId, id: ref })),
  'workbench.browse': read(W, z.strictObject({ path: absPath.optional(), hidden: z.boolean().optional() })),
  'workbench.files.list': read(W, z.strictObject({ sessionId, rootId: ref, path: relPath, cursor: z.string().max(4096).optional(), limit: z.number().int().min(1).max(500).optional(), hidden: z.boolean().optional() })),
  'workbench.files.stat': read(W, z.strictObject({ sessionId, rootId: ref, path: relPath })),
  'workbench.files.read': read(W, z.strictObject({ sessionId, rootId: ref, path: relPath, startLine: z.number().int().min(1).optional(), lineCount: z.number().int().min(1).max(300).optional() })),
  'workbench.files.text': read(W, z.strictObject({ sessionId, rootId: ref, path: relPath })),
  'workbench.files.find': read(W, z.strictObject({ sessionId, rootId: ref, path: relPath, pattern: z.string().max(500), cursor: z.string().max(4096).optional() })),
  'workbench.files.search': read(W, z.strictObject({ sessionId, rootId: ref, path: relPath, query: z.string().min(1).max(500), mode: z.enum(['literal', 'regex']).optional(), caseSensitive: z.boolean().optional(), cursor: z.string().max(4096).optional() })),
  'workbench.changes.list': read(W, z.strictObject({ sessionId })),
  'workbench.changes.review': read(W, z.strictObject({ sessionId, changeSetId: ref })),
  'workbench.changes.propose': signed(W, z.strictObject({ sessionId, operations: z.array(bounded(300_000)).min(1).max(50), reason: z.string().max(500).optional(), apply: z.boolean().optional() })),
  'workbench.changes.apply': signed(W, z.strictObject({ sessionId, changeSetId: ref, digest: z.string().max(200), operations: z.array(z.number().int().min(0).max(1000)).max(1000).optional() })),
  'workbench.changes.decline': mutation(W, z.strictObject({ sessionId, changeSetId: ref })),
  'workbench.changes.undo': signed(W, z.strictObject({ sessionId, changeSetId: ref })),
  'workbench.changes.purge': signed(W, z.strictObject({ sessionId, trashId: uuid, confirmed: z.literal(true) })),
  'workbench.changes.trash': read(W, z.strictObject({ sessionId })),
  'workbench.artifacts.list': read(W, z.strictObject({ sessionId, kind: z.string().max(40).optional(), source: z.string().max(40).optional(), query: z.string().max(200).optional(), project: z.boolean().optional(), before: z.string().max(200).optional(), limit: z.number().int().min(1).max(100).optional() })),
  'workbench.artifacts.get': read(W, z.strictObject({ sessionId, artifactId: ref })),
  'workbench.artifacts.thumbnail': read(W, z.strictObject({ sessionId, artifactId: ref, versionId: ref.optional(), size: z.number().int().min(32).max(1024).optional() })),
  'workbench.artifacts.update': mutation(W, z.strictObject({ sessionId, artifactId: ref, name: z.string().min(1).max(200).optional(), pinned: z.boolean().optional(), tags: z.array(z.string().max(40)).max(20).optional(), shared: z.boolean().optional() })),
  'workbench.artifacts.remove': signed(W, z.strictObject({ sessionId, artifactId: ref, scope: z.enum(['artifact', 'version']).optional() })),
  'workbench.artifacts.extract': signed(W, z.strictObject({ sessionId, artifactId: ref, versionId: ref.optional(), options: bounded(2000).optional() })),
  'workbench.artifacts.useInDraft': mutation(W, z.strictObject({ sessionId, artifactId: ref, versionId: ref.optional() })),
  'workbench.artifacts.export': signed(W, z.strictObject({ sessionId, artifactId: ref, versionId: ref, rootId: ref, path: relPath })),
  'workbench.artifacts.bundle': signed(W, z.strictObject({ sessionId, name: z.string().max(100).optional(), items: z.array(z.strictObject({ artifactId: ref, versionId: ref })).min(1).max(50) })),
  'workbench.operations.list': read(W, z.strictObject({ sessionId, active: z.boolean().optional(), limit: z.number().int().min(1).max(100).optional(), before: z.string().max(200).optional() })),
  'workbench.operations.get': read(W, z.strictObject({ sessionId, operationId: ref })),
  'workbench.operations.cancel': mutation(W, z.strictObject({ sessionId, operationId: ref })),
  'workbench.operations.retry': signed(W, z.strictObject({ sessionId, operationId: ref, confirmed: z.boolean().optional() })),
  'workbench.codelab.status': read(W, z.strictObject({ sessionId: sessionId.optional() })),
  'workbench.codelab.sample': mutation(W, z.strictObject({ sessionId })),
  'workbench.codelab.grant': signed(W, z.strictObject({ sessionId, minutes: z.number().int().min(1).max(240).optional(), maxRuns: z.number().int().min(1).max(50).optional() })),
  'workbench.codelab.revoke': mutation(W, z.strictObject({ sessionId, id: uuid })),
  'workbench.codelab.preflight': read(W, z.strictObject(labProgram)),
  'workbench.codelab.assist': signed(W, z.strictObject({ sessionId, request: z.string().min(1).max(4000), mode: z.enum(['explain','revise','plan']), code: labProgram.code, language: labLanguage, inputs: labInputs, parameters: labProgram.parameters, analysisId: uuid.optional(), operationId: uuid.optional(), result: z.strictObject({artifactId: uuid, versionId: uuid, row: z.number().int().positive().optional(), column: z.string().max(300).optional()}).optional() }), ['code','request','parameters']),
  'workbench.codelab.open': read(W, z.strictObject({ sessionId, operationId: ref })),
  'workbench.codelab.library': read(W, z.strictObject({ sessionId })),
  'workbench.codelab.load': read(W, z.strictObject({ sessionId, id: ref })),
  'workbench.codelab.export': signed(W, z.strictObject({ sessionId, operationId: ref, outputs: z.array(ref).max(20).optional() })),
  'workbench.codelab.table': read(W, z.strictObject({ sessionId, artifactId: ref, versionId: ref, query: z.string().max(1000).optional(), sort: z.string().max(200).optional(), direction: z.enum(['asc', 'desc']).optional(), offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(200).optional() })),
  'workbench.codelab.exportRows': signed(W, z.strictObject({ sessionId, artifactId: ref, versionId: ref, query: z.string().max(1000).optional(), sort: z.string().max(200).optional(), direction: z.enum(['asc', 'desc']).optional(), rows: z.array(z.number().int().positive()).max(500).optional(), spreadsheetSafe: z.boolean().optional() })),
  'workbench.codelab.remove': mutation(W, z.strictObject({ sessionId, id: ref })),
  'workbench.codelab.save': signed(W, z.strictObject({ sessionId, operationId: ref, name: z.string().min(1).max(120) })),
  'workbench.codelab.run': signed(W, z.strictObject({ ...labProgram, purpose: z.string().max(300).optional(), notify: z.boolean().optional(), reuseSteps: z.boolean().optional(), timeoutSeconds: z.number().int().min(1).max(600).optional() }), ['code','steps','parameters']),
  'workbench.operations.history': read(W, z.strictObject({ sessionId, project: ref.optional(), limit: z.number().int().min(1).max(100).optional(), since: z.number().int().nonnegative().optional(), until: z.number().int().nonnegative().optional(), query: z.string().max(500).optional(), kind: z.string().max(80).optional(), state: z.string().max(80).optional(), before: z.string().max(200).optional() })),
  'workbench.operations.compare': read(W, z.strictObject({ sessionId, left: ref, right: ref, key: z.union([z.string().max(1000), z.array(z.string().max(200)).max(20)]).optional(), mode: z.enum(['position']).optional() })),
  'workbench.commands.run': signed(W, z.strictObject({ sessionId, rootId: ref, argv: z.array(z.string().max(4096)).min(1).max(200), cwd: relPath.optional(), network: z.boolean().optional(), timeoutSeconds: z.number().int().min(1).max(3600).optional() })),
  'workbench.images.connections': read(W, z.strictObject({})),
  'workbench.images.capabilities': read(W, z.strictObject({ connectionId: ref, workflowId: ref.optional() })),
  'workbench.images.preview': read(W, z.strictObject({ sessionId, connectionId: ref, workflowId: ref.optional(), request: bounded(64_000) })),
  'workbench.images.generate': signed(W, z.strictObject({ sessionId, connectionId: ref, workflowId: ref.optional(), request: bounded(64_000), acknowledgeBilling: z.boolean().optional() })),
  'workbench.images.transform': signed(W, z.strictObject({ sessionId, artifactId: ref, versionId: ref.optional(), steps: z.array(bounded(2000)).min(1).max(20) })),
  'workbench.images.saveEdit': signed(W, z.strictObject({ sessionId, artifactId: ref, versionId: ref.optional(), layer: z.string().max(900_000).optional(), layerTransferId: uuid.optional(), recipe: z.string().max(200_000).optional() }).refine(p => !!p.layer !== !!p.layerTransferId, 'Send the edit layer inline or as an upload')),
  'workbench.images.mask': signed(W, z.strictObject({ sessionId, artifactId: ref, versionId: ref.optional(), mask: z.string().max(900_000).optional(), maskTransferId: uuid.optional() }).refine(p => !!p.mask !== !!p.maskTransferId, 'Send the mask inline or as an upload')),
  'workbench.images.sketch': signed(W, z.strictObject({ sessionId, width: z.number().int().min(16).max(4096), height: z.number().int().min(16).max(4096), background: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional() })),
  'workbench.images.contactSheet': signed(W, z.strictObject({ sessionId, items: z.array(z.strictObject({ artifactId: ref, versionId: ref })).min(1).max(16) })),
  'workbench.images.inspect': read(W, z.strictObject({ sessionId, artifactId: ref, versionId: ref.optional() })),
  'workbench.codelab.session': read(W, z.strictObject({ sessionId })),
  'workbench.codelab.sessionStart': signed(W, z.strictObject({ sessionId, inputs: labInputs.optional() })),
  'workbench.codelab.sessionRun': signed(W, z.strictObject({ sessionId, code: z.string().min(1).max(65536), inputs: labInputs.optional(), purpose: z.string().max(300).optional(), timeoutSeconds: z.number().int().min(1).max(600).optional() })),
  'workbench.codelab.sessionInterrupt': mutation(W, z.strictObject({ sessionId })),
  'workbench.codelab.sessionClear': mutation(W, z.strictObject({ sessionId })),
  'workbench.codelab.sessionRestart': signed(W, z.strictObject({ sessionId })),
  'workbench.codelab.sessionStop': mutation(W, z.strictObject({ sessionId })),
  'workbench.codelab.sessionNotebook': read(W, z.strictObject({ sessionId })),
  'workbench.references.pins': read(W, z.strictObject({ sessionId })),
  'workbench.references.keep': signed(W, z.strictObject({ sessionId, ref: bounded(2000), scope: z.enum(['session', 'project']).optional() })),
  'workbench.references.unkeep': mutation(W, z.strictObject({ sessionId, id: uuid })),
  'workbench.images.ocr': read(W, z.strictObject({ sessionId, artifactId: ref, versionId: ref.optional(), region: bounded(200).optional() })),
  'workbench.images.analyze': signed(W, z.strictObject({ sessionId, artifactId: ref, versionId: ref.optional(), question: z.string().max(2000).optional(), region: bounded(200).optional() })),
  'workbench.references.search': read(W, z.strictObject({ sessionId, query: z.string().max(200) })),
  'workbench.references.preview': read(W, z.strictObject({ sessionId, references: z.array(bounded(2000)).max(20), text: z.string().max(2000).optional() })),
  'workbench.shelf': read(W, z.strictObject({ sessionId })),

  // Transfers: verified, resumable bytes between the phone and the desktop's artifact store.
  'transfers.download': read(T, z.strictObject({ sessionId, artifactId: ref, versionId: ref.optional(), variant: z.enum(['original', 'preview']).default('original') })),
  'transfers.read': read(T, z.strictObject({ transferId: uuid, offset: z.number().int().min(0), length: z.number().int().min(1).max(256 * 1024) })),
  'transfers.upload': signed(T, z.strictObject({ sessionId, name: z.string().min(1).max(200), mime: z.string().min(3).max(100), size: z.number().int().min(1).max(100 * 1024 * 1024), sha256: z.string().regex(/^[a-f0-9]{64}$/), purpose: z.enum(['artifact', 'layer', 'mask']).default('artifact') })),
  'transfers.status': read(T, z.strictObject({ transferId: uuid })),
  'transfers.commit': mutation(T, z.strictObject({ transferId: uuid, destinations: destinations.optional() })),
  'transfers.abort': mutation(T, z.strictObject({ transferId: uuid })),

  // Owner administration: settings, connections, keys, skills, setups, collections, usage, health.
  'owner.settings.get': read(S, z.strictObject({})),
  'owner.settings.patch': signed(S, z.strictObject({ expectedRevision: revision, family: z.enum(Object.keys(settingsFamilies) as [SettingsFamily, ...SettingsFamily[]]), values: z.record(z.string(), z.unknown()).refine(value => JSON.stringify(value).length <= 200_000, 'Settings are too large') })),
  'owner.connections.list': read(S, z.strictObject({})),
  'owner.connections.save': signed(S, bounded(20_000)),
  'owner.connections.remove': signed(S, z.strictObject({ id: ref })),
  'owner.connections.check': signed(S, z.strictObject({ connectionId: ref.optional(), provider: ref.optional(), model: z.string().max(512).optional(), tests: z.array(z.enum(connectionTests)).max(connectionTests.length).optional(), paid: z.boolean().optional() })),
  'owner.connections.uses': read(S, z.strictObject({ id: ref })),
  'owner.connections.modelEndpoints': read(S, z.strictObject({ connectionId: ref.optional(), model: z.string().min(3).max(200) })),
  'owner.connections.reassign': signed(S, z.strictObject({ id: ref, to: ref, reviewed: z.literal(true) })),
  'owner.connections.models': read(S, z.strictObject({ id: ref, operation: z.enum(catalogOperations).optional() })),
  'owner.credentials.set': signed(S, z.strictObject({ provider: z.enum([...apiProviders, ...serviceCredentialIds]), connectionId: ref.optional(), key: z.string().max(4096).nullable() }), ['key']),
  'owner.extensions.status': read(S, z.strictObject({})),
  'owner.extensions.restart': mutation(S, z.strictObject({ id: ref })),
  'owner.extensions.secret': signed(S, z.strictObject({ id: ref, name: z.string().min(1).max(100), value: z.string().max(8192).nullable() }), ['value']),
  'owner.extensions.resources': read(S, z.strictObject({ id: ref, cursor: z.string().max(4096).optional() })),
  'owner.extensions.prompts': read(S, z.strictObject({ id: ref })),
  'owner.extensions.oauthStart': signed(S, z.strictObject({ id: ref, clientId: z.string().min(1).max(300).optional(), clientSecret: z.string().max(1000).optional() }), ['clientSecret']),
  'owner.extensions.oauthComplete': mutation(S, z.strictObject({ state: z.string().min(16).max(200), code: z.string().min(1).max(4096).optional(), error: z.string().max(200).optional() })),
  'owner.extensions.oauthSignOut': signed(S, z.strictObject({ id: ref })),
  'owner.extensions.importPreview': read(S, z.strictObject({ text: z.string().min(2).max(256 * 1024) })),
  'owner.extensions.importApply': signed(S, z.strictObject({ token: uuid, names: z.array(z.string().min(1).max(40)).min(1).max(32) })),
  'owner.extensions.writes': read(S, z.strictObject({})),
  'owner.extensions.resolveWrite': signed(S, z.strictObject({ id: uuid, outcome: z.enum(['done', 'not-done']) })),
  'owner.collections.addUrl': signed(S, z.strictObject({ id: ref, url: z.string().min(8).max(2000).startsWith('http') })),
  'owner.collections.addArtifact': signed(S, z.strictObject({ id: ref, sessionId, artifactId: ref, versionId: ref.optional() })),
  'owner.collections.setWatch': mutation(S, z.strictObject({ id: ref, watch: z.boolean() })),
  'owner.tables.preview': read(S, z.strictObject({ sessionId, artifactId: ref.optional(), versionId: ref.optional(), rootId: ref.optional(), path: relPath.optional() })),
  'owner.specialists.list': read(S, z.strictObject({})),
  'owner.specialists.save': signed(S, z.strictObject({ specialist: bounded(8000), expectedRevision: revision.optional() })),
  'owner.specialists.delete': signed(S, z.strictObject({ id: ref })),
  'owner.specialists.setConcurrency': signed(S, z.strictObject({ concurrency: z.number().int().min(1).max(4) })),
  'owner.setups.list': read(S, z.strictObject({})),
  'owner.setups.save': signed(S, z.strictObject({ setup: bounded(20_000), expectedRevision: revision.optional() })),
  'owner.setups.delete': signed(S, z.strictObject({ id: ref })),
  'owner.setups.preview': read(S, z.strictObject({ setupId: ref, sessionId })),
  'owner.setups.apply': signed(S, z.strictObject({ token: uuid })),
  'owner.setups.start': signed(S, z.strictObject({ setupId: ref, expectedSetupRevision: revision.optional(), cwd: absPath, provider: z.enum(providerIds).optional(), model: z.string().min(1).max(512).optional() })),
  'owner.workspace.history': read(S, z.strictObject({ project: absPath.optional(), before: z.number().int().optional(), limit: z.number().int().min(1).max(200).optional() })),
  'owner.workspace.historyErase': signed(S, z.strictObject({ project: absPath.optional(), all: z.literal(true).optional() }).refine(p => !!p.project || p.all === true, 'Choose what to erase')),
  'owner.customTools.credential': signed(S, z.strictObject({ id: ref, value: z.string().max(8192).nullable() }), ['value']),
  'owner.recipes.list': read(S, z.strictObject({})),
  'owner.recipes.prepare': read(S, z.strictObject({ sessionId, recipeId: ref, version: z.number().int().min(1).optional(), inputs: bounded(20_000).optional() })),
  'owner.recipes.createDraft': signed(S, z.strictObject({ previewToken: z.string().min(1).max(200), reviewed: z.literal(true) })),
  'owner.results.list': read(S, z.strictObject({ sessionId: sessionId.optional(), limit: z.number().int().min(1).max(200).optional() })),
  'owner.results.verify': signed(S, z.strictObject({ sessionId, resultId: z.string().min(1).max(200), scriptId: ref, expectedScript: bounded(20_000), reviewed: z.literal(true) })),
  'owner.collections.list': read(S, z.strictObject({ sessionId: sessionId.optional() })),
  'owner.collections.create': signed(S, z.strictObject({ name: z.string().min(1).max(100), grounding: z.enum(['strict', 'balanced', 'exploratory']).optional(), allowCloud: z.boolean().optional() })),
  'owner.collections.addSource': signed(S, z.strictObject({ id: ref, expectedRevision: revision, path: absPath })),
  'owner.collections.removeSource': signed(S, z.strictObject({ id: ref, expectedRevision: revision, path: absPath })),
  'owner.collections.bind': signed(S, z.strictObject({ id: ref, target: z.enum(['global', 'project', 'session']), sessionId: sessionId.optional(), bound: z.boolean() })),
  'owner.collections.index': signed(S, z.strictObject({ id: ref, rebuild: z.boolean().optional() })),
  'owner.sessions.tasks': read(S, z.strictObject({ sessionId })),
  'owner.sessions.workOn': signed(S, z.strictObject({ sessionId, taskId: uuid.nullable() })),
  'owner.collections.update': signed(S, z.strictObject({ id: ref, expectedRevision: revision, name: z.string().min(1).max(80).optional(), grounding: z.enum(['strict', 'balanced', 'exploratory']).optional(), allowCloud: z.boolean().optional(), code: z.boolean().optional(), rerank: z.boolean().optional() })),
  'owner.collections.search': read(S, z.strictObject({ id: ref, query: z.string().min(2).max(1000) })),
  'owner.collections.cancel': mutation(S, z.strictObject({})),
  'owner.collections.delete': signed(S, z.strictObject({ id: ref, expectedRevision: revision, confirmed: z.literal(true) })),
  'owner.projects.list': read(S, z.strictObject({})),
  'owner.projects.save': signed(S, bounded(20_000)),
  'owner.models.local': read(S, z.strictObject({})),
  'owner.models.pull': signed(S, z.strictObject({ model: z.string().min(1).max(200) })),
  'owner.models.delete': signed(S, z.strictObject({ model: z.string().min(1).max(200), confirmed: z.literal(true) })),
  'owner.models.cancelPull': mutation(S, z.strictObject({})),
  'owner.jobs.list': read(S, z.strictObject({})),
  'owner.jobs.cancel': mutation(S, z.strictObject({ id: ref })),
  'owner.usage.summary': read(S, z.strictObject({ days: z.number().int().min(1).max(366).optional(), sessionId: sessionId.optional() })),
  'owner.usage.setPolicy': signed(S, z.strictObject({ expectedRevision: revision, currency: z.string().regex(/^[A-Z]{3}$/).optional(), monthlyLimit: z.number().min(0).max(1e7).nullable().optional(), warnAt: z.number().min(0).max(1e7).nullable().optional(),
    prices: z.record(z.string().max(220), z.strictObject({ input: z.number().min(0).max(1e6), output: z.number().min(0).max(1e6), image: z.number().min(0).max(1e4).optional() })).optional() })),
  'owner.skills.list': read(S, z.strictObject({})),
  'owner.skills.review': read(S, z.strictObject({ versionId: uuid })),
  'owner.skills.importRepository': signed(S, z.strictObject({ url: z.string().min(8).max(500).startsWith('https://'), ref: z.string().max(100).optional() })),
  'owner.skills.importPath': signed(S, z.strictObject({ path: absPath })),
  'owner.skills.importArtifact': signed(S, z.strictObject({ sessionId, artifactId: ref, versionId: ref.optional() })),
  'owner.skills.enable': signed(S, z.strictObject({ versionId: uuid, invocation: z.enum(['explicit', 'automatic']).optional(), scope: z.enum(['personal', 'project']).optional(), project: absPath.optional(), expectedRevision: revision })),
  'owner.skills.disable': mutation(S, z.strictObject({ versionId: uuid })),
  'owner.skills.remove': signed(S, z.strictObject({ skillId: z.string().min(1).max(80) })),
  'owner.providerInference.run': signed(P, z.strictObject({sessionId,expectedSessionRevision:revision,expectedProjectRevision:revision,connectionId:ref,connectionRevision:z.number().int().positive(),task:z.enum(huggingFaceTasks),model:z.string().min(1).max(512),
    inputs:z.union([z.strictObject({kind:z.literal('text'),value:z.union([z.string().min(1).max(4*1024*1024),z.array(z.string().max(32768)).min(1).max(256),bounded(4*1024*1024)])}),z.strictObject({kind:z.literal('artifacts'),items:z.array(z.strictObject({artifactId:uuid,versionId:uuid.optional()})).min(1).max(8)})]),
    parameters:bounded(65536).optional(),pooling:z.enum(['none','mean','cls']).optional(),normalize:z.boolean().optional(),outputName:z.string().min(1).max(200).optional()})),
  'owner.providerInference.mistralOcr': signed(P, z.strictObject({sessionId,expectedSessionRevision:revision,expectedProjectRevision:revision,connectionId:ref,connectionRevision:z.number().int().positive(),source:z.strictObject({artifactId:uuid,versionId:uuid.optional()}),model:z.string().min(1).max(256).optional(),
    pages:z.union([z.array(z.number().int().nonnegative()).max(1000),z.string().regex(/^[0-9,-]{1,4096}$/)]).optional(),tableFormat:z.enum(['markdown','html']).optional(),includeImages:z.boolean().optional(),includeBlocks:z.boolean().optional(),extractHeader:z.boolean().optional(),extractFooter:z.boolean().optional(),confidence:z.enum(['word','page','block']).optional(),outputName:z.string().min(1).max(200).optional()})),
  'owner.providerBridge.status': read(B, z.strictObject({connectionId:ref})),
  'owner.providerBridge.stop': mutation(B, z.strictObject({connectionId:ref})),
  'owner.providerBridge.chat': signed(B, z.strictObject({sessionId,expectedSessionRevision:revision,expectedProjectRevision:revision,connectionId:ref,connectionRevision:z.number().int().positive(),model:z.string().min(1).max(512),
    messages:z.array(z.strictObject({role:z.enum(['system','user','assistant','tool']),content:z.string().max(1024*1024),name:z.string().max(128).optional(),toolCallId:z.string().max(256).optional()})).min(1).max(512),
    temperature:z.number().min(0).max(2).optional(),maxOutputTokens:z.number().int().min(1).max(1_000_000).optional(),responseFormat:z.enum(['text','json']).optional()})),
  'owner.providerBridge.embeddings': signed(B, z.strictObject({sessionId,expectedSessionRevision:revision,expectedProjectRevision:revision,connectionId:ref,connectionRevision:z.number().int().positive(),model:z.string().min(1).max(512),
    input:z.array(z.string().max(1024*1024)).min(1).max(256),dimensions:z.number().int().min(1).max(16384).optional()})),
  'owner.originalFiles.upload': signed(W, uploadOriginal),
  'owner.originalFiles.remove': signed(W, lookupOriginal),
  'owner.originalFiles.list': read(W, z.strictObject({ sessionId })),

  // View desktop: deliberate, visible on the desktop, still frames; input only where this computer allows it.
  'view.start': signed(O, z.strictObject({ output: z.string().max(64).optional() })),
  'view.frame': read(O, z.strictObject({ viewId: uuid, maxWidth: z.number().int().min(320).max(2560).optional() })),
  'view.input': stream(O, z.strictObject({ viewId: uuid, kind: z.enum(['click', 'move', 'type', 'key']), x: z.number().min(0).max(1).optional(), y: z.number().min(0).max(1).optional(), text: z.string().max(2000).optional(), key: z.string().max(20).optional(), frameRevision: z.number().int().min(0).optional() })),
  'view.stop': mutation(O, z.strictObject({ viewId: uuid })),
  'owner.health': read(S, z.strictObject({})),
  'owner.backup.status': read(S, z.strictObject({})),
  'owner.backup.create': signed(S, z.strictObject({ includeMemory: z.boolean().optional() })),

  // Terminals: broker-owned PTY sessions on this computer (broker/terminal/service.ts).
  'terminal.profiles': read(X, z.strictObject({})),
  'terminal.create': signed(X, z.strictObject({ shell: z.enum(['bash', 'fish', 'zsh', 'sh', 'default']).default('default'), cwd: absPath.optional(), sessionId: sessionId.optional(), title: z.string().max(80).optional(), rows: z.number().int().min(4).max(300).default(32), cols: z.number().int().min(10).max(500).default(80) })),
  'terminal.list': read(X, z.strictObject({})),
  'terminal.get': read(X, z.strictObject({ terminalId: uuid })),
  'terminal.attach': read(X, z.strictObject({ terminalId: uuid })),
  'terminal.acquireControl': signed(X, z.strictObject({ terminalId: uuid, expectedControllerRevision: revision, rows: z.number().int().min(4).max(300).optional(), cols: z.number().int().min(10).max(500).optional() })),
  'terminal.input': stream(X, z.strictObject({ terminalId: uuid, leaseId: uuid, epoch: z.number().int().min(0), sequence: z.number().int().min(1), events: z.array(terminalEvent).min(1).max(64) })),
  'terminal.inputStatus': read(X, z.strictObject({ terminalId: uuid, leaseId: uuid, epoch: z.number().int().min(0) })),
  'terminal.resize': stream(X, z.strictObject({ terminalId: uuid, leaseId: uuid, rows: z.number().int().min(4).max(300), cols: z.number().int().min(10).max(500) })),
  'terminal.interrupt': mutation(X, z.strictObject({ terminalId: uuid })),
  'terminal.detach': mutation(X, z.strictObject({ terminalId: uuid })),
  'terminal.release': mutation(X, z.strictObject({ terminalId: uuid })),
  'terminal.forget': mutation(X, z.strictObject({ terminalId: uuid })),
  'terminal.close': mutation(X, z.strictObject({ terminalId: uuid })),
  'terminal.history': read(X, z.strictObject({ terminalId: uuid, before: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(1000).default(200) })),
};
