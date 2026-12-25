/**
 * Locks for PAL's own file changes, on physical locations rather than workspace folder IDs. Two paths conflict
 * when they are the same place or one contains the other, however each was reached: another conversation's root,
 * a nested root, a symbolic link in the root's own location or a bind mount. Every path a change set touches is
 * taken at once and waiters are served in order, so two change sets can neither deadlock nor overtake a conflict.
 * Editors and programs outside PAL do not take these locks; the helper's content checks cover those.
 */
import { realpath, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

/** Every existing ancestor directory's identity, with the path below it. */
type Place = Map<string, string>;
type Claim = { places: Place[]; start: () => void; started: boolean };
async function placeOf(path: string): Promise<Place> {
  let existing = path, below = '';
  for (;;) {
    try { existing = await realpath(existing); break; }
    catch { const parent = dirname(existing); if (parent === existing) break; below = below ? join(basename(existing), below) : basename(existing); existing = parent; }
  }
  const place: Place = new Map();
  for (let current = existing, rest = below; ; ) {
    const info = await stat(current, { bigint: true }).catch(() => null);
    if (info) place.set(`${info.dev}:${info.ino}`, rest);
    const parent = dirname(current); if (parent === current) break;
    rest = rest ? join(basename(current), rest) : basename(current); current = parent;
  }
  return place;
}
const nested = (a: string, b: string) => a === b || a === '' || b === '' || a.startsWith(b + '/') || b.startsWith(a + '/');
const overlap = (a: Place, b: Place) => { for (const [id, rest] of a) { const other = b.get(id); if (other !== undefined && nested(rest, other)) return true; } return false; };
const conflicts = (a: Claim, b: Claim) => a.places.some(left => b.places.some(right => overlap(left, right)));

export class PathLocks {
  private claims: Claim[] = [];
  get size() { return this.claims.length; }
  private advance() {
    this.claims.forEach((claim, index) => { if (!claim.started && !this.claims.slice(0, index).some(earlier => conflicts(earlier, claim))) { claim.started = true; claim.start(); } });
  }
  /** Waits for every path; the returned function releases them. Aborting or timing out leaves nothing held. */
  async acquire(paths: string[], signal?: AbortSignal, timeoutMs = 120_000): Promise<() => void> {
    const places = await Promise.all([...new Set(paths)].map(placeOf));
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const remove = () => { const index = this.claims.indexOf(claim); if (index >= 0) { this.claims.splice(index, 1); this.advance(); } };
      const settle = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); };
      const abort = () => { settle(); remove(); reject(signal?.reason instanceof Error ? signal.reason : new Error('Stopped')); };
      const timer = setTimeout(() => { settle(); remove(); reject(Object.assign(new Error('Another change to the same files is still running; nothing was changed. Try again when it finishes.'), { code: 'busy' })); }, timeoutMs);
      const claim: Claim = { places, started: false, start: () => { settle(); resolve(remove); } };
      signal?.addEventListener('abort', abort, { once: true });
      this.claims.push(claim); this.advance();
    });
  }
}
