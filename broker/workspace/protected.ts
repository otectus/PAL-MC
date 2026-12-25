/**
 * Minecraft saves and live game folders inside ordinary workspace folders. PAL never creates, edits, moves,
 * trashes, exports or restores anything inside a world, nor moves or trashes a folder that holds one: worlds are
 * recognized by their own marker files, wherever they are kept. A live instance or server folder can be changed,
 * but only by a change set of its own that the user reviews; a standing edit permission never covers it.
 */
import { lstat, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { WorkspaceError } from './fsclient.ts';

const present = (path: string) => lstat(path).then(() => true, () => false);
/** level.dat marks every Java edition world; level.dat_old remains when an interrupted save removed it. */
export const worldMarkers = ['level.dat', 'level.dat_old'];
export async function isWorld(directory: string) {
  for (const marker of worldMarkers) if (await present(join(directory, marker))) return true;
  return await present(join(directory, 'session.lock')) && (await present(join(directory, 'region')) || await present(join(directory, 'playerdata')));
}
/** The world a path is in (or is), looking at every folder above it; '' when there is none. */
export async function enclosingWorld(path: string) {
  for (let current = path; ; current = dirname(current)) {
    if (await isWorld(current)) return current;
    if (dirname(current) === current) return '';
  }
}
/** Whether a reviewed folder listing contains a world at any depth. */
export const manifestHoldsWorld = (entries: { path: string; type: string }[]) => entries.some(entry => entry.type === 'file' && worldMarkers.includes(entry.path.split('/').at(-1)!));
const instanceMarkers = ['options.txt', 'server.properties', 'logs', 'usercache.json', 'instance.cfg', 'mmc-pack.json', 'minecraftinstance.json'];
/** The live game or server folder a path is in, or ''. A mod project keeps its sources elsewhere, so `mods` alone is not enough. */
export async function enclosingInstance(path: string) {
  for (let current = path; ; current = dirname(current)) {
    const names = await readdir(current).then(list => new Set(list), () => new Set<string>());
    if (names.has('mods') && instanceMarkers.some(marker => names.has(marker))) return current;
    if (dirname(current) === current) return '';
  }
}
export const worldRefusal = (what: string) => new WorkspaceError('protected-world', `${what} belongs to a Minecraft world. PAL never changes, moves or deletes worlds or folders that hold them; do this yourself after making a backup.`);
