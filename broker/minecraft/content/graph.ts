/**
 * One graph of what a pack defines: the data of every installed mod, data-pack folders, KubeJS data and scripts,
 * quests, and optionally the source, generated files or build of the linked mod in place of its installed copy.
 *
 * Each definition keeps the file it comes from. Which copy counts is settled per ID before anything is checked
 * against anything: a higher layer replaces a lower one, tags are merged, and script edits come last. Copies whose
 * order is not knowable stay side by side. A proposed edit can be laid over the files to check it before it exists.
 */
import type { JarIndex, JarRecord } from '../index.ts';
import { singularData } from '../locations.ts';
import type { ProjectModel } from '../modules.ts';
import { FolderPack, withZip, ZipPack, type PackSource } from '../packs.ts';
import { ConfinedRoot, ReadRefusal, type CoverageLog } from '../reader.ts';
import { readTag } from '../resources.ts';
import type { InstalledView } from '../workspace.ts';
import { ZipSecurityError } from '../zip-reader.ts';
import { readFileSync } from 'node:fs';
import { advancement, commands, conditionOf, full, itemId, loot, recipe, worldBlocks, type Advancement, type Commands, type Loot, type Problem, type Recipe, type Ref } from './datapacks.ts';
import { followScripts, matches, takes, type Edit, type Filter, type KubeResult, type ScriptFile, type ScriptKind } from './kubejs.ts';
import { parseJsonAny, parseSnbt } from './parse.ts';
import { namesAreKeys, readableNames, readQuests, type QuestBook } from './quests.ts';

const CONTENT_VERSION = 5;
export type Layer = { id: number; tier: number; name: string; prefix: string; kind: 'mod' | 'project' | 'pack' | 'kubejs'; /** Written for this pack or project, so findings about it are the user's to fix. */ authored: boolean; order: string };
export type Place = { target: string; path: string; line?: number };
export type TagFile = { registry: string; id: string; replace: boolean; values: string[] };
/** What one pack of files defines. Block tables that only drop their own block are kept as a list of names. */
export type Content = { recipes: [recipe: Recipe, path: string][]; conditional: [id: string, path: string, json: string][]; tags: [tag: TagFile, path: string][]; loot: [table: Loot, path: string][]; self: string[]; advancements: [Advancement, string][]; quiet: string[]; functions: [Commands, string][]; world: string[]; modifiers: [item: Ref, path: string][]; problems: Problem[]; misplaced: string[]; files: number };
const empty = (): Content => ({ recipes: [], conditional: [], tags: [], loot: [], self: [], advancements: [], quiet: [], functions: [], world: [], modifiers: [], problems: [], misplaced: [], files: 0 });

type Vanilla = { items: Set<string>; itemTags: Set<string>; blockTags: Set<string> };
let vanillaTable: Record<string, { items: string; itemTags: string; blockTags: string }> | null = null; const vanillaSets = new Map<string, Vanilla>();
/** Item and tag names of a game release, or null for a release PAL has no list for. */
export function vanillaIds(version: string | null): Vanilla | null {
  if (!version) return null; vanillaTable ??= JSON.parse(readFileSync(new URL('./vanilla-ids.json', import.meta.url), 'utf8')) as NonNullable<typeof vanillaTable>;
  if (!Object.hasOwn(vanillaTable, version)) return null; let sets = vanillaSets.get(version); if (!sets) { const row = vanillaTable[version], set = (text: string) => new Set(text.split(' ')); sets = { items: set(row.items), itemTags: set(row.itemTags), blockTags: set(row.blockTags) }; vanillaSets.set(version, sets); } return sets;
}

/** What a data file is: its kind and ID, or `misplaced` when only another game version reads that folder. */
export function dataFile(path: string, singular: boolean | null): { kind: 'recipe' | 'tag' | 'loot' | 'advancement' | 'function' | 'world' | 'modifier' | 'other' | 'misplaced'; id: string; registry?: string } | null {
  const match = /^data\/([a-z0-9_.-]+)\/(.+)\.(json|mcfunction)$/.exec(path); if (!match) return null; const [, namespace, rest, type] = match, folder = rest.slice(0, rest.indexOf('/')), below = rest.slice(folder.length + 1), at = { id: namespace + ':' + below };
  const pair = ({ recipes: ['recipe', false], recipe: ['recipe', true], loot_tables: ['loot', false], loot_table: ['loot', true], advancements: ['advancement', false], advancement: ['advancement', true], functions: ['function', false], function: ['function', true] } as Record<string, ['recipe' | 'loot' | 'advancement' | 'function', boolean]>)[folder];
  if (pair) return (type === 'mcfunction') !== (pair[0] === 'function') ? null : { kind: singular !== null && pair[1] !== singular ? 'misplaced' : pair[0], ...at };
  if (type !== 'json') return null;
  if (folder === 'tags') { const tag = /^(items?|blocks?|fluids?|entity_types?)\/(.+)$/.exec(below); if (!tag) return { kind: 'other', id: namespace + ':' + below }; return { kind: singular !== null && !tag[1].endsWith('s') !== singular ? 'misplaced' : 'tag', id: namespace + ':' + tag[2], registry: tag[1].replace(/s$/, '') }; }
  if (folder === 'worldgen') return /^(?:configured_feature|processor_list|noise_settings|configured_carver)\//.test(below) ? { kind: 'world', ...at } : null;
  return { kind: folder === 'loot_modifiers' ? 'modifier' : 'other', ...at };
}
const itemKeys = /^(?:items?|addition|output|result|stack|replacement|loot|id|name)$/i;
/** Items a loot modifier names. Their conditions and chances belong to the mod that reads them. */
function named(value: any, out = new Set<string>(), key = '', depth = 0): Set<string> { if (depth > 12 || out.size > 200) return out; if (typeof value === 'string') { if (itemKeys.test(key) && itemId.test(value)) out.add(value); } else if (Array.isArray(value)) for (const item of value) named(item, out, key, depth + 1); else if (value && typeof value === 'object') for (const [name, item] of Object.entries(value)) if (name !== 'conditions' && name !== 'type') named(item, out, name, depth + 1); return out; }

/** Reads the data of one pack. Only files the game version reads count; malformed ones are named with their line. */
export async function readContent(pack: PackSource, singular: boolean | null, signal: AbortSignal | undefined, options: { mods: Set<string> | null; authored: boolean; names?: string[] }): Promise<Content> {
  const out = empty(), names = options.names ?? (await pack.files('data', 60_000)).paths; let work = 0;
  for (const path of names) {
    const what = dataFile(path, singular); if (!what) continue; if (what.kind === 'misplaced') { if (out.misplaced.length < 400) out.misplaced.push(path); continue; } if (what.kind === 'other' && !options.authored) continue; out.files++;
    if (++work % 64 === 0) { await new Promise(resolve => setImmediate(resolve)); signal?.throwIfAborted(); }
    let text: string; try { const data = await pack.read(path); if (!data) continue; text = data.toString('utf8'); } catch (error: any) { if (!(error instanceof ReadRefusal || error instanceof ZipSecurityError) || error.code === 'budget') throw error; out.problems.push({ path, line: 1, message: error.message }); continue; }
    if (what.kind === 'function') { const found = commands(what.id, text); if (options.authored || found.gives.length) out.functions.push([found, path]); else out.quiet.push('function ' + what.id); continue; }
    if (what.kind === 'world') { for (const block of worldBlocks(text)) if (!block.startsWith('minecraft:')) out.world.push(block); continue; }
    let json: any; try { json = JSON.parse(text); } catch { const parsed = parseJsonAny(text), problem = parsed.diagnostics.find(item => item.severity === 'error') ?? parsed.diagnostics[0]; if (out.problems.length < 400) out.problems.push({ path, line: problem?.line ?? 1, message: problem?.message || 'This is not valid JSON' }); if (!parsed.ok) continue; json = parsed.value; }
    if (!json || typeof json !== 'object' || Array.isArray(json)) { if (what.kind !== 'other') out.problems.push({ path, line: 1, message: 'This file must hold an object' }); continue; }
    switch (what.kind) {
      case 'recipe': if (!Object.keys(json).length) { out.conditional.push([what.id, path, '{}']); break; } if (conditionOf(json, null) || /conditional$/.test(String(json.type))) { out.conditional.push([what.id, path, text.length < 60_000 ? JSON.stringify(json) : '{}']); break; } for (const item of recipe(what.id, json, null)) out.recipes.push([item, path]); break;
      case 'tag': { const tag = readTag(json); if (tag.problem) { out.problems.push({ path, line: 1, message: tag.problem }); break; } const removed = Array.isArray(json.remove) ? json.remove : []; out.tags.push([{ registry: what.registry!, id: what.id, replace: tag.replace, values: [...tag.values.map(item => (item.id[0] === '#' ? '#' + full(item.id.slice(1)) : full(item.id)) + (item.required ? '' : '?')), ...removed.filter((item: unknown) => typeof item === 'string').map((item: string) => '-' + item)] }, path]); break; }
      case 'loot': { const table = loot(what.id, json), own = /^([^:]+):blocks\/(.+)$/.exec(what.id); if (!options.authored && own && table.items.length === 1 && !table.tables.length && table.items[0][0] === own[1] + ':' + own[2]) out.self.push(table.items[0][0]); else if (options.authored || table.items.length || table.tables.length || table.opaque) out.loot.push([table, path]); else out.quiet.push('loot ' + what.id); break; }
      case 'advancement': { const found = advancement(what.id, json); if (options.authored || found.loot.length) out.advancements.push([found, path]); else out.quiet.push('advancement ' + what.id); break; }
      case 'modifier': for (const item of named(json)) out.modifiers.push([item, path]); break;
    }
  }
  return out;
}

/** Files of a folder as they would be with a proposed edit applied. Nothing is written. */
export type Draft = { path: string; content: string | null }[];
export class Files {
  private readonly pack: FolderPack; private readonly edits: Map<string, string | null>; readonly root: ConfinedRoot;
  constructor(root: ConfinedRoot, coverage: CoverageLog, signal?: AbortSignal, draft: Draft = []) { this.root = root; this.pack = new FolderPack(root, '', undefined, signal, coverage); this.edits = new Map(draft.map(item => [item.path, item.content])); }
  async list(prefix: string, limit = 60_000): Promise<string[]> { const { paths } = await this.pack.files(prefix, limit); if (!this.edits.size) return paths; const all = new Set(paths); for (const [path, content] of this.edits) if (path.startsWith(prefix + '/')) { if (content === null) all.delete(path); else all.add(path); } return [...all].sort(); }
  async read(path: string, max?: number): Promise<Buffer | null> { const edit = this.edits.get(path); return edit === undefined ? await this.pack.read(path, max) : edit === null ? null : Buffer.from(edit); }
  async text(path: string, max = 4 * 1024 * 1024): Promise<string | null> { return (await this.read(path, max))?.toString('utf8') ?? null; }
  /** One folder as a pack of its own. */
  below(base: string, name: string): PackSource { return { name, location: this.root.path + '/' + base, read: (path, max) => this.read(base + '/' + path, max), files: async (prefix, limit) => ({ paths: (await this.list(base + (prefix ? '/' + prefix : ''), limit)).map(path => path.slice(base.length + 1)), truncated: false }) }; }
}

export type State = 'on' | 'maybe' | 'off';
export type Known = { recipe: Recipe; layer: Layer; path: string; line?: number; state: State; /** Why it is off, or may be. */ why?: string; by?: Place; /** Script lines that rewrote it. */ changed?: Place[]; script?: true };
export type TagState = { registry: string; id: string; files: { layer: Layer; path: string; tag: TagFile }[]; edits: Extract<Edit, { op: 'tag' }>[]; members: Set<Ref>; open: boolean };
export type Graph = {
  layers: Layer[]; mods: Set<string>; mcVersion: string | null; labels: { pack: string; project: string }; vanilla: Vanilla | null;
  recipes: Map<string, Known[]>; /** Copies another one replaced. */ replaced: Map<string, Known[]>; tags: Map<string, TagState>; loot: Map<string, { table: Loot; layer: Layer; path: string }[]>; selfDrops: Set<string>; advancements: Map<string, { value: Advancement; layer: Layer; path: string }[]>; ids: Set<string>;
  functions: { value: Commands; layer: Layer; path: string }[]; world: Set<string>; modifiers: { item: Ref; layer: Layer; path: string }[]; problems: (Problem & { layer: Layer })[]; misplaced: { layer: Layer; path: string }[];
  scripts: KubeResult & { layer: Layer | null }; quests: QuestBook | null; questProblems: (Problem & Place)[]; items: Map<string, string>; registered: Extract<Edit, { op: 'register' }>[];
  /** Whether a tag's real content includes more than these files show, because the game or loader also fills it. */ outside(tag: string): boolean;
  has(ref: Ref, registry?: string): boolean | null; members(tag: string, registry?: string): Set<Ref>; place(layer: Layer, path: string, line?: number): Place;
};
export type GraphInput = { pack?: InstalledView | null; project?: { root: ConfinedRoot; label: string; model: ProjectModel; built: { rel: string; meta: JarRecord['meta'] }[] } | null; view: 'installed' | 'source' | 'generated' | 'packaged'; mcVersion: string | null; draft?: Draft };
export const packFolders = ['datapacks', 'global_packs/required_data', 'global_packs/optional_data', 'config/openloader/data', 'openloader/data', 'config/openloader/packs', 'config/paxi/datapacks'];
const vanillaMaterial = /iron|gold|copper|netherite|diamond|emerald|lapis|quartz|redstone|glowstone|coal|amethyst|prismarine|wood|plank|log|stick|stone|cobble|sand|glass|wool|dye|leather|string|feather|bone|egg|seed|crop|slime|ender|nether|obsidian|chest|barrel|gunpowder|brick|gravel|mushroom|food|meat|fish|bread|tools?$|armors?|bucket|water|milk|sword|pickaxe|shovel|axe|hoe|bow|shield|shears|bookshel|workbench|furnace|concrete|terracotta|honey|flower|sapling|leaves|bed|candle|paper|book|sugar|wheat|carrot|potato|beetroot|melon|pumpkin|ice|clay|dirt|storage_blocks$|ingots$|nuggets$|gems$|dusts$|ores$|rods/;

export async function buildGraph(index: JarIndex, input: GraphInput, coverage: CoverageLog, signal?: AbortSignal): Promise<Graph> {
  const { pack, project } = input, mcVersion = input.mcVersion, singular = singularData(mcVersion), layers: Layer[] = [], strings = new Map<string, string>(), intern = (text: string) => strings.get(text) ?? (strings.set(text, text), text);
  const layer = (value: Omit<Layer, 'id'>): Layer => { const made = { id: layers.length, ...value }; layers.push(made); return made; }, projectMods = new Set(project && input.view !== 'installed' ? [...project.model.modules.flatMap(module => module.modIds), ...project.built.flatMap(jar => jar.meta.modIds)] : []);
  const mods = new Set<string>([...pack?.jars.flatMap(jar => jar.meta.modIds) || [], ...projectMods, ...project?.model.modules.flatMap(module => module.modIds) || [], 'minecraft', ...(pack ? [pack.loader] : [])]);
  const contents: { layer: Layer; content: Content }[] = [], items = new Map<string, string>(), problems: Graph['problems'] = [], misplaced: Graph['misplaced'] = [];
  const learn = (names: string[], from: string) => { for (const name of names) { const match = /^assets\/([a-z0-9_.-]+)\/(?:models\/item|items|blockstates)\/(.+)\.json$/.exec(name); if (match) { const id = match[1] + ':' + match[2]; if (!items.has(id)) items.set(id, from); } } };

  const jarContent = async (root: ConfinedRoot, jar: { rel: string; meta: JarRecord['meta'] }, made: Layer) => {
    const names = index.names(root.path + (jar.rel ? '/' + jar.rel : '')); learn(names, jar.meta.primaryModId || jar.meta.fileName);
    const wanted = names.filter(name => name.startsWith('data/')); if (!wanted.length) return;
    try { contents.push({ layer: made, content: await index.fact(jar.meta.sha256, `content:${singular === null ? 'b' : singular ? 's' : 'p'}`, CONTENT_VERSION, async () => await withZip(root, jar.rel, async archive => await readContent(new ZipPack(archive, '', '', ''), singular, signal, { mods: null, authored: false, names: wanted }), signal)) }); } catch (error) { coverage.failed(jar.rel, error); }
  };
  if (pack) for (const jar of pack.jars) { if (jar.meta.modIds.some(id => projectMods.has(id))) continue; await jarContent(pack.root, jar, layer({ tier: 1, name: jar.meta.displayName || jar.meta.primaryModId || jar.meta.fileName, prefix: jar.meta.fileName, kind: 'mod', authored: false, order: '' })); }
  // The linked mod: its source, only its generated files, or the JAR it built, in place of the installed copy.
  if (project && (input.view !== 'installed' || !pack)) {
    if (input.view === 'packaged') { const seen = new Set<string>(); for (const jar of project.built) { const id = jar.meta.primaryModId; if (!id || jar.meta.isAuxiliary || seen.has(id) || pack && !jar.meta.loaders.includes(pack.loader)) continue; seen.add(id); await jarContent(project.root, jar, layer({ tier: 1, name: `${id} (built)`, prefix: jar.meta.fileName, kind: 'project', authored: true, order: '' })); } }
    else {
      const files = new Files(project.root, coverage, signal, pack ? [] : input.draft);
      for (const module of project.model.modules) for (const [folder, generated] of [...module.sourceSets.filter(set => set.resources && !/test/i.test(set.name) && set.name !== 'generated').map(set => [`src/${set.name}/resources`, false] as const), ['src/generated/resources', true] as const]) {
        if (!generated && input.view === 'generated') continue; const base = (module.path ? module.path + '/' : '') + folder; if (!await project.root.isFolder(base, signal)) continue;
        const from = files.below(base, base); learn((await from.files('assets')).paths, project.label); contents.push({ layer: layer({ tier: 1, name: `${project.label} ${generated ? 'generated files' : 'source'}`, prefix: base, kind: 'project', authored: true, order: module.id }), content: await readContent(from, singular, signal, { mods, authored: true }) });
      }
    }
  }
  const packFiles = pack && !pack.root.isFile ? new Files(pack.root, coverage, signal, input.draft) : null, at = (path: string) => pack?.game ? pack.game + '/' + path : path;
  let kube: Layer | null = null; const scriptFiles: ScriptFile[] = []; let quests: QuestBook | null = null; const questProblems: Graph['questProblems'] = [];
  if (pack && packFiles) {
    for (const folder of packFolders) {
      let listed; try { listed = await pack.root.list(at(folder), signal); } catch (error) { if (!(error instanceof ReadRefusal)) throw error; if (!['missing', 'not-a-folder'].includes(error.code)) coverage.failed(at(folder), error); continue; }
      for (const entry of listed.entries) {
        const kind = entry.kind === 'link' ? await pack.root.kind(entry.path, signal) : entry.kind, made = (): Layer => layer({ tier: 3, name: entry.name, prefix: entry.path, kind: 'pack', authored: true, order: '' });
        try {
          if (kind === 'folder') { const from = packFiles.below(entry.path, entry.name); if (!await pack.root.isFolder(entry.path + '/data', signal)) continue; learn((await from.files('assets')).paths, entry.name); contents.push({ layer: made(), content: await readContent(from, singular, signal, { mods, authored: true }) }); }
          else if (kind === 'file' && /\.zip$/i.test(entry.name)) { const own = made(); contents.push({ layer: own, content: await withZip(pack.root, entry.path, async archive => await readContent(new ZipPack(archive, '', entry.name, ''), singular, signal, { mods, authored: true }), signal) }); }
        } catch (error) { coverage.failed(entry.path, error); }
      }
    }
    kube = layer({ tier: 4, name: 'KubeJS', prefix: at('kubejs'), kind: 'kubejs', authored: true, order: '' });
    const all = await pack.root.isFolder(at('kubejs'), signal) ? await packFiles.list(at('kubejs')) : (input.draft || []).filter(item => item.content !== null && item.path.startsWith(at('kubejs/'))).map(item => item.path), base = at('kubejs') + '/';
    const inside = all.map(path => path.slice(base.length)); learn(inside, 'KubeJS'); if (inside.some(path => path.startsWith('data/'))) contents.push({ layer: kube, content: await readContent(packFiles.below(at('kubejs'), 'kubejs'), singular, signal, { mods, authored: true, names: inside.filter(path => path.startsWith('data/')) }) });
    for (const path of inside) { const match = /^(startup|server|client)_scripts\/.+\.(?:js|ts)$/.exec(path); if (!match || path.endsWith('.d.ts')) continue; try { const text = await packFiles.text(base + path, 2 * 1024 * 1024); if (text !== null) { scriptFiles.push({ path: base + path, kind: match[1] as ScriptKind, text }); coverage.seen(); coverage.read(); } } catch (error) { coverage.failed(base + path, error); } }
    const questBase = at('config/ftbquests/quests') + '/', found = await pack.root.isFolder(at('config/ftbquests/quests'), signal) ? (await packFiles.list(at('config/ftbquests/quests'))).filter(path => path.endsWith('.snbt')) : (input.draft || []).filter(item => item.content !== null && item.path.startsWith(questBase)).map(item => item.path);
    if (found.length) {
      const parsed = []; for (const path of found) try { const text = await packFiles.text(path, 8 * 1024 * 1024); if (text === null) continue; coverage.seen(); coverage.read(); const one = parseSnbt(text); for (const item of one.diagnostics.slice(0, 4)) questProblems.push({ target: pack.label, path, line: item.line, message: item.message }); parsed.push({ path, rel: path.slice(questBase.length), parsed: one }); await new Promise(resolve => setImmediate(resolve)); signal?.throwIfAborted(); } catch (error) { coverage.failed(path, error); }
      quests = readQuests(parsed); const english = new Map<string, string>();
      if (namesAreKeys(quests)) for (const path of inside.filter(name => /^assets\/[^/]+\/lang\/en_us\.json$/.test(name)).slice(0, 60)) try { for (const [key, value] of Object.entries(JSON.parse(await packFiles.text(base + path, 8 * 1024 * 1024) || '{}'))) if (typeof value === 'string') english.set(key, value); } catch (error) { signal?.throwIfAborted(); coverage.failed(base + path, error); }
      readableNames(quests, english);
    }
  }

  // Everything one below the other, lowest first.
  const byRecipe = new Map<string, Known[]>(), tagStates = new Map<string, TagState>(), lootAll: Graph['loot'] = new Map(), advancements: Graph['advancements'] = new Map(), functions: Graph['functions'] = [], world = new Set<string>(), modifiers: Graph['modifiers'] = [], ids = new Set<string>(), selfDrops = new Set<string>();
  const push = <T>(map: Map<string, T[]>, key: string, value: T) => { const same = map.get(key); if (same) same.push(value); else map.set(key, [value]); };
  for (const { layer: own, content } of contents) {
    coverage.seen(content.files); coverage.read(content.files);
    const add = (item: Recipe, path: string) => { ids.add('recipe ' + item.id); push(byRecipe, item.id, { recipe: { ...item, id: intern(item.id), type: intern(item.type), out: item.out.map(([id, count]): [Ref, number] => [intern(id), count]), in: item.in.map(slot => slot.map(intern)) }, layer: own, path, state: item.off ? 'off' : item.cond ? 'maybe' : 'on', ...(item.cond ? { why: `Its load condition ${item.off ? 'is not met' : 'cannot be decided from files'}: ${item.cond}` } : {}) }); };
    for (const [item, path] of content.recipes) add(item, path);
    // Conditions were kept as written, because the answer depends on which mods are installed here.
    for (const [id, path, json] of content.conditional) { const found = recipe(id, JSON.parse(json), pack || own.authored ? mods : null); if (found.length) for (const item of found) add(item, path); else push(byRecipe, id, { recipe: { id, type: 'empty', out: [], in: [], exact: true }, layer: own, path, state: 'off', why: 'The file is empty, which removes the recipe' }); }
    for (const [tag, path] of content.tags) { const key = tag.registry + ' ' + tag.id; let state = tagStates.get(key); if (!state) tagStates.set(key, state = { registry: tag.registry, id: tag.id, files: [], edits: [], members: new Set(), open: false }); state.files.push({ layer: own, path, tag: { ...tag, values: tag.values.map(intern) } }); }
    for (const [table, path] of content.loot) { ids.add('loot ' + table.id); push(lootAll, table.id, { table, layer: own, path }); } for (const id of content.self) { selfDrops.add(id); ids.add('loot ' + id.replace(':', ':blocks/')); } for (const id of content.quiet) ids.add(id);
    for (const [value, path] of content.advancements) { ids.add('advancement ' + value.id); push(advancements, value.id, { value, layer: own, path }); } for (const [value, path] of content.functions) { ids.add('function ' + value.id); functions.push({ value, layer: own, path }); }
    for (const block of content.world) world.add(intern(block)); for (const [item, path] of content.modifiers) modifiers.push({ item, layer: own, path }); for (const item of content.problems) problems.push({ ...item, layer: own }); for (const path of content.misplaced) if (own.authored) misplaced.push({ layer: own, path });
  }
  const recipes: Graph['recipes'] = new Map(), replaced: Graph['replaced'] = new Map();
  for (const [id, copies] of byRecipe) { const top = Math.max(...copies.map(item => item.layer.tier)), kept = copies.filter(item => item.layer.tier === top); recipes.set(id, kept); if (kept.length < copies.length) replaced.set(id, copies.filter(item => item.layer.tier < top)); }
  for (const [id, copies] of lootAll) { const top = Math.max(...copies.map(item => item.layer.tier)); if (copies.some(item => item.layer.tier < top)) lootAll.set(id, copies.filter(item => item.layer.tier === top)); }

  // Scripts. Tag edits first, because recipe filters can name a tag.
  const scripts = { ...followScripts(scriptFiles, { mods: pack ? mods : null }), layer: kube }, registered = scripts.edits.filter((edit): edit is Extract<Edit, { op: 'register' }> => edit.op === 'register');
  /** An entity, effect or other builder can register an item next to itself, such as a spawn egg, under its own or a longer name. */
  const companions = registered.filter(edit => edit.id[0] !== '?' && !/^(?:item|block|fluid)$/.test(edit.registry)).map(edit => edit.id);
  for (const edit of registered) if (edit.id[0] !== '?' && /^(?:item|block|fluid)$/.test(edit.registry)) { items.set(edit.id, 'KubeJS'); if (edit.registry === 'fluid') items.set(edit.id + '_bucket', 'KubeJS'); }
  for (const edit of scripts.edits) if (edit.op === 'tag' && edit.tag[0] !== '?') { const registry = edit.registry.replace(/^.*\//, ''), key = registry + ' ' + edit.tag; let state = tagStates.get(key); if (!state) tagStates.set(key, state = { registry, id: edit.tag, files: [], edits: [], members: new Set(), open: false }); state.edits.push(edit); }
  const vanilla = vanillaIds(mcVersion), resolved = new Set<string>();
  const members = (id: string, registry = 'item', trail: string[] = []): Set<Ref> => {
    const key = registry + ' ' + id, state = tagStates.get(key); if (!state) return new Set(); if (resolved.has(key)) return state.members; if (trail.includes(key)) return state.members;
    const found = new Set<Ref>(), take = (value: string, from: string[]) => { const ref = value.replace(/\?$/, ''); if (ref[0] === '#') { const inner = members(ref.slice(1), registry, from); if (tagStates.get(registry + ' ' + ref.slice(1))?.open || !tagStates.has(registry + ' ' + ref.slice(1))) state.open = true; for (const item of inner) found.add(item); } else found.add(ref); }, next = [...trail, key];
    const ordered = [...state.files].sort((a, b) => a.layer.tier - b.layer.tier), last = ordered.findLastIndex(item => item.tag.replace); for (const { tag } of last > 0 ? ordered.filter((item, position) => position >= last || item.layer.tier === ordered[last].layer.tier && !item.tag.replace) : ordered) { for (const value of tag.values) if (value[0] !== '-') take(value, next); for (const value of tag.values) if (value[0] === '-') found.delete(value.slice(1)); }
    for (const edit of state.edits) { if (edit.when.length) { state.open = true; if (edit.how !== 'add') continue; } if (edit.how === 'clear') found.clear(); else for (const value of edit.values) { if (typeof value !== 'string') { if ('text' in value) { const text = full(value.text); if (edit.how === 'add') found.add(text); else found.delete(text); } else { state.open = true; if (edit.how === 'remove') for (const item of [...found]) if (matches(value, item) === true) found.delete(item); } continue; } if (value[0] === '?' || value[0] === '@') { state.open = true; if (value[0] === '@' && edit.how === 'remove') for (const item of [...found]) if (item.startsWith(value.slice(1) + ':')) found.delete(item); continue; } if (edit.how === 'add') take(value, next); else if (value[0] === '#') for (const item of members(value.slice(1), registry, next)) found.delete(item); else found.delete(value); } }
    if (!trail.length || !state.files.some(item => item.tag.values.some(value => value[0] === '#'))) resolved.add(key); state.members = found; return found;
  };
  for (const state of tagStates.values()) members(state.id, state.registry);
  const inTag = (tag: string, item: string) => members(tag).has(item);
  applyScripts(recipes, scripts.edits, kube, pack?.label || '', inTag);

  // Names of items that appear as real content of a mod count as existing even without a model of that name.
  const squash = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, ''), nested = pack ? pack.jars.flatMap(jar => jar.meta.embedded.map(item => squash(item.path.split('/').at(-1)! + item.id))) : [], inside = new Map<string, boolean>();
  /** A mod carried inside another JAR is not opened, so its names stay unknown rather than missing. */
  const carried = (space: string) => { let known = inside.get(space); if (known === undefined) inside.set(space, known = nested.some(name => name.includes(squash(space)))); return known; };
  const installedSpaces = new Set([...items.keys()].map(id => id.split(':')[0])); for (const block of selfDrops) if (!items.has(block)) items.set(block, block.split(':')[0]);
  for (const list of byRecipe.values()) for (const { recipe: item, layer: own } of list) if (own.kind === 'mod') for (const [id] of item.out) if (itemId.test(id) && !items.has(id) && mods.has(id.split(':')[0])) items.set(id, own.name);
  const labels = { pack: pack?.label || '', project: project?.label || '' }, outside = (tag: string) => { const [namespace, path] = tag.split(':'); return namespace === 'minecraft' || /^(?:forge|neoforge|c|fabric|quilt)$/.test(namespace) && (!tagStates.has('item ' + tag) || vanillaMaterial.test(path)); };
  return {
    layers, mods, mcVersion, labels, vanilla, recipes, replaced, tags: tagStates, loot: lootAll, selfDrops, advancements, ids, functions, world, modifiers, problems, misplaced, scripts, quests, questProblems, items, registered, outside,
    has(ref, registry = 'item') {
      if (ref[0] === '?' || ref[0] === '@') return null;
      if (ref[0] === '#') { const id = ref.slice(1); if (tagStates.has(registry + ' ' + id)) return true; const [namespace] = id.split(':'); if (namespace === 'minecraft') return vanilla ? (registry === 'block' ? vanilla.blockTags : vanilla.itemTags).has(id.slice(10)) : null; return /^(?:forge|neoforge|c|fabric|quilt)$/.test(namespace) || !pack ? null : false; }
      const [namespace, path] = ref.split(':'); if (namespace === 'minecraft') return vanilla ? vanilla.items.has(path) || (registry !== 'item' ? null : false) : null; if (items.has(ref)) return true; if (companions.some(id => ref === id || ref.startsWith(id + '_'))) return null;
      // Without a pack only the project's own names are known; a mod that shows no item names at all cannot be judged.
      if (!pack && !projectMods.has(namespace)) return null; if (!mods.has(namespace) && !installedSpaces.has(namespace)) return pack && !carried(namespace) ? false : null; return installedSpaces.has(namespace) ? false : null;
    },
    members: (tag, registry = 'item') => members(tag, registry), place: (own, path, line) => ({ target: own.kind === 'project' ? labels.project : labels.pack, path: own.kind === 'mod' || own.kind === 'project' && own.prefix.endsWith('.jar') ? `${own.prefix}!/${path}` : own.prefix.endsWith('.zip') ? `${own.prefix}!/${path}` : path.startsWith(own.prefix + '/') ? path : `${own.prefix}/${path}`, ...(line ? { line } : {}) }),
  };
}

/** Script edits in their order. Removals and rewrites reach the data packs' recipes; ones a script adds are left alone. */
function applyScripts(recipes: Graph['recipes'], edits: Edit[], kube: Layer | null, label: string, inTag: (tag: string, item: string) => boolean) {
  const all: Known[] = [...recipes.values()].flat(), byOut = new Map<string, Known[]>(); for (const item of all) for (const [id] of item.recipe.out) { const same = byOut.get(id); if (same) same.push(item); else byOut.set(id, [item]); }
  /** Only the recipes a filter can match, when its text says which. */
  const candidates = (filter: Filter): Known[] => { if (filter.any && Object.keys(filter).length === 1) return [...new Set(filter.any.flatMap(candidates))]; if (filter.id && 'text' in filter.id) return recipes.get(full(filter.id.text)) || []; if (filter.output && 'text' in filter.output && !/^[#@*]/.test(filter.output.text)) { const id = full(filter.output.text), direct = byOut.get(id) || [], tagged = [...byOut].filter(([ref]) => ref[0] === '#' && inTag(ref.slice(1), id)).flatMap(([, list]) => list); return tagged.length ? [...direct, ...tagged] : direct; } return all; };
  const added: Known[] = [];
  for (const edit of edits) {
    const by: Place = { target: label, path: edit.file, line: edit.line }, when = edit.when.length ? edit.when.join(' and ') : '';
    if (edit.op === 'recipe' && kube) added.push({ recipe: edit.recipe, layer: kube, path: edit.file, line: edit.line, script: true, state: edit.recipe.off ? 'off' : when || edit.recipe.cond ? 'maybe' : 'on', ...(when || edit.recipe.cond ? { why: when ? `Added only when ${when}` : edit.recipe.cond } : {}) });
    else if (edit.op === 'remove') for (const item of candidates(edit.filter)) { if (item.state === 'off') continue; const hit = takes(edit.filter, item.recipe, inTag); if (hit && !when) { item.state = 'off'; item.why = 'A script removes it'; item.by = by; } else if (hit && item.state === 'on') { item.state = 'maybe'; item.why = `A script removes it when ${when}`; item.by = by; } }
    else if (edit.op === 'replace') for (const item of Object.keys(edit.filter).length ? candidates(edit.filter) : all) {
      if (Object.keys(edit.filter).length && takes(edit.filter, item.recipe, inTag) !== true) continue; const swap = (ref: Ref) => matches(edit.from, ref, inTag) === true ? edit.to : ref; if (when && (edit.what === 'input' ? item.recipe.in.flat() : item.recipe.out.map(([id]) => id)).some(ref => swap(ref) !== ref)) { (item.changed ||= []).push(by); continue; }
      if (edit.what === 'input') { if (item.recipe.in.some(slot => slot.some(ref => swap(ref) !== ref))) { item.recipe = { ...item.recipe, in: item.recipe.in.map(slot => slot.some(ref => swap(ref) !== ref) ? [edit.to] : slot) }; (item.changed ||= []).push(by); } }
      else if (item.recipe.out.some(([id]) => swap(id) !== id)) { item.recipe = { ...item.recipe, out: item.recipe.out.map(([id, count]) => [swap(id), count]) }; (item.changed ||= []).push(by); }
    }
  }
  // A script recipe with the ID of a data-pack recipe takes its place.
  for (const item of added) { const same = recipes.get(item.recipe.id); if (!same) recipes.set(item.recipe.id, [item]); else { for (const other of same) if (!other.script && other.state !== 'off' && item.state === 'on') { other.state = 'off'; other.why = 'A script adds a recipe with the same ID'; other.by = { target: label, path: item.path, line: item.line }; } same.push(item); } }
}
