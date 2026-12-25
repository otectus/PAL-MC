/**
 * What the worker can compute. The broker decides who may ask and hands over approved scopes; an operation
 * opens nothing else. Every root is closed when the operation ends, however it ends.
 */
import { detectIn } from './detect.ts';
import type { JarIndex } from './index.ts';
import { inspectJarHandle } from './jars.ts';
import { checkParity, type ParityInput } from './parity.ts';
import { ConfinedRoot, ReadBudget, type ReadScope } from './reader.ts';
import { resolveResource } from './resources.ts';
import type { JarModMetadata } from './types.ts';

export type Context = { index: JarIndex; signal: AbortSignal; budget: ReadBudget; open(scope: ReadScope): Promise<ConfinedRoot> };
export type CachedJarRecord = { meta: JarModMetadata; resourceEntries: string[]; cached: boolean };

const later = <I, R>(load: () => Promise<(context: Context, input: I) => Promise<R>>) => async (context: Context, input: I): Promise<R> => await (await load())(context, input);

export const operations = {
  detect: async (context: Context, input: { target: ReadScope }) => await detectIn(await context.open(input.target), context.signal),
  scan: async ({ index, signal, open }: Context, input: { target: ReadScope; includeEntries?: boolean }) => {
    const scan = await index.scan(await open(input.target), '', signal);
    return { jars: scan.jars.map((jar): CachedJarRecord => ({ meta: jar.meta, resourceEntries: input.includeEntries ? index.names(jar.meta.path) : [], cached: jar.cached })), cacheHits: scan.cacheHits, cacheMisses: scan.cacheMisses, coverage: scan.coverage.value };
  },
  jar: async ({ signal, open }: Context, input: { target: ReadScope; includeEntries?: boolean }): Promise<CachedJarRecord> => {
    const root = await open(input.target), read = await root.stable('', (handle, identity) => inspectJarHandle(handle, identity, root.path, signal), signal);
    return { meta: read.value.meta, resourceEntries: input.includeEntries ? read.value.entries : [], cached: false };
  },
  parity: async ({ index, signal, open }: Context, input: { mod: ReadScope; pack: ReadScope } & ParityInput) => await checkParity(index, await open(input.mod), await open(input.pack), input, signal),
  resource: async ({ index, signal, open }: Context, input: { target: ReadScope; mod?: ReadScope; resourceId: string; domain?: 'assets' | 'data'; gameRoot?: string }) => await resolveResource(index, await open(input.target), input.mod ? await open(input.mod) : null, input, signal),
  gradleWrapper: async ({ signal, open }: Context, input: { mod: ReadScope }) => await (await import('./gradle.ts')).readWrapper(await open(input.mod), signal),
  // The deeper analyses are loaded when they are first asked for, so a build comparison does not pay for all of them.
  moduleMap: later(async () => (await import('./dependencies.ts')).moduleMap),
  linkageReview: later(async () => (await import('./linkage.ts')).linkageReview),
  portReview: later(async () => (await import('./port-drift.ts')).portReview),
  gradlePlan: later(async () => (await import('./gradle.ts')).gradlePlan),
  stageProject: later(async () => (await import('./gradle.ts')).stageProject),
  digestProject: later(async () => (await import('./gradle.ts')).digestProject),
  collectBuild: later(async () => (await import('./gradle.ts')).collectBuild),
  contentReview: later(async () => (await import('./content/review.ts')).contentReview),
  traceContent: later(async () => (await import('./content/review.ts')).traceContent),
  triageRun: later(async () => (await import('./diagnostics/triage.ts')).triageRun),
  compareProfiles: later(async () => (await import('./diagnostics/spark.ts')).compareProfiles),
  releaseReview: later(async () => (await import('./release/manifest.ts')).releaseReview),
  sourceExcerpt: later(async () => (await import('./excerpt.ts')).sourceExcerpt),
};
export type Operations = typeof operations;
export type OperationName = keyof Operations;
export type OperationInput<K extends OperationName> = Parameters<Operations[K]>[1];
export type OperationResult<K extends OperationName> = Awaited<ReturnType<Operations[K]>>;

/** Every location an operation's input names, for matching running work against a purge. */
export function scopesIn(input: unknown): ReadScope[] {
  if (!input || typeof input !== 'object') return [];
  if (Array.isArray(input)) return input.flatMap(scopesIn);
  const value = input as Record<string, unknown>;
  if (typeof value.path === 'string' && typeof value.dev === 'string' && typeof value.ino === 'string' && Array.isArray(value.exclude)) return [value as unknown as ReadScope];
  return Object.values(value).flatMap(item => item && typeof item === 'object' ? scopesIn(item) : []);
}
/** Says in a report that files were kept from it, wherever that report keeps such remarks. */
function leftOut(result: any, roots: ConfinedRoot[]) {
  const count = roots.reduce((sum, root) => sum + root.leftOut, 0), notes = Array.isArray(result?.limitations) ? result.limitations : Array.isArray(result?.notes) ? result.notes : null;
  if (count && notes) notes.push(`${count} ${count === 1 ? 'file or folder was' : 'files or folders were'} left out by .palignore, so this answer does not cover ${count === 1 ? 'it' : 'them'}.`);
  return result;
}
export async function runOperation(index: JarIndex, name: string, input: unknown, signal: AbortSignal): Promise<unknown> {
  if (!Object.hasOwn(operations, name)) throw new Error('Unknown Minecraft operation');
  const roots: ConfinedRoot[] = [], budget = new ReadBudget(4 * 1024 * 1024 * 1024, 400_000);
  const context: Context = { index, signal, budget, open: async scope => { const root = await ConfinedRoot.open(scope, budget); roots.push(root); return root; } };
  try { signal.throwIfAborted(); const result = await (operations as any)[name](context, input); signal.throwIfAborted(); return leftOut(result, roots); }
  finally { await Promise.all(roots.map(root => root.close())); }
}
