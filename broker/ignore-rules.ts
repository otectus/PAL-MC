/**
 * A restrictive subset of .gitignore: comments, * and **, patterns with a slash counted from the folder the file is in,
 * and a trailing slash for folders only. A line that starts with ! is never used, so nothing a pattern leaves out can be
 * brought back by a later one.
 */
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join, matchesGlob } from 'node:path';

export type IgnoreRule = { glob: string; anchored: boolean; folder: boolean };
export const ignoreLimits = { bytes: 32_768, rules: 256, pattern: 512 };
/** The rules in a file, or undefined when it is too large to apply as a whole. */
export function parseIgnore(text: string): IgnoreRule[] | undefined {
  if (Buffer.byteLength(text) > ignoreLimits.bytes) return undefined;
  const rules: IgnoreRule[] = [];
  for (const raw of text.replace(/^﻿/, '').split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '');
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    const folder = line.endsWith('/'), pattern = line.replace(/^\\(?=[#!])/, '').replace(/\/+$/, ''), glob = pattern.replace(/^\/+/, '');
    if (!glob) continue;
    if (glob.length > ignoreLimits.pattern || rules.length >= ignoreLimits.rules) return undefined;
    rules.push({ glob, anchored: pattern.includes('/'), folder });
  }
  return rules;
}
/** Whether a path, or a folder it is in, is left out. Paths are relative to the file's folder and use forward slashes. */
export function ignored(rules: IgnoreRule[], path: string, directory: boolean) {
  const parts = path.split('/').filter(Boolean);
  return rules.length > 0 && parts.some((part, index) => {
    const inner = index < parts.length - 1 || directory, prefix = parts.slice(0, index + 1).join('/');
    return rules.some(rule => (!rule.folder || inner) && matchesGlob(rule.anchored ? prefix : part, rule.glob));
  });
}

/** What a file of rules said: its rules, nothing when there is none, or everything when it cannot be applied as a whole. */
export type FolderRules = IgnoreRule[] | 'all';
/**
 * The .palignore files of one project, each counted from the folder it is in, as every reader of PAL applies them:
 * search, the code index, observed files and Minecraft checks. A file of rules that cannot be read or is too large
 * leaves out everything below it instead of letting everything through.
 */
export class IgnoreTree {
  static file = '.palignore';
  /** Folders whose rules could not be applied, so everything in them is left out. */
  readonly unusable = new Set<string>();
  private kept = new Map<string, Promise<FolderRules>>(); private load: (folder: string) => Promise<string | null>;
  /** `load` gives the text of a folder's .palignore, null when there is none, and throws when it cannot be read. */
  constructor(load: (folder: string) => Promise<string | null>) { this.load = load; }
  rules(folder: string): Promise<FolderRules> {
    let found = this.kept.get(folder);
    if (!found) this.kept.set(folder, found = this.load(folder).then(text => text === null ? [] : parseIgnore(text) ?? 'all', () => 'all' as const).then(rules => { if (rules === 'all') this.unusable.add(folder); return rules; }));
    return found;
  }
  /** Whether a path below the project, or a folder it is in, is left out. */
  async hides(path: string, directory: boolean): Promise<boolean> { return await this.names(path, directory) || directory && await this.rules(path.split('/').filter(Boolean).join('/')) === 'all'; }
  /** The same, without a folder's own file of rules, which only says what is inside it. */
  async names(path: string, directory: boolean): Promise<boolean> {
    const parts = path.split('/').filter(Boolean);
    for (let depth = 0; depth < parts.length; depth++) { const rules = await this.rules(parts.slice(0, depth).join('/')); if (rules === 'all' || ignored(rules, parts.slice(depth).join('/'), directory)) return true; }
    return false;
  }
  /** The same answer for everything directly inside one folder, without asking again for each name. */
  async inside(folder: string): Promise<(name: string, directory: boolean) => boolean> {
    const parts = folder.split('/').filter(Boolean), chain: { rules: IgnoreRule[]; prefix: string }[] = [];
    for (let depth = 0; depth <= parts.length; depth++) { const rules = await this.rules(parts.slice(0, depth).join('/')); if (rules === 'all') return () => true; if (rules.length) chain.push({ rules, prefix: parts.slice(depth).map(part => part + '/').join('') }); }
    return chain.length ? (name, directory) => chain.some(({ rules, prefix }) => ignored(rules, prefix + name, directory)) : () => false;
  }
  forget(folder: string) { this.kept.delete(folder); this.unusable.delete(folder); }
}
/** Loads rules by their ordinary path, for a project folder that is trusted as it is. A link is not followed. */
export const ignoreFrom = (root: string) => new IgnoreTree(async folder => {
  const path = join(root, folder, IgnoreTree.file); let handle; try { handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (error: any) { if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
    // In a folder that cannot even be entered nothing can be read, so there is nothing for rules to keep out.
    if (error?.code === 'EACCES' && await lstat(path).then(() => false, (refused: any) => refused?.code === 'EACCES')) return null; throw error; }
  try { const info = await handle.stat(); if (!info.isFile() || info.size > ignoreLimits.bytes) throw new Error('Not usable'); return await handle.readFile('utf8'); } finally { await handle.close(); }
});
