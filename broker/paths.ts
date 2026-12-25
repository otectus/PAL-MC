import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { mkdirSync, chmodSync, lstatSync, readlinkSync, existsSync } from 'node:fs';
/** Whether child is parent or lies beneath it, by whole path segments: `..notes` is an ordinary name. */
export const isInside = (parent: string, child: string) => { const rel = relative(parent, child); return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel); };
/** PAL_MC_* is canonical for PALForMC; PAL_* remains supported for explicit overrides and test harnesses. */
export function palEnv(name: string, env: NodeJS.ProcessEnv = process.env) {
  return env[`PAL_MC_${name}`] ?? env[`PAL_${name}`];
}
function hasDatabase(directory: string) {
  return existsSync(join(directory, 'pal.sqlite')) || existsSync(join(directory, 'cere.sqlite'));
}
export function paths(env: NodeJS.ProcessEnv = process.env) {
  const base = palEnv('STATE_DIR', env);
  const home = env.HOME || homedir();
  const stateParent = env.XDG_STATE_HOME || join(home, '.local/state');
  const configParent = env.XDG_CONFIG_HOME || join(home, '.config');
  const runtime = palEnv('RUNTIME_DIR', env);
  return {
    state: base ? resolve(base) : join(stateParent, 'pal-mc'),
    config: base ? join(resolve(base), 'config') : join(configParent, 'pal-mc'),
    runtime: runtime ? resolve(runtime)
      : join(env.XDG_RUNTIME_DIR || join(tmpdir(), `pal-mc-${process.getuid?.()}`), 'pal-mc'),
  };
}
/**
 * Locates an existing stock PAL database for explicit, opt-in read-only import.
 * A directory that contains only desktop-layout.ini (no SQLite database) never shadows an existing DB.
 */
export function stockPalStateDir(env: NodeJS.ProcessEnv = process.env): string | null {
  const stateParent = env.XDG_STATE_HOME || join(homedir(), '.local/state');
  for (const candidate of [join(stateParent, 'pal'), join(stateParent, 'cere')]) {
    if (hasDatabase(candidate)) return candidate;
  }
  return null;
}
export function hasExplicitPalPaths(env: NodeJS.ProcessEnv = process.env) {
  return ['PAL_MC_STATE_DIR', 'PAL_STATE_DIR', 'PAL_MC_RUNTIME_DIR', 'PAL_RUNTIME_DIR'].some(name => env[name] !== undefined);
}
/** Where the Codex and Claude Code installers put their launchers, then the standard system directories. */
export function userBinDirectories() { return [join(homedir(), '.local/bin'), '/usr/local/bin', '/usr/bin']; }
/**
 * A desktop autostart or the user manager can start the broker without ~/.local/bin on PATH, where both
 * CLI installers put their launchers. Provider processes inherit this PATH, like the service unit's.
 */
export function ensureUserPath(env: NodeJS.ProcessEnv = process.env) {
  const entries = (env.PATH || '').split(delimiter).filter(Boolean), [local, ...system] = userBinDirectories();
  env.PATH = [...(entries.includes(local) ? [] : [local]), ...entries, ...system.filter(directory => !entries.includes(directory))].join(delimiter);
  return env.PATH;
}
function unsafe(path: string, reason: string): never { throw new Error(`Unsafe PAL directory (${reason}): ${path}`); }
/**
 * Resolves an existing absolute path component by component. Every component must be
 * owned by root or the expected user, and every directory that others can write must
 * be sticky, so no other user can rename a component away and substitute their own.
 * Symlinks are followed only when they are equally trustworthy; inside a writable
 * (sticky) directory, a symlink is refused outright.
 */
function trustedChain(path: string, uid: number): string {
  let current = '/', hops = 0;
  const parts = path.split('/').filter(Boolean);
  while (parts.length) {
    const name = parts.shift()!, child = join(current, name);
    if (name === '..') { current = dirname(current); continue; }
    if (name === '.') continue;
    const parent = lstatSync(current), info = lstatSync(child);
    const shared = (parent.mode & 0o022) !== 0;
    if (shared && (parent.mode & 0o1000) === 0) unsafe(current, 'writable by other users');
    if (info.uid !== 0 && info.uid !== uid) unsafe(child, 'owned by another user');
    if (info.isSymbolicLink()) {
      if (shared) unsafe(child, 'symbolic link in a shared directory');
      if (++hops > 32) unsafe(child, 'symbolic link loop');
      parts.unshift(...resolve(current, readlinkSync(child)).split('/').filter(Boolean));
      current = '/';
      continue;
    }
    if (!info.isDirectory()) unsafe(child, 'not a directory');
    current = child;
  }
  return current;
}
/**
 * Creates and verifies an owner-private directory. Missing components are created
 * one at a time with mode 0700 and verified; an existing foreign-owned or symlinked
 * component is rejected without modification. The directory itself must be a real
 * directory owned by the current user, and is restricted to 0700.
 */
export function privateDir(path: string, uid = process.getuid!()) {
  const target = resolve(path), missing: string[] = [];
  let existing = target;
  for (;;) {
    try { lstatSync(existing); break; }
    catch (error: any) { if (error.code !== 'ENOENT' || existing === dirname(existing)) throw error; missing.unshift(basename(existing)); existing = dirname(existing); }
  }
  let real = trustedChain(existing, uid);
  for (const name of missing) {
    // Refuse before creating anything inside a directory other users could rename entries in.
    const parent = lstatSync(real);
    if ((parent.mode & 0o022) !== 0 && (parent.mode & 0o1000) === 0) unsafe(real, 'writable by other users');
    try { mkdirSync(join(real, name), { mode: 0o700 }); } catch (error: any) { if (error.code !== 'EEXIST') throw error; }
    const info = lstatSync(join(real, name));
    if (info.isSymbolicLink() || !info.isDirectory() || info.uid !== uid) unsafe(join(real, name), 'replaced while it was being created');
    real = trustedChain(join(real, name), uid);
  }
  const info = lstatSync(target);
  if (info.isSymbolicLink() || !info.isDirectory() || info.uid !== uid) unsafe(target, 'not a private directory owned by this user');
  chmodSync(target, 0o700);
  return real;
}
export function socketPath() { return join(paths().runtime, 'broker.sock'); }
