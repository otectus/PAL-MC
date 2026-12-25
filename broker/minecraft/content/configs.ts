/**
 * Mod configuration files: values outside what their own comments allow, and differences to a second copy such as a
 * server's. Values in an existing world are never assumed: its server settings live in the world, which is not opened.
 */
import type { Context } from '../operations.ts';
import type { ConfinedRoot, CoverageLog } from '../reader.ts';
import { plural, type Report } from '../report.ts';
import type { InstalledView } from '../workspace.ts';
import { Files, type Draft } from './graph.ts';
import { parseJsonAny, parseToml } from './parse.ts';

export type Setting = { key: string; value: unknown; line: number; range?: [low: number | null, high: number | null]; allowed?: string[]; standard?: string; restart?: true };
const secret = /(?:token|passw|secret|api_?key|webhook|credential|auth)/i, text = (value: unknown): string => typeof value === 'string' ? value : typeof value === 'bigint' ? value.toString() : JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? item.toString() : item) ?? '—';
export const shown = (setting: { key: string; value: unknown }) => secret.test(setting.key) ? '[hidden]' : text(setting.value).slice(0, 160);
const amount = (value: string) => { const clean = value.trim().replace(/^\+/, ''); return clean === 'Any Value' || !clean ? null : Number(clean); };

/** The settings of a file with the limits written above them. Forge and NeoForge write those comments themselves. */
export function readSettings(content: string, path: string): { settings: Setting[]; problem: { line: number; message: string } | null } {
  const toml = path.endsWith('.toml'), parsed = toml ? parseToml(content) : parseJsonAny(content), first = parsed.diagnostics.find(item => item.severity === 'error'); if (!parsed.ok) return { settings: [], problem: { line: first?.line ?? 1, message: first?.message || 'It cannot be parsed' } };
  const lines = content.split(/\r?\n/), settings: Setting[] = [];
  const walk = (value: any, trail: (string | number)[]) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) { if (trail.length < 24) for (const key of Object.keys(value)) walk(value[key], [...trail, key]); return; } if (settings.length >= 20_000) return;
    const line = parsed.lineOf(...trail) ?? 1, setting: Setting = { key: trail.join('.'), value, line };
    if (toml) for (let at = line - 2; at >= 0; at--) {
      const comment = /^\s*#\s?(.*)$/.exec(lines[at]); if (!comment) break; const body = comment[1].trim(); let match;
      if ((match = /^Range:\s*(\S+)\s*~\s*(\S+)$/.exec(body))) setting.range = [amount(match[1]), amount(match[2])]; else if ((match = /^Range:\s*>\s*(\S+)$/.exec(body))) setting.range = [amount(match[1]), null]; else if ((match = /^Range:\s*<\s*(\S+)$/.exec(body))) setting.range = [null, amount(match[1])];
      else if ((match = /^Allowed Values:\s*(.+)$/.exec(body))) setting.allowed = match[1].split(',').map(item => item.trim()).filter(Boolean); else if ((match = /^Default:\s*(.+)$/.exec(body))) setting.standard = match[1].trim(); if (/\brestart\b/i.test(body)) setting.restart = true;
    }
    settings.push(setting);
  };
  walk(parsed.value, []); return { settings, problem: null };
}
/** Why a value is not one its file allows, or null. */
export function outOfBounds({ value, range, allowed }: Setting): string | null {
  if (range && (typeof value === 'number' || typeof value === 'bigint')) { const own = Number(value), [low, high] = range; if (low !== null && Number.isFinite(low) && own < low || high !== null && Number.isFinite(high) && own > high) return `outside ${low === null ? `up to ${high}` : high === null ? `from ${low}` : `${low} to ${high}`}`; }
  if (allowed && typeof value === 'string' && !allowed.some(item => item.toLowerCase() === value.toLowerCase())) return `not one of ${allowed.slice(0, 8).join(', ')}`; return null;
}
const kind = (value: unknown) => Array.isArray(value) ? 'list' : typeof value === 'bigint' ? 'number' : value === null ? 'nothing' : typeof value;
const configFile = /\.(?:toml|json|json5)$/i, skipped = /(?:^|\/)(?:ftbquests|openloader|paxi|kubejs|fancymenu|jei\/world|resourcepacks|world_restorer)\//;
async function readFolder(files: Files, folder: string, coverage: CoverageLog, signal: AbortSignal): Promise<Map<string, { path: string; settings: Setting[]; problem: { line: number; message: string } | null }>> {
  const out = new Map<string, { path: string; settings: Setting[]; problem: { line: number; message: string } | null }>(); let work = 0; if (!await files.root.isFolder(folder, signal)) return out;
  for (const path of await files.list(folder, 6000)) { const rel = folder ? path.slice(folder.length + 1) : path; if (!configFile.test(path) || skipped.test('/' + rel)) continue; coverage.seen(); try { const content = await files.text(path, 1024 * 1024); if (content === null) continue; coverage.read(); out.set(rel, { path, ...readSettings(content, path) }); } catch (error) { coverage.failed(path, error); } if (++work % 20 === 0) { signal.throwIfAborted(); await new Promise(resolve => setImmediate(resolve)); } }
  return out;
}
export async function checkConfigs({ signal }: Context, { pack, snapshot, draft }: { pack: InstalledView | null; snapshot: ConfinedRoot | null; draft?: Draft }, report: Report, coverage: CoverageLog) {
  if (!pack || pack.root.isFile) return; const at = (path: string) => pack.game ? pack.game + '/' + path : path, files = new Files(pack.root, coverage, signal, draft), sets = [{ name: 'config', found: await readFolder(files, at('config'), coverage, signal) }, { name: 'defaultconfigs', found: await readFolder(files, at('defaultconfigs'), coverage, signal) }];
  let settings = 0, changed = 0; const where = (path: string, line: number, target = pack.label) => ({ target, path, line });
  for (const { found } of sets) for (const [rel, file] of found) {
    if (file.problem) { if (!rel.endsWith('.toml')) continue; report.add({ rule: 'config-invalid', severity: 'error', confidence: 'verified', subject: file.path, title: `${rel} is not valid TOML`, detail: `${file.problem.message}. Forge and NeoForge replace a file they cannot read with its defaults.`, evidence: [where(file.path, file.problem.line)] }); continue; }
    for (const setting of file.settings) { settings++; const problem = outOfBounds(setting); if (problem) report.add({ rule: 'config-out-of-range', severity: 'warning', confidence: 'verified', subject: `${file.path} ${setting.key}`, title: `${setting.key} in ${rel} is ${problem}`, detail: `It is set to ${shown(setting)}. The loader corrects such a value when it reads the file: a number to the nearest allowed one, a name to its default.`, evidence: [where(file.path, setting.line)] }); if (setting.standard !== undefined && setting.standard !== text(setting.value)) changed++; }
  }
  const defaults = sets[1].found; if (defaults.size) {
    // The same file in both folders: the pack ships defaults and carries a changed copy.
    const rows: string[][] = []; for (const [rel, file] of defaults) { const live = sets[0].found.get(rel); if (live) compare(file, live, rel, rows); }
    report.table('config-defaults', 'Settings that differ between defaultconfigs and config', ['File', 'Setting', 'In defaultconfigs', 'In config', 'Restart'], rows);
    report.limit(`${plural(defaults.size, 'file')} in defaultconfigs ${defaults.size === 1 ? 'is' : 'are'} copied into a world when it is created. Existing worlds keep their own copy, which is not read.`);
  }
  if (snapshot) {
    const other = new Files(snapshot, coverage, signal), label = snapshot.path.split('/').at(-1)!, prefix = await snapshot.isFolder('config', signal) ? 'config' : '', theirs = await readFolder(other, prefix, coverage, signal), rows: string[][] = [];
    for (const [rel, file] of sets[0].found) { const their = theirs.get(rel); if (their) compare(file, their, rel, rows, true); }
    report.table('config-snapshot', `Settings that differ in ${label}`, ['File', 'Setting', `In ${pack.label}`, `In ${label}`, 'Restart'], rows); const only = [...theirs.keys()].filter(rel => !sets[0].found.has(rel)), absent = [...sets[0].found.keys()].filter(rel => !theirs.has(rel));
    if (only.length || absent.length) report.add({ rule: 'config-files-differ', severity: 'info', confidence: 'verified', subject: 'config files', title: `${plural(only.length, 'config file')} only in ${label}, ${absent.length} only in ${pack.label}`, detail: [only.length && `Only in ${label}: ${only.slice(0, 6).join(', ')}`, absent.length && `only in ${pack.label}: ${absent.slice(0, 6).join(', ')}`].filter(Boolean).join('; ') });
  }
  report.data.configs = { files: sets[0].found.size + defaults.size, settings, changedFromDefault: changed };

  function compare(one: { path: string; settings: Setting[] }, two: { path: string; settings: Setting[] }, rel: string, rows: string[][], second = false) {
    const theirs = new Map(two.settings.map(item => [item.key, item]));
    for (const setting of one.settings) { const their = theirs.get(setting.key); if (!their || text(their.value) === text(setting.value) && kind(their.value) === kind(setting.value)) continue; rows.push([rel, setting.key, shown(setting), shown(their), setting.restart || their.restart ? 'yes' : '—']); if (kind(their.value) !== kind(setting.value)) report.add({ rule: 'config-type-differs', severity: 'warning', confidence: 'verified', subject: `${rel} ${setting.key}`, title: `${setting.key} in ${rel} is a ${kind(setting.value)} in one copy and a ${kind(their.value)} in the other`, evidence: [where(one.path, setting.line), where(two.path, their.line, second ? snapshot!.path.split('/').at(-1)! : pack!.label)] }); }
  }
}
