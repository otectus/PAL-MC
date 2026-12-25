/**
 * Texts: the English names that take effect, what refers to a key nobody defines, and translations that drifted.
 *
 * Placeholders follow the game's own rules: `%s` and `%1$s` take an argument, `%d` and `%f` are read as `%s`, and a
 * text whose placeholders do not fit is shown as it is written. A key missing from a translation falls back to
 * English, which is a gap and not a fault. No translation is ever suggested by machine.
 */
import { callsIn, textValue, type Source } from '../java-source.ts';
import type { Context } from '../operations.ts';
import { withZip, ZipPack, type PackSource } from '../packs.ts';
import { ReadRefusal, type CoverageLog } from '../reader.ts';
import { collectFacts } from '../port-facts.ts';
import { plural, type Report } from '../report.ts';
import { parseOptionsResourcePacks } from '../resources.ts';
import type { Span } from '../types.ts';
import type { InstalledView, ProjectView } from '../workspace.ts';
import { span, type Scope } from './checks.ts';
import { Files, type Draft, type Graph, type Place } from './graph.ts';
import { parseJson, parseJsonAny } from './parse.ts';

/** How many arguments a text needs, or null when the game cannot format it and shows it as written. */
export function placeholders(raw: string): { needs: number; used: number } | null {
  const text = raw.replace(/%(\d+\$)?[\d.]*[df]/g, '%$1s'); let at = 0, next = 0, needs = 0, used = 0; const pattern = /%(?:(\d+)\$)?([A-Za-z%]|$)/g;
  for (;;) { pattern.lastIndex = at; const match = pattern.exec(text); if (!match) break; if (text.slice(at, match.index).includes('%')) return null; if (match[0] !== '%%') { if (match[2] !== 's') return null; const index = match[1] ? Number(match[1]) : ++next; if (!index) return null; needs = Math.max(needs, index); used++; } at = match.index + match[0].length; }
  return text.slice(at).includes('%') ? null : { needs, used };
}
type Entry = { value: string; place: Place };
type LangFile = { namespace: string; locale: string; path: string; place: (line?: number) => Place; entries: Map<string, { value: string; line: number }>; order: number };
const langPath = /^assets\/([a-z0-9_.-]+)\/lang\/([a-z0-9_]+)\.json$/;

export async function checkLanguage({ signal }: Context, { pack, project, view, graph, locale, scope, draft, sources }: { pack: InstalledView | null; project: ProjectView | null; sources: () => Promise<Source>; view: string; graph: Graph; locale?: string; scope: Scope; draft?: Draft }, report: Report, coverage: CoverageLog) {
  const own: LangFile[] = [], english = new Map<string, Entry>(), wantedLocale = locale?.toLowerCase();
  const read = async (from: PackSource, order: number, place: (path: string, line?: number) => Place, paths?: string[]) => {
    for (const path of paths ?? (await from.files('assets')).paths) {
      const match = langPath.exec(path); if (!match) continue; let data: Buffer | null = null; try { data = await from.read(path, 8 * 1024 * 1024); } catch (error) { coverage.failed(path, error); } if (!data) continue; coverage.seen(); coverage.read();
      const parsed = parseJsonAny(data.toString('utf8')), entries = new Map<string, { value: string; line: number }>(), at = (line?: number) => place(path, line);
      for (const item of parsed.diagnostics.slice(0, 40)) if (item.severity === 'error' && !parsed.ok) report.add({ rule: 'lang-invalid', severity: 'error', confidence: 'verified', subject: `${at().path} ${item.message}`, title: `${path} cannot be read`, detail: `${item.message}. None of its texts are used.`, evidence: [span(at(item.line))] }); else if (item.message.startsWith('Duplicate key')) report.add({ rule: 'lang-key-duplicate', severity: 'warning', confidence: 'verified', subject: `${at().path} ${item.message}`, title: `${item.message.replace(/^Duplicate key /, '')} is defined twice in ${path}`, detail: 'The later line wins.', evidence: [span(at(item.line))] });
      if (parsed.ok && parsed.value && typeof parsed.value === 'object') for (const [key, value] of Object.entries(parsed.value)) if (typeof value === 'string') entries.set(key, { value, line: parsed.lineOf(key) ?? 1 }); own.push({ namespace: match[1], locale: match[2], path, place: at, entries, order });
    }
  };
  // Files the pack or project author wrote.
  if (project && view !== 'installed' && view !== 'packaged') { const files = new Files(project.root, coverage, signal, pack ? [] : draft); for (const layer of graph.layers) if (layer.kind === 'project') await read(files.below(layer.prefix, layer.prefix), 1, (path, line) => graph.place(layer, path, line)); }
  if (project && view === 'packaged') for (const layer of graph.layers) if (layer.kind === 'project') { const jar = project.built.find(item => item.meta.fileName === layer.prefix); if (jar) await withZip(project.root, jar.rel, async archive => await read(new ZipPack(archive, '', '', ''), 1, (path, line) => graph.place(layer, path, line)), signal); }
  if (pack && !pack.root.isFile) {
    const at = (path: string) => pack.game ? pack.game + '/' + path : path, files = new Files(pack.root, coverage, signal, draft), options = await pack.root.optional(at('options.txt'), 1024 * 1024, signal), selected = options ? parseOptionsResourcePacks(options) || [] : [];
    for (const [order, id] of selected.entries()) { const name = /^file\/([^/]+)$/.exec(id)?.[1]; if (!name) continue; const path = at('resourcepacks/' + name), place = (inner: string, line?: number): Place => ({ target: pack.label, path: `${path}${name.endsWith('.zip') ? '!' : ''}/${inner}`, ...(line ? { line } : {}) }); try { if (name.endsWith('.zip')) await withZip(pack.root, path, async archive => await read(new ZipPack(archive, '', '', ''), 10 + order, place), signal); else if (await pack.root.isFolder(path, signal)) await read(files.below(path, name), 10 + order, place); } catch (error) { if (!(error instanceof ReadRefusal && error.code === 'missing')) coverage.failed(path, error); } }
    if (await pack.root.isFolder(at('kubejs/assets'), signal)) await read(files.below(at('kubejs'), 'kubejs'), 1000, (path, line) => ({ target: pack.label, path: at('kubejs/') + path, ...(line ? { line } : {}) }));
  }

  // What refers to a text: quests, and literal keys in the project's code.
  type Use = { key: string; args: number | null; fallback: boolean; place: Place }; const uses: Use[] = [], names: Use[] = []; let computed = 0;
  for (const use of graph.quests?.texts || []) uses.push({ key: use.key, args: null, fallback: false, place: { target: graph.labels.pack, path: use.path, line: use.line } });
  if (project && (view === 'source' || view === 'generated')) {
    const source = await sources();
    for (const file of source.files) if (file.tokens.length) for (const call of callsIn(file, [0, file.tokens.length - 1])) {
      const fallback = call.name === 'translatableWithFallback', plain = call.name === 'translatable' || call.name === 'TranslatableComponent' || call.name === 'KeyMapping'; if (!fallback && !plain || !call.args.length) continue; const key = textValue(source, file, call.args[0]); if (key === null) { computed++; continue; } if (/[%\s:]|[._-]$/.test(key) || !key) continue; // Plain text or the start of a longer key.
      // One array argument can hold any number of values, so only written-out arguments are counted.
      const rest = call.args.slice(fallback ? 2 : 1), spread = rest.length === 1 && file.tokens.slice(rest[0][0], rest[0][1] + 1).some(token => token.text === '[' || token.text === '*' || /args|params|values/i.test(token.text)); uses.push({ key, args: call.name === 'KeyMapping' || spread ? null : rest.length, fallback, place: { target: project.label, path: file.path, line: call.line } });
    }
    for (const [key, places] of collectFacts(source).registered) { const match = /^(item|block|entity_type|mob_effect|enchantment|effect)[: ]([a-z0-9_.-]+):([a-z0-9_./-]+)$/.exec(key); if (match) names.push({ key: `${({ entity_type: 'entity', mob_effect: 'effect' } as Record<string, string>)[match[1]] || match[1]}.${match[2]}.${match[3].replaceAll('/', '.')}`, args: null, fallback: false, place: { target: project.label, path: places[0].path, line: places[0].line } }); }
  }
  const wanted = new Set([...uses, ...names].map(item => item.key)); for (const file of own) if (file.locale === 'en_us') for (const key of file.entries.keys()) wanted.add(key);
  // Installed mods are read for just those keys.
  if (pack && wanted.size) for (const layer of graph.layers) if (layer.kind === 'mod') {
    const jar = pack.jars.find(item => item.meta.fileName === layer.prefix); if (!jar || jar.meta.archiveState === 'unreadable') continue;
    try { await withZip(pack.root, jar.rel, async archive => { for (const entry of archive.entries) if (/^assets\/[^/]+\/lang\/en_us\.json$/.test(entry.name)) { let json: any; try { const text = (await archive.read(entry.name, 8 * 1024 * 1024)).toString('utf8'); try { json = JSON.parse(text); } catch { json = parseJson(text).value; } } catch { continue; } for (const key of Object.keys(json || {})) if (wanted.has(key) && !english.has(key) && typeof json[key] === 'string') english.set(key, { value: json[key], place: graph.place(layer, entry.name) }); } }, signal); } catch (error) { coverage.failed(jar.rel, error); }
  }
  for (const file of [...own].sort((a, b) => a.order - b.order)) if (file.locale === 'en_us') for (const [key, item] of file.entries) english.set(key, { value: item.value, place: file.place(item.line) });
  for (const edit of graph.scripts.edits) if (edit.op === 'lang' && edit.lang === 'en_us') english.set(edit.key, { value: edit.value, place: { target: graph.labels.pack, path: edit.file, line: edit.line } });

  const vanilla = (key: string) => /^[a-z_]+\.minecraft\./.test(key) || /^(?:item|block|entity|effect|enchantment|biome|gamerule|stat|advancements?|container|gui|key|options|menu|death|attribute|itemGroup|tooltip|narrator|soundCategory|commands?|chat|multiplayer|selectWorld|createWorld|book|subtitles|color|filled_map|merchant|argument|parsing|translation|language|controls|pack|resourcePack|jukebox_song|painting|trim_pattern|trim_material|upgrade)\.(?:minecraft\.|[a-z_A-Z0-9]+(?:\.[a-zA-Z_0-9]+)?$)/.test(key) && !graph.mods.has(key.split('.')[1]);
  // Keys without any English text, one finding per file that uses them.
  const lost = new Map<string, Use[]>(); for (const use of uses) if (!english.has(use.key) && !use.fallback && !vanilla(use.key)) lost.set(use.place.path, [...lost.get(use.place.path) || [], use]);
  const sure = !!pack; for (const [path, list] of lost) { const keys = [...new Set(list.map(use => use.key))]; report.add({ rule: 'lang-key-missing', severity: 'warning', confidence: sure ? 'likely' : 'possible', subject: `missing ${path}`, title: `${plural(keys.length, 'text key')} used in ${path.split('/').at(-1)} ${keys.length === 1 ? 'has' : 'have'} no English text`, detail: `${keys.slice(0, 8).join(', ')}${keys.length > 8 ? ` and ${keys.length - 8} more` : ''}. The game shows the key itself.${sure ? '' : ' Another mod may define it; no instance was given to check.'}`, evidence: list.slice(0, 8).map(use => span(use.place, use.key)) }); }
  const covered = uses.filter(use => use.fallback && !english.has(use.key)); if (covered.length) report.add({ rule: 'lang-fallback', severity: 'info', confidence: 'verified', subject: 'fallback', title: `${plural(covered.length, 'text')} without an entry ${covered.length === 1 ? 'uses' : 'use'} the fallback written in the code`, detail: covered.slice(0, 6).map(use => use.key).join(', '), evidence: covered.slice(0, 8).map(use => span(use.place, use.key)) });
  const unnamed = names.filter(item => !english.has(item.key) && !(item.key.startsWith('item.') && english.has('block.' + item.key.slice(5)))); if (unnamed.length) report.add({ rule: 'lang-name-missing', severity: 'warning', confidence: 'likely', subject: 'names', title: `${plural(unnamed.length, 'registered object')} ${unnamed.length === 1 ? 'has' : 'have'} no English name`, detail: unnamed.slice(0, 10).map(item => item.key).join(', ') + (unnamed.length > 10 ? ` and ${unnamed.length - 10} more` : '') + '. An object that is never shown to players needs none.', evidence: unnamed.slice(0, 10).map(item => span(item.place)) });
  for (const use of uses) { const entry = english.get(use.key); if (!entry || use.args === null) continue; const form = placeholders(entry.value); if (!form) { if (use.args) report.add({ rule: 'lang-format-invalid', severity: 'warning', confidence: 'verified', subject: `format ${use.key}`, title: `${use.key} has a placeholder the game cannot fill`, detail: `“${entry.value.slice(0, 160)}” is shown as written, without its ${plural(use.args, 'argument')}. Write a plain percent sign as %%.`, evidence: [span(entry.place), span(use.place)] }); continue; }
    if (form.needs > use.args) report.add({ rule: 'lang-argument-missing', severity: 'error', confidence: 'verified', subject: `argument ${use.key} ${use.place.path}`, title: `${use.key} needs ${plural(form.needs, 'argument')}, but the code passes ${use.args}`, detail: `“${entry.value.slice(0, 160)}” is then shown with its placeholders.`, evidence: [span(use.place), span(entry.place)] }); else if (form.used < use.args) report.add({ rule: 'lang-argument-unused', severity: 'info', confidence: 'verified', subject: `unused ${use.key} ${use.place.path}`, title: `The code passes ${plural(use.args, 'argument')} to ${use.key}, and the text shows ${form.used}`, evidence: [span(use.place), span(entry.place)] }); }

  // Translations next to the English file of the same namespace.
  const rows: (string | number)[][] = []; for (const file of own) {
    if (file.locale === 'en_us' || wantedLocale && file.locale !== wantedLocale) continue; const base = own.filter(item => item.locale === 'en_us' && item.namespace === file.namespace); if (!base.length) continue; const texts = new Map(base.flatMap(item => [...item.entries])), missing = [...texts.keys()].filter(key => !file.entries.has(key)), stale = [...file.entries.keys()].filter(key => !texts.has(key) && !english.has(key)); let drift = 0;
    for (const [key, item] of file.entries) { const source = texts.get(key); if (!source) continue; const ours = placeholders(item.value), theirs = placeholders(source.value); if (!theirs?.needs && !ours?.needs) continue; if (ours && theirs && ours.needs === theirs.needs) continue; drift++; report.add({ rule: 'lang-placeholder-differs', severity: !ours || ours.needs > (theirs?.needs || 0) ? 'warning' : 'info', confidence: 'verified', subject: `drift ${file.locale} ${key}`, title: `${key} takes ${ours ? plural(ours.needs, 'argument') : 'a placeholder the game cannot fill'} in ${file.locale} and ${theirs ? theirs.needs : 'an unreadable number'} in English`, detail: `${file.locale}: “${item.value.slice(0, 120)}”. en_us: “${source.value.slice(0, 120)}”.`, evidence: [span(file.place(item.line)), span(base.find(one => one.entries.has(key))!.place(source.line))] }); }
    if (stale.length) report.add({ rule: 'lang-key-stale', severity: 'info', confidence: 'likely', subject: `stale ${file.place().path}`, title: `${plural(stale.length, 'key')} in ${file.path} ${stale.length === 1 ? 'is' : 'are'} not in the English file`, detail: `${stale.slice(0, 8).join(', ')}${stale.length > 8 ? ` and ${stale.length - 8} more` : ''}. ${stale.length === 1 ? 'It is' : 'They are'} either left over or renamed.`, evidence: stale.slice(0, 6).map(key => span(file.place(file.entries.get(key)!.line), key)) });
    if (missing.length && (wantedLocale || scope.namespace === file.namespace)) report.add({ rule: 'lang-untranslated', severity: 'info', confidence: 'verified', subject: `gap ${file.place().path}`, title: `${plural(missing.length, 'text')} of ${file.namespace} ${missing.length === 1 ? 'is' : 'are'} not translated in ${file.locale} and ${missing.length === 1 ? 'falls' : 'fall'} back to English`, detail: missing.slice(0, 10).join(', ') + (missing.length > 10 ? ` and ${missing.length - 10} more` : ''), evidence: [span(file.place())] });
    rows.push([file.namespace, file.locale, file.entries.size, missing.length, stale.length, drift, file.place().path]);
  }
  if (wantedLocale && wantedLocale !== 'en_us') for (const namespace of new Set(own.filter(file => file.locale === 'en_us').map(file => file.namespace))) if (!own.some(file => file.namespace === namespace && file.locale === wantedLocale)) report.add({ rule: 'lang-file-missing', severity: 'info', confidence: 'verified', subject: `no ${wantedLocale} ${namespace}`, title: `${namespace} has no ${wantedLocale} file, so all of its texts stay English` });
  report.table('translations', 'Translations', ['Namespace', 'Language', 'Texts', 'Missing', 'Stale', 'Placeholder differences', 'File'], rows);
  // Quest texts of newer versions, keyed by quest ID.
  const book = graph.quests, base = book?.lang.get('en_us'); if (book && base) {
    const ids = new Set(book.definitions.map(item => item.id)), at = (item: { path: string; line: number }): Span | null => span({ target: graph.labels.pack, path: item.path, line: item.line });
    for (const [name, texts] of book.lang) { const stale = [...texts].filter(([key]) => { const id = /^[a-z_]+\.([0-9A-Fa-f]{16})\./.exec(key)?.[1]; return id && !ids.has(id.toUpperCase()); }); if (stale.length) report.add({ rule: 'quest-text-stale', severity: 'info', confidence: 'verified', subject: `quest texts ${name}`, title: `${plural(stale.length, 'quest text')} in ${name} ${stale.length === 1 ? 'belongs' : 'belong'} to objects that no longer exist`, evidence: stale.slice(0, 8).map(([key, item]) => at({ ...item, path: item.path })).filter(Boolean) as Span[] });
      if (name !== 'en_us' && (!wantedLocale || name === wantedLocale)) { const missing = [...base.keys()].filter(key => !texts.has(key)); if (missing.length) report.add({ rule: 'quest-text-untranslated', severity: 'info', confidence: 'verified', subject: `quest gap ${name}`, title: `${plural(missing.length, 'quest text')} ${missing.length === 1 ? 'is' : 'are'} missing in ${name}; FTB Quests falls back to its default language`, detail: missing.slice(0, 8).join(', ') }); } }
  }
  if (computed) report.limit(`${plural(computed, 'translation key')} in the source ${computed === 1 ? 'is' : 'are'} put together at run time and could not be checked.`);
  report.data.language = { files: own.length, english: english.size, uses: uses.length };
}
