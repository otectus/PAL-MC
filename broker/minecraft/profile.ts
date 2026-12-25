/**
 * The optional modding profile at `<state>/minecraft-profile.json`: a name, usual versions and preferences.
 *
 * A save can never leave a file the reader would refuse: the exact bytes are checked against the reader's own limit
 * and schema before they replace anything, the last good profile is kept beside it, and a save that did not see the
 * newest version is refused. A file PAL cannot read is never overwritten by accident; the user chooses what happens.
 */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { writeDurable } from '../durable.ts';
import { privateDir } from '../paths.ts';
import { minecraftProfileSchema, type MinecraftProfile } from './types.ts';

export const profileLimitBytes = 256 * 1024;
export const profileFilePath = (stateDir: string) => join(stateDir, 'minecraft-profile.json');
const previousPath = (stateDir: string) => join(stateDir, 'minecraft-profile.previous.json');
export type ProfileRecovery = 'previous' | 'replace';
export type ProfileState = {
  profile: MinecraftProfile | null; path: string;
  /** Names the exact saved bytes; a save says which one it started from. 'none' before the first save. */
  revision: string;
  warning?: string;
  /** The file exists but cannot be used. It stays as it is until the user chooses a recovery. */
  unreadable?: true; previousAvailable?: boolean;
};
const conflict = () => Object.assign(new Error('The Minecraft profile changed on another device. Reload it and make the change again.'), { code: 'REVISION_CONFLICT' });
const revisionOf = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex').slice(0, 32);

/** At most one byte more than the limit is ever read, so a huge file costs nothing. */
async function readBounded(path: string): Promise<Buffer | null> {
  let file; try { file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (error: any) { if (error?.code === 'ENOENT') return null; throw error; }
  try {
    if (!(await file.stat()).isFile()) throw new Error('it is not a regular file');
    const buffer = Buffer.alloc(profileLimitBytes + 1); let length = 0;
    for (;;) { const { bytesRead } = await file.read(buffer, length, buffer.length - length, length); if (!bytesRead) break; length += bytesRead; if (length === buffer.length) break; }
    return buffer.subarray(0, length);
  } finally { await file.close(); }
}
function decode(bytes: Buffer): MinecraftProfile {
  if (bytes.length > profileLimitBytes) throw new Error('it is larger than 256 KiB');
  let value: any; try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { throw new Error('it is not valid JSON'); }
  if (Number.isInteger(value?.schema) && value.schema > 1) throw new Error('a newer version of PAL wrote it');
  const parsed = minecraftProfileSchema.safeParse(value);
  if (!parsed.success) throw new Error(parsed.error.issues.slice(0, 3).map(issue => `${issue.path.join('.') || 'profile'}: ${issue.message}`).join('; '));
  return parsed.data;
}
export async function loadMinecraftProfile(stateDir: string): Promise<ProfileState> {
  const path = profileFilePath(stateDir); let bytes: Buffer | null;
  const previous = async () => { try { const saved = await readBounded(previousPath(stateDir)); return !!saved && !!decode(saved); } catch { return false; } };
  try { bytes = await readBounded(path); } catch (error: any) { return { profile: null, path, revision: 'unreadable', unreadable: true, warning: `minecraft-profile.json could not be read and was not used: ${String(error?.message || error)}`, previousAvailable: await previous() }; }
  if (!bytes) return { profile: null, path, revision: 'none' };
  const revision = revisionOf(bytes);
  try { return { profile: decode(bytes), path, revision }; }
  catch (error: any) { return { profile: null, path, revision, unreadable: true, warning: `minecraft-profile.json was not used and was left as it is: ${error.message}`, previousAvailable: await previous() }; }
}

const queues = new Map<string, Promise<unknown>>();
function serialized<T>(stateDir: string, action: () => Promise<T>): Promise<T> {
  const run = (queues.get(stateDir) || Promise.resolve()).then(action, action), settled = run.catch(() => {});
  queues.set(stateDir, settled); void settled.then(() => { if (queues.get(stateDir) === settled) queues.delete(stateDir); });
  return run;
}
/** Replaces the profile with what `next` makes of the current one, if the caller saw the current one. */
async function replace(stateDir: string, options: { expectedRevision?: string; recover?: ProfileRecovery }, next: (current: MinecraftProfile | null) => unknown): Promise<ProfileState & { profile: MinecraftProfile }> {
  return await serialized(stateDir, async () => {
    privateDir(stateDir);
    const path = profileFilePath(stateDir), current = await loadMinecraftProfile(stateDir);
    if (options.expectedRevision !== undefined && options.expectedRevision !== current.revision) throw conflict();
    let base = current.profile;
    if (current.unreadable) {
      if (!options.recover) throw Object.assign(new Error(`${current.warning} Choose whether to go back to the last good profile or start a new one; PAL keeps a copy of this file either way.`), { code: 'PROFILE_UNREADABLE' });
      if (options.recover === 'previous') { const saved = await readBounded(previousPath(stateDir)); if (!saved) throw new Error('There is no earlier profile to go back to'); base = decode(saved); }
    }
    const profile = minecraftProfileSchema.parse(next(base)), bytes = Buffer.from(`${JSON.stringify(profile, null, 2)}\n`);
    if (bytes.length > profileLimitBytes) throw Object.assign(new Error(`This profile would be ${Math.ceil(bytes.length / 1024)} KiB; it can be up to ${profileLimitBytes / 1024} KiB. Nothing was saved.`), { code: 'PROFILE_TOO_LARGE' });
    if (current.unreadable) {
      const damaged = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
      // The bytes are kept even when only their size is the problem, up to a sensible bound.
      if (damaged) try { const info = await damaged.stat(); if (info.isFile() && info.size <= 64 * 1024 * 1024) await writeDurable(join(stateDir, `minecraft-profile.unreadable-${Date.now()}.json`), await damaged.readFile()); else throw new Error('The unreadable profile is too large to keep a copy of. Move it away yourself, then save again.'); } finally { await damaged.close(); }
    } else if (current.profile) await writeDurable(previousPath(stateDir), `${JSON.stringify(current.profile, null, 2)}\n`);
    // An editor may have changed the file by hand while this save was being prepared.
    await writeDurable(path, bytes, { beforeReplace: async () => { if ((await loadMinecraftProfile(stateDir)).revision !== current.revision) throw conflict(); } });
    return { profile, path, revision: revisionOf(bytes) };
  });
}
/** Settings an older client cannot show. Leaving them out of a whole-profile save never means deleting them. */
const advanced = ['conventions', 'aliases', 'firstPartyAuthors', 'copyConventions', 'optionalToolAdapters'] as const;
export async function saveMinecraftProfile(stateDir: string, input: unknown, options: { expectedRevision?: string; recover?: ProfileRecovery; keepOmitted?: boolean } = {}) {
  const wanted = minecraftProfileSchema.parse(input);
  return await replace(stateDir, options, current => options.keepOmitted && current ? { ...Object.fromEntries(advanced.filter(key => wanted[key] === undefined && current[key] !== undefined).map(key => [key, current[key]])), ...wanted } : wanted);
}
/** Changes the named fields and clears the listed ones; every other field stays exactly as it was. */
export async function patchMinecraftProfile(stateDir: string, input: { set?: Record<string, unknown>; clear?: string[]; expectedRevision?: string; recover?: ProfileRecovery }) {
  const set = input.set || {}, clear = input.clear || [], known = Object.keys(minecraftProfileSchema.shape).filter(key => key !== 'schema');
  for (const key of [...Object.keys(set), ...clear]) if (!known.includes(key)) throw new Error(`Unknown profile field: ${key}`);
  if (clear.some(key => key in set)) throw new Error('A profile field is either changed or cleared, not both');
  return await replace(stateDir, input, current => { const next: Record<string, unknown> = { ...(current || {}), ...set, schema: 1 }; for (const key of clear) delete next[key]; return next; });
}
/** What each saved field does today, so no client presents a note as a setting PAL acts on. */
export const profileFieldEffects: Record<Exclude<keyof MinecraftProfile, 'schema'>, 'used' | 'note'> = {
  label: 'note', defaultMcVersion: 'used', defaultLoader: 'used', defaultPackRoot: 'used', notes: 'note', conventions: 'note', aliases: 'used',
  firstPartyAuthors: 'used', thirdPartyReadOnlyGuard: 'used', copyConventions: 'note', optionalToolAdapters: 'note',
};
