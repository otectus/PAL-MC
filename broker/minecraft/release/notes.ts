/**
 * MC-08: a draft of release notes that can be traced. Every line names the commits or files it rests on, and what the
 * changed files state themselves (versions, dependencies, settings, new items) is kept apart from what a commit claims.
 * Commit text is somebody's words: it is quoted, cleaned and never followed.
 */
import { parseJson, parseProperties } from '../content/parse.ts';
import { readDescriptor, type DeclaredDependency } from '../descriptors.ts';
import { fill, type ProjectModule } from '../modules.ts';
import { redactText } from '../redact.ts';
import type { LoaderKind } from '../types.ts';
import type { FilePair, RangeCommit, ReleaseRange } from './range.ts';

export const noteKinds = ['migration', 'feature', 'fix', 'change', 'compatibility', 'configuration', 'technical'] as const;
export type NoteKind = typeof noteKinds[number];
export const noteTitles: Record<NoteKind, string> = { migration: 'Before you update', feature: 'New', fix: 'Fixed', change: 'Changed', compatibility: 'Compatibility', configuration: 'Settings', technical: 'Technical' };
/** `basis: files` is read from the files themselves; `commit` repeats what a commit says it did. */
export type NoteBullet = { kind: NoteKind; text: string; loaders: LoaderKind[]; modules: string[]; basis: 'files' | 'commit'; commits: string[]; paths: string[]; note?: string };
export type Draft = { bullets: NoteBullet[]; undone: { commits: string[]; subject: string }[]; silent: string[] };

/** Files that never reach a player: tests, documents, build and repository tooling. */
export const unshipped = (path: string) => /^(?:\.|docs?\/|tools?\/|scripts?\/|ci\/|gradle\/wrapper\/)|(?:^|\/)src\/(?:test|gametest|datagen)\/|(?:^|\/)(?:gradlew(?:\.bat)?|[^/]+\.(?:md|txt|yml|yaml|gradle|gradle\.kts|py|sh|bat)|LICENSE[^/]*|\.git[a-z]+)$|(?:^|\/)gradle\.properties$|(?:^|\/)settings\.gradle/i.test(path);

export type Place = { module: ProjectModule | null; loaders: LoaderKind[] };
/** Which module holds a path, and which editions its content ends up in. */
export function placing(modules: ProjectModule[]): (path: string) => Place {
  const byDepth = [...modules].sort((a, b) => b.path.length - a.path.length), editions = modules.filter(module => module.loader !== 'unknown' && module.role !== 'common');
  const fits = (shared: ProjectModule, edition: ProjectModule) => shared.role === 'common' && !edition.independent && (!shared.mcVersion || !edition.mcVersion || shared.mcVersion.value === edition.mcVersion.value);
  return path => {
    const module = byDepth.find(item => !item.path || path.startsWith(item.path + '/')) || null; if (!module) return { module, loaders: [] };
    // The root folder of a build with several modules holds shared settings, unless it is an edition with code of its own.
    const users = module.role === 'common' ? editions.filter(edition => fits(module, edition)) : module.loader !== 'unknown' ? [module] : editions;
    return { module, loaders: [...new Set(users.map(item => item.loader))] };
  };
}
const verbs: [RegExp, NoteKind][] = [[/^(?:fix(?:e[sd])?|prevent(?:s|ed)?|correct(?:s|ed)?|resolve[sd]?|repair(?:s|ed)?|stop(?:s|ped)?|guard(?:s|ed)?)\b/i, 'fix'], [/^(?:add(?:s|ed)?|introduce[sd]?|implement(?:s|ed)?|new|support(?:s|ed)?|allow(?:s|ed)?)\b/i, 'feature'], [/^(?:bump(?:s|ed)?|refactor(?:s|ed)?|clean(?:s|ed)?[ -]?up|rename[sd]?|reformat(?:s|ted)?|merge[sd]?|initial commit|release[sd]?|prepare[sd]?|version|wip|test(?:s|ed)?|document(?:s|ed)?|ci)\b/i, 'technical']];
const types: Record<string, NoteKind> = { fix: 'fix', bugfix: 'fix', hotfix: 'fix', feat: 'feature', feature: 'feature', add: 'feature', perf: 'change', change: 'change', balance: 'change', i18n: 'change', lang: 'change', config: 'configuration', compat: 'compatibility', refactor: 'technical', build: 'technical', ci: 'technical', chore: 'technical', docs: 'technical', doc: 'technical', test: 'technical', tests: 'technical', style: 'technical', release: 'technical', revert: 'technical' };
const loaderWords: [RegExp, LoaderKind][] = [[/\bneo ?forge\b/i, 'neoforge'], [/(?<!neo ?)\bforge\b/i, 'forge'], [/\bfabric\b/i, 'fabric'], [/\bquilt\b/i, 'quilt']];
/** What a subject says beside its wording: a conventional type, a version label, and the loader it is limited to. */
export function readSubject(subject: string): { kind: NoteKind | null; text: string; breaking: boolean; loaders: LoaderKind[]; release: string | null } {
  let text = redactText(subject.replace(/\s+/g, ' ').trim(), 300), kind: NoteKind | null = null, breaking = false, release: string | null = null; const loaders: LoaderKind[] = [];
  const label = /^(?:release[: ]+)?v?(\d+\.\d+(?:\.\d+)*(?:[-+][\w.]+)?)\s*(?:\(([^)]{1,60})\))?\s*(?::|-|–|—)\s*(?=\S)/i.exec(text); if (label) { release = label[1]; text = text.slice(label[0].length); for (const [pattern, loader] of loaderWords) if (label[2] && pattern.test(label[2])) loaders.push(loader); }
  const typed = /^([A-Za-z]{2,12})(?:\(([^)]{1,60})\))?(!)?:\s+(?=\S)/.exec(text);
  if (typed && Object.hasOwn(types, typed[1].toLowerCase())) { kind = types[typed[1].toLowerCase()]; if (/^(?:ci|deps?|build|tests?|docs?|tooling)$/i.test(typed[2] || '')) kind = 'technical'; breaking = !!typed[3]; for (const [pattern, loader] of loaderWords) if (typed[2] && pattern.test(typed[2])) loaders.push(loader); text = text.slice(typed[0].length); }
  kind ??= verbs.find(([pattern]) => pattern.test(text))?.[1] ?? null; if (/^v?\d+\.\d+[\w.+-]*$/.test(text)) kind = 'technical';
  return { kind, text: text.charAt(0).toUpperCase() + text.slice(1), breaking, loaders, release };
}

const dependencyKey = (item: DeclaredDependency) => item.owner + '\0' + item.modId;
const rangeWords = (range: string | string[] | null) => { const text = Array.isArray(range) ? range.join(' or ') : range; return text && text !== '*' ? text : 'any version'; };
const contentNames: Record<string, string> = { item: 'item', block: 'block', entity: 'creature or entity', enchantment: 'enchantment', effect: 'effect', biome: 'biome' };
/** What two versions of one small file say about the release, without reading anything into it. */
function facts(pair: FilePair, loaders: LoaderKind[], modules: string[], values: Record<string, string>): NoteBullet[] {
  const out: NoteBullet[] = [], say = (kind: NoteKind, text: string, note?: string) => out.push({ kind, text: redactText(fill(text, { values }), 400), loaders, modules, basis: 'files', commits: [], paths: [pair.path], ...(note ? { note } : {}) }), { path, before, after } = pair;
  if (/gradle\.properties$/.test(path)) {
    const old = parseProperties(before || '').value || {}, now = parseProperties(after || '').value || {};
    for (const key of new Set([...Object.keys(old), ...Object.keys(now)])) {
      const [a, b] = [old[key], now[key]]; if (a === b || !/version|range/i.test(key) || /token|secret|password|key$/i.test(key)) continue; const change = a === undefined ? `set to ${b}` : b === undefined ? `no longer set (was ${a})` : `${a} → ${b}`;
      if (/^(?:mod_?version|version)$/i.test(key)) say('technical', `Mod version ${change}`); else if (/^(?:minecraft|mc|neo|neoforge|forge|fabric(?:_loader|_api)?|loader|quilt(?:_loader)?)_?version(?:_range)?$/i.test(key)) say('compatibility', `${key} ${change}`); else say('technical', `${key} ${change}`, 'The version the build uses; what players need is in the packaged dependencies.');
    }
  } else if (/mods\.toml$|\.mod\.json$/.test(path)) {
    const read = (text: string | null) => text === null ? null : readDescriptor(text, path), old = read(before), now = read(after); if (!old || !now) { say('technical', `${path.split('/').at(-1)} ${old ? 'was removed' : 'was added'}`); return out; }
    const was = new Map(old.dependencies.map(item => [dependencyKey(item), item]));
    for (const item of now.dependencies) {
      const a = was.get(dependencyKey(item)); was.delete(dependencyKey(item)); const words = { required: 'Needs', optional: 'Works with', incompatible: 'Does not work with', discouraged: 'Advises against' }[item.relation];
      if (!a) say('compatibility', `${words} ${item.modId} ${rangeWords(item.versionRange)}`); else if (a.relation !== item.relation) say('compatibility', `${item.modId} is now ${item.relation} (was ${a.relation})`); else if (rangeWords(a.versionRange) !== rangeWords(item.versionRange)) say('compatibility', `${words} ${item.modId} ${rangeWords(item.versionRange)} (was ${rangeWords(a.versionRange)})`);
    }
    for (const item of was.values()) say('compatibility', `No longer declares ${item.modId} (was ${item.relation})`);
    if (rangeWords(old.loaderRange) !== rangeWords(now.loaderRange)) say('compatibility', `Loader range ${rangeWords(now.loaderRange)} (was ${rangeWords(old.loaderRange)})`);
  } else if (/lang\/en_us\.json$/.test(path)) {
    const old = (parseJson(before || '{}').value || {}) as Record<string, unknown>, now = (parseJson(after || '{}').value || {}) as Record<string, unknown>, added = new Map<string, string[]>(), removed = new Map<string, string[]>();
    const sort = (source: Record<string, unknown>, other: Record<string, unknown>, into: Map<string, string[]>) => { for (const [key, value] of Object.entries(source)) { if (Object.hasOwn(other, key) || typeof value !== 'string') continue; const parts = key.split('.'), kind = parts.length === 3 && contentNames[parts[0]] ? parts[0] : /\bconfig(?:uration)?\b/.test(key) && !/tooltip|comment|desc/i.test(key) ? 'setting' : ''; if (kind) into.set(kind, [...into.get(kind) || [], value]); } };
    sort(now, old, added); sort(old, now, removed);
    const list = (names: string[]) => names.slice(0, 12).join(', ') + (names.length > 12 ? ` and ${names.length - 12} more` : '');
    for (const [kind, names] of added) if (kind === 'setting') say('configuration', `New settings: ${list(names)}`); else say('feature', `New ${contentNames[kind]}${names.length > 1 ? ' names' : ' name'}: ${list(names)}`, 'Read from new names in the English language file.');
    for (const [kind, names] of removed) if (kind === 'setting') say('configuration', `Settings no longer named: ${list(names)}`); else say('migration', `Names no longer present (${contentNames[kind]}): ${list(names)}`, 'Check whether these were removed or renamed: existing worlds may hold them.');
  }
  return out;
}

/** Sorts a range into bullets. Commits that a later one takes back are listed apart, with the one that did. */
export function draftNotes(range: ReleaseRange, modules: ProjectModule[]): Draft {
  const place = placing(modules), bullets: NoteBullet[] = [], undone: Draft['undone'] = [], gone = new Set<string>(), silent: string[] = [];
  for (const commit of range.commits) if (commit.reverts && !gone.has(commit.id)) { const target = range.commits.find(item => item.id.startsWith(commit.reverts!)); if (target) { gone.add(target.id); gone.add(commit.id); undone.push({ commits: [target.id, commit.id], subject: redactText(target.subject, 200) }); } }
  for (const pair of range.pairs) { const { module, loaders } = place(pair.path); bullets.push(...facts(pair, loaders, module ? [module.id] : [], module?.properties || {})); }
  const seen = new Map<string, NoteBullet>();
  for (const commit of range.commits) {
    if (gone.has(commit.id) || commit.merge && !commit.files.length) continue;
    const subject = readSubject(commit.subject), shipped = commit.files.filter(file => !unshipped(file.path)), places = (shipped.length ? shipped : commit.files).map(file => place(file.path));
    const loaders = subject.loaders.length ? subject.loaders : [...new Set(places.flatMap(item => item.loaders))], ids = [...new Set(places.flatMap(item => item.module ? [item.module.id] : []))].slice(0, 8);
    let kind: NoteKind = subject.kind ?? 'change', note: string | undefined;
    if (!shipped.length && commit.files.length && !commit.moreFiles) kind = 'technical'; else if (kind === 'technical' && shipped.some(file => /\/(?:java|kotlin)\/|\/data\//.test(file.path))) note = 'This commit also changes code or data that players receive.';
    if (subject.breaking || commit.breaking) { kind = 'migration'; note = commit.breaking ? redactText(commit.breaking, 300) : 'Marked as a breaking change.'; } else if (kind !== 'technical' && /\bmigrat|\bdata ?fix|\bold worlds?\b|\bsave format\b/i.test(subject.text)) kind = 'migration'; else if ((kind === 'change' || kind === 'feature') && /\b(?:config|setting|option)s?\b/i.test(subject.text)) kind = 'configuration'; else if ((kind === 'change' || kind === 'feature') && /\bcompat(?:ibility|ible)?\b/i.test(subject.text)) kind = 'compatibility';
    if (/^(?:wip|update[sd]?|changes?|misc|stuff|fix(?:es)?|cleanup|\.+)$/i.test(subject.text)) { silent.push(commit.id); continue; }
    // The same words twice are one change made in two editions, or in two steps.
    const key = kind + '\0' + subject.text.toLowerCase(), old = seen.get(key);
    if (old) { old.commits.push(commit.id); old.loaders = [...new Set([...old.loaders, ...loaders])]; old.modules = [...new Set([...old.modules, ...ids])]; old.paths = [...new Set([...old.paths, ...shipped.map(file => file.path)])].slice(0, 8); continue; }
    const bullet: NoteBullet = { kind, text: subject.text, loaders, modules: ids, basis: 'commit', commits: [commit.id], paths: shipped.slice(0, 8).map(file => file.path), ...(note ? { note } : {}) }; seen.set(key, bullet); bullets.push(bullet);
  }
  const order = new Map(noteKinds.map((kind, index) => [kind, index])); bullets.sort((a, b) => order.get(a.kind)! - order.get(b.kind)!);
  return { bullets, undone, silent };
}
/** One edition's draft as Markdown. Technical lines stay out of it; they are listed with their evidence instead. */
export function draftMarkdown(draft: Draft, loader: LoaderKind, title: string): string {
  const own = draft.bullets.filter(item => item.kind !== 'technical' && (!item.loaders.length || item.loaders.includes(loader)));
  return [`## ${title}`, ...noteKinds.flatMap(kind => { const list = own.filter(item => item.kind === kind); return list.length ? ['', `### ${noteTitles[kind]}`, ...list.map(item => `- ${item.text}`)] : []; }), ...(own.length ? [] : ['', 'No change that players see was found in this range.'])].join('\n');
}
/** The section a project's own changelog has for a version, as it is written. */
export function changelogSection(text: string, version: string): { line: number; body: string } | null {
  const lines = text.split(/\r?\n/), escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), named = new RegExp(`^(#{1,4})\\s.*(?<![\\w.])v?${escaped}(?![\\w]|\\.\\d)`), start = lines.findIndex(line => named.test(line)); if (start < 0) return null;
  const depth = named.exec(lines[start])![1].length; let end = start + 1; while (end < lines.length && !(/^(#{1,6})\s/.exec(lines[end])?.[1].length! <= depth)) end++;
  return { line: start + 1, body: lines.slice(start + 1, end).join('\n').trim().slice(0, 60_000) };
}
export const commitOf = (range: ReleaseRange, id: string): RangeCommit | undefined => range.commits.find(item => item.id === id);
