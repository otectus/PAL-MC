/**
 * Which copies of a resource exist, which of them take part, and what follows from that. Activation is settled
 * before order, and order before a winner: a copy whose pack is not known to be enabled, or two copies at the
 * same position, leave the question open instead of being decided by the order they were found in. The source
 * of a linked mod is shown as a preview and never counted among installed files.
 */
import { detectIn } from './detect.ts';
import { parseJson, parseJsonAny, digestOf } from './content/parse.ts';
import type { PackFormat, PackMeta } from './descriptors.ts';
import { jarHooks, sourceHooks } from './hooks.ts';
import type { JarIndex } from './index.ts';
import { splitEntry } from './jars.ts';
import { accepts, dataDirAliases, formatsFor, parseResourceQuery, singularData, type ParsedResourceQuery } from './locations.ts';
import { readProject } from './modules.ts';
import { FolderPack, packMeta, withZip, ZipPack, type PackSource } from './packs.ts';
import { gameRootOf, loadsOn } from './parity.ts';
import { ConfinedRoot, CoverageLog, ReadRefusal } from './reader.ts';
import type { ProgrammaticHook, ResourceLayerEntry, ResourceResolution } from './types.ts';
import { ZipSecurityError } from './zip-reader.ts';
export { parseResourceQuery } from './locations.ts';

/** `resourcePacks:[...]` from options.txt, lowest priority first. Null when the line is missing or malformed. */
export function parseOptionsResourcePacks(content: string): string[] | null {
  for (const line of content.split(/\r?\n/)) if (line.startsWith('resourcePacks:')) {
    const parsed = parseJson(line.slice('resourcePacks:'.length).trim());
    return parsed.ok && Array.isArray(parsed.value) && parsed.value.every((item: unknown) => typeof item === 'string') ? parsed.value : null;
  }
  return null;
}

type Layer = ResourceLayerEntry & { data?: any; format?: PackFormat | null };
type Place = { kind: ResourceLayerEntry['sourceKind']; name: string; path: string; view: NonNullable<ResourceLayerEntry['view']>; state: NonNullable<ResourceLayerEntry['state']>; order: number | null; basis: string };
const isText = (path: string) => /\.(?:json|json5|mcmeta)$/i.test(path);

export type TagValue = { id: string; required: boolean };
export function readTag(value: any): { replace: boolean; values: TagValue[]; problem: string | null } {
  const bad = (problem: string) => ({ replace: false, values: [], problem });
  if (!value || typeof value !== 'object' || Array.isArray(value)) return bad('a tag must be an object');
  if (value.replace !== undefined && typeof value.replace !== 'boolean') return bad('"replace" must be true or false');
  if (!Array.isArray(value.values)) return bad(value.values === undefined ? '"values" is missing' : '"values" must be a list');
  const values: TagValue[] = [];
  for (const item of value.values) {
    const id = typeof item === 'string' ? item : item && typeof item === 'object' && typeof item.id === 'string' ? item.id : null;
    if (id === null || !/^#?(?:[a-z0-9_.-]+:)?[a-z0-9_./-]+$/.test(id)) return bad(`"values" holds an entry that is not an id: ${JSON.stringify(item)?.slice(0, 80)}`);
    values.push({ id, required: typeof item === 'string' || item.required !== false });
  }
  return { replace: value.replace === true, values, problem: null };
}
function layerOf(place: Place, path: string, data: Buffer, query: ParsedResourceQuery, format: PackFormat | null): Layer {
  const layer: Layer = { sourceKind: place.kind, state: place.state, view: place.view, basis: place.basis, sourceName: place.name, sourcePath: place.path, entryPath: path, orderIndex: place.order, enabled: place.state === 'active' ? true : place.state === 'disabled' ? false : null, sha256: digestOf(data), size: data.length, packFormat: format ? format.declared ?? format.min : null, format };
  if (!isText(path)) return { ...layer, syntaxNote: 'non_json' };
  const parsed = parseJsonAny(data.toString('utf8')), problem = parsed.diagnostics.find(item => item.severity === 'error');
  if (!parsed.ok) return { ...layer, state: 'unreadable', syntaxNote: 'invalid_json', problem: `line ${problem?.line ?? 1}: ${problem?.message || 'not valid JSON'}`, ...(query.isTag ? { replace: null } : {}) };
  layer.syntaxNote = parsed.relaxed ? 'non_strict_json' : 'strict_json'; layer.data = parsed.value;
  if (query.isTag) { const tag = readTag(parsed.value); if (tag.problem) return { ...layer, state: 'unreadable', replace: null, problem: tag.problem }; layer.replace = tag.replace; layer.tagValues = tag.values.map(item => item.id + (item.required ? '' : '?')); }
  if (/\/lang\/[^/]+\.json$/.test(path) && (!parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value))) return { ...layer, state: 'unreadable', problem: 'a language file must be an object' };
  return layer;
}
const refused = (error: unknown): { code: string; message: string } => { if (error instanceof ReadRefusal || error instanceof ZipSecurityError) return error; throw error; };

/** Copies one pack holds: the effective one, those only another version reads, and copies in overlays. */
async function fromPack(pack: PackSource, place: Place, query: ParsedResourceQuery, known: { meta: PackMeta | null; problem: string | null }, expected: number | null, coverage: CoverageLog): Promise<Layer[]> {
  const out: Layer[] = [], format = known.meta?.format || null;
  if (known.problem) coverage.skip(`${place.name}/pack.mcmeta`, known.problem);
  const read = async (path: string, state = place.state, basis = place.basis) => {
    coverage.seen();
    try { const data = await pack.read(path); coverage.read(); if (data) out.push(layerOf({ ...place, state, basis }, path, data, query, format)); return !!data; }
    catch (error) { const problem = refused(error); coverage.failed(`${place.name}/${path}`, error); out.push({ sourceKind: place.kind, state: 'unreadable', view: place.view, basis, sourceName: place.name, sourcePath: place.path, entryPath: path, orderIndex: place.order, enabled: null, sha256: '', size: 0, packFormat: null, problem: problem.message }); return true; }
  };
  const found: string[] = [];
  for (const path of query.candidatePaths) if (await read(path)) found.push(path);
  if (found.length > 1) for (const layer of out) if (layer.state === 'active') { layer.state = 'indeterminate'; layer.basis = 'Both folder spellings are present and the game version is unknown'; }
  for (const path of query.legacyPaths) await read(path, 'legacy_path', 'This folder name belongs to another game version and is not read here');
  for (const overlay of known.meta?.overlays || []) {
    const applies = expected === null || !overlay.format ? null : accepts(overlay.format, expected);
    for (const path of query.candidatePaths) {
      const at = overlay.directory + '/' + path; const before = out.length;
      if (!await read(at, applies === null ? 'indeterminate' : applies ? place.state : 'incompatible', applies === null ? 'It is unknown whether this overlay applies' : applies ? `Overlay ${overlay.directory} applies to this version` : `Overlay ${overlay.directory} is for other formats`)) continue;
      // An overlay that applies replaces the pack's own copy.
      if (applies && out.length > before) for (const layer of out.slice(0, before)) if (layer.state === 'active') { layer.state = 'disabled'; layer.enabled = false; layer.basis = `Replaced by overlay ${overlay.directory} in the same pack`; }
    }
  }
  return out;
}

const embeddedIds = (modIds: string[], root: string) => { const name = root.split('/').at(-1)!; return new Set([name, root, 'builtin/' + name, 'mod/' + name, ...modIds.flatMap(id => [`${id}:${name}`, `${id}/${name}`, `mod/${id}:${root}`, `mod/${id}:${name}`, `${id}:${root}`, `${id}_${name}`])]); };

export async function resolveResource(index: JarIndex, target: ConfinedRoot, mod: ConfinedRoot | null, input: { resourceId: string; domain?: 'assets' | 'data'; gameRoot?: string }, signal?: AbortSignal): Promise<ResourceResolution> {
  const identity = await detectIn(target, signal), coverage = new CoverageLog(), notes: string[] = [];
  let mcVersion = identity.mcVersion;
  if (!mcVersion && mod) mcVersion = (await detectIn(mod, signal)).mcVersion;
  const query = parseResourceQuery(input.resourceId, input.domain, mcVersion), row = formatsFor(mcVersion), expected = row ? row[query.domain === 'assets' ? 'resource' : 'data'] : null;
  const layers: Layer[] = [], hooks: ProgrammaticHook[] = []; let more = 0;
  let view: ResourceResolution['view'] = 'installed', options: string[] | null = null, optionsProblem = '';
  const note = (where: string, error: unknown) => { const problem = refused(error); notes.push(problem.code === 'outside' ? `SYMLINK_ESCAPE: ${where} points outside the approved folder and was not opened.` : `${where} was not read: ${problem.message}`); };

  if (['resource_pack', 'data_pack', 'pack_archive'].includes(identity.kind)) {
    const read = async (pack: PackSource) => {
      if (identity.kind !== 'pack_archive') { view = 'pack_contents'; layers.push(...await fromPack(pack, { kind: identity.kind === 'data_pack' ? 'data_pack' : 'resource_pack', name: identity.displayName || pack.name, path: pack.location, view: 'pack', state: 'active', order: 0, basis: 'The selected pack itself' }, query, await packMeta(pack), expected, coverage)); return; }
      view = 'export_overrides'; notes.push('This export lists its mods without containing them, so only its bundled overrides were searched.'); coverage.omit(1, 'mods-not-in-export');
      const roots = new Map<string, Place['kind']>(), files = await pack.files('', 60_000); if (files.truncated) coverage.omit(1, 'too-many-files');
      for (const path of files.paths) { const at = splitEntry(path); if (at?.root && [...query.candidatePaths, ...query.legacyPaths].includes(at.logical)) roots.set(at.root, query.domain === 'assets' ? 'resource_pack' : 'data_pack'); else if (/^(?:client-|server-)?overrides\/(?:mods|resourcepacks|datapacks)\/[^/]+\.(?:jar|zip)$/i.test(path)) coverage.skip(path, 'archive-inside-archive'); }
      for (const [root, kind] of roots) { const inner: PackSource = { name: root, location: pack.location + '!/' + root, read: (path, max) => pack.read(root + '/' + path, max), files: (prefix, limit) => pack.files(root + (prefix ? '/' + prefix : ''), limit) }; layers.push(...await fromPack(inner, { kind, name: root.replace(/^(?:client-|server-)?overrides\//, ''), path: inner.location, view: 'pack', state: 'indeterminate', order: null, basis: 'A bundled override. Whether it is enabled is decided by the installed instance' }, query, await packMeta(inner), expected, coverage)); }
    };
    if (target.isFile) await withZip(target, '', async archive => await read(new ZipPack(archive, '', target.path.split('/').at(-1)!, target.path)), signal);
    else await read(new FolderPack(target, '', undefined, signal, coverage));
  } else if (identity.kind === 'mod_repo') {
    view = 'source_preview'; await previewOf(target, 'active');
  } else if (target.isFile) throw Object.assign(new Error('This archive is not a pack that can be searched'), { code: 'NOT_A_PACK' });
  else await installed();

  // The source of a linked mod, kept apart from what is installed.
  const sourcePreview: Layer[] = [];
  if (mod && mod.path !== target.path) { const keep = layers.splice(0); await previewOf(mod, 'indeterminate'); sourcePreview.push(...layers.splice(0)); layers.push(...keep); }

  async function previewOf(root: ConfinedRoot, state: Place['state']) {
    const project = await readProject(root, { signal }), named = root.path.split('/').at(-1)!;
    for (const module of project.modules) for (const [folder, generated] of [...module.sourceSets.filter(set => set.resources && !/test/i.test(set.name)).map(set => [`src/${set.name}/resources`, false] as const), ['src/generated/resources', true] as const]) {
      if (generated && module.sourceSets.some(set => set.name === 'generated' && set.resources) && folder !== 'src/generated/resources') continue;
      if (!generated && folder === 'src/generated/resources') continue;
      const at = module.path ? module.path + '/' + folder : folder, kind = await root.kind(at, signal);
      if (kind !== 'folder') { if (kind !== 'missing') coverage.skip(at, kind); continue; }
      const pack = new FolderPack(root, at, undefined, signal, coverage), place: Place = { kind: 'workspace_source', name: module.path ? `${named} ${module.id}` : named, path: root.path + '/' + at, view: generated ? 'generated' : 'source', state, order: null, basis: generated ? 'Generated by a datagen run and not necessarily current' : `Source of module ${module.id}` };
      try { layers.push(...await fromPack(pack, place, query, await packMeta(pack), expected, coverage)); } catch (error) { note(at, error); }
    }
    const found = await sourceHooks(root, project.modules.flatMap(module => module.sourceSets.filter(set => !/test/i.test(set.name)).map(set => (module.path ? module.path + '/' : '') + 'src/' + set.name)), coverage, signal);
    hooks.push(...found.hooks.map(hook => ({ ...hook, relevant: hook.kind !== 'SimpleJsonResourceReloadListener' && state === 'active' }))); more += found.more;
  }

  async function installed() {
    const game = await gameRootOf(target, identity, input.gameRoot, signal), at = (name: string) => game ? game + '/' + name : name;
    if (query.domain === 'assets') {
      const text = await target.optional(at('options.txt'), 1024 * 1024, signal, problem => { optionsProblem = problem.message; coverage.skip(at('options.txt'), problem.code); });
      options = text === null ? null : parseOptionsResourcePacks(text);
      if (text !== null && !options) optionsProblem = 'options.txt has no readable resourcePacks list';
    }
    const base = options ? Math.max(0, options.findIndex(id => id === 'mod_resources' || id === 'fabric')) : 0, listsMods = !!options?.some(id => id === 'mod_resources' || id === 'fabric');
    // Mods. Their own packs are always on; packs embedded in them need evidence of their own.
    const scan = await index.scan(target, at('mods'), signal), paths = [...query.candidatePaths, ...query.legacyPaths];
    coverage.seen(scan.coverage.value.considered); coverage.read(scan.coverage.value.read); for (const item of scan.coverage.value.examples) coverage.skip(item.path, item.reason); if (scan.coverage.value.omitted) coverage.omit(scan.coverage.value.omitted, 'folder-too-large');
    for (const jar of scan.jars) if (jar.meta.archiveState === 'unreadable') notes.push(`${jar.meta.fileName} could not be opened and may also hold this file (${jar.meta.zipError?.split(':')[0]}).`);
    const holders = index.holders(target.path + '/' + at('mods'), paths);
    for (const jar of scan.jars) {
      const members = holders.get(jar.meta.path); if (!members || jar.meta.archiveState === 'unreadable') continue;
      const loads = loadsOn(jar.meta.loaders, identity.loader, mcVersion), found = await jarHooks(index, target, jar.rel, jar.meta.sha256, coverage, signal); more += found.more;
      const roots = new Set(members.map(name => splitEntry(name)!.root)), finders = found.hooks.filter(hook => hook.kind === 'AddPackFindersEvent');
      try {
        await withZip(target, jar.rel, async archive => {
          for (const root of [...roots].sort()) {
            const own = !root, pack = new ZipPack(archive, root, own ? jar.meta.primaryModId || jar.meta.fileName : root.split('/').at(-1)!, jar.meta.path + (own ? '' : '!/' + root));
            let place: Place;
            if (jar.meta.isAuxiliary && !own) continue;
            if (own) place = { kind: 'mod_jar', name: pack.name, path: jar.meta.path, view: 'installed', state: loads === false ? 'disabled' : jar.meta.modIds.length ? 'active' : 'indeterminate', order: base, basis: loads === false ? `Made for ${jar.meta.loaders.join(' and ')}, which this instance does not load` : jar.meta.modIds.length ? `Mod resources are always on${listsMods ? ', at the position of the mods entry in options.txt' : ''}` : 'This JAR declares no mod, so it is unknown whether it loads' };
            else {
              const names = embeddedIds(jar.meta.modIds, root), order = options ? options.findIndex(id => names.has(id)) : -1, hook = finders.find(item => item.snippet.includes(root)) || finders[0];
              place = { kind: 'builtin_pack', name: pack.name, path: pack.location, view: 'installed', order: order >= 0 ? order : null,
                state: order >= 0 ? 'active' : hook || query.domain === 'data' || !options ? 'indeterminate' : 'disabled',
                basis: order >= 0 ? `Listed in options.txt as ${options![order]}` : hook ? `Registered by code (${hook.file}). Whether it is enabled, and where, is decided at run time` : options && query.domain === 'assets' ? 'Not in the resourcePacks list of options.txt' : 'A pack embedded in a mod is optional until something enables it' };
            }
            layers.push(...await fromPack(pack, place, query, await packMeta(pack), expected, coverage));
          }
        }, signal);
      } catch (error) { coverage.failed(jar.rel, error); note(jar.meta.fileName, error); }
      hooks.push(...found.hooks.map(hook => ({ ...hook, relevant: hook.kind === 'DynamicNormalizer' || (hook.kind !== 'SimpleJsonResourceReloadListener' && [...roots].some(Boolean)) })));
    }
    // Packs the player or the pack author put in folders.
    const folders: [string, 'resource_pack' | 'data_pack'][] = query.domain === 'assets' ? [[at('resourcepacks'), 'resource_pack']] : [[at('datapacks'), 'data_pack'], [at('global_packs/required_data'), 'data_pack'], [at('global_packs/optional_data'), 'data_pack'], [at('config/openloader/data'), 'data_pack'], [at('openloader/data'), 'data_pack'], [at('config/paxi/datapacks'), 'data_pack']];
    for (const [folder, kind] of folders) {
      let listed; try { listed = await target.list(folder, signal); } catch (error) { if (refused(error).code !== 'missing') { coverage.failed(folder, error); note(folder, error); } continue; }
      if (listed.truncated) coverage.omit(1, 'folder-too-large');
      for (const entry of listed.entries) {
        const what = entry.kind === 'link' ? await target.kind(entry.path, signal) : entry.kind;
        if (what !== 'folder' && what !== 'file') { coverage.skip(entry.path, what === 'other' ? 'special' : what); if (what === 'outside') notes.push(`SYMLINK_ESCAPE: ${entry.path} points outside the approved folder and was not opened.`); continue; }
        if (what === 'file' && !/\.zip$/i.test(entry.name)) continue;
        const order = kind === 'resource_pack' && options ? options.indexOf('file/' + entry.name) : -1;
        const place: Place = { kind, name: entry.name, path: target.path + '/' + entry.path, view: 'installed', order: order >= 0 ? order : null, state: order >= 0 ? 'active' : kind === 'resource_pack' && options ? 'disabled' : 'indeterminate',
          basis: order >= 0 ? `Selected in options.txt at position ${order + 1} of ${options!.length}` : kind === 'resource_pack' ? options ? 'Not selected in options.txt' : optionsProblem || 'There is no options.txt to say whether it is selected' : 'Which data packs a world enables is stored in the world, and worlds are never opened' };
        const read = async (pack: PackSource) => { layers.push(...await fromPack(pack, place, query, await packMeta(pack), expected, coverage)); };
        try { if (what === 'folder') await read(new FolderPack(target, entry.path, entry.name, signal, coverage)); else await withZip(target, entry.path, async archive => await read(new ZipPack(archive, '', entry.name, place.path)), signal); }
        catch (error) { coverage.failed(entry.path, error); note(entry.path, error); }
      }
    }
    if (await target.isFolder(at('kubejs/' + query.domain), signal)) {
      const provider = scan.jars.some(jar => jar.meta.modIds.includes('kubejs') && loadsOn(jar.meta.loaders, identity.loader, mcVersion) !== false), pack = new FolderPack(target, at('kubejs'), 'kubejs', signal, coverage);
      layers.push(...await fromPack(pack, { kind: query.domain === 'assets' ? 'resource_pack' : 'data_pack', name: 'kubejs', path: pack.location, view: 'installed', state: provider ? 'indeterminate' : 'disabled', order: null, basis: provider ? 'KubeJS adds this folder at run time, at a position this check cannot confirm' : 'KubeJS is not installed, so nothing reads this folder' }, query, { meta: null, problem: null }, expected, coverage));
    }
  }

  // Order and outcome.
  const isLang = query.domain === 'assets' && /^lang\/[^/]+\.json$/.test(query.relPath), semantics = query.isTag || isLang ? 'merge' : 'override';
  layers.sort((a, b) => rank(a) - rank(b) || (a.orderIndex ?? -1) - (b.orderIndex ?? -1) || (a.sourcePath < b.sourcePath ? -1 : a.sourcePath > b.sourcePath ? 1 : 0) || (a.entryPath < b.entryPath ? -1 : 1));
  const active = layers.filter(layer => layer.state === 'active'), open = layers.filter(layer => layer.state === 'indeterminate'), broken = layers.filter(layer => layer.state === 'unreadable');
  const top = active.at(-1), tied = !!top && active.length > 1 && active[active.length - 2].orderIndex === top.orderIndex, ordered = !tied && active.every((layer, position) => !position || layer.orderIndex !== active[position - 1].orderIndex);
  let winner: Layer | null = null, orderSource: ResourceResolution['orderSource'] = 'unknown', mergedTagValues: string[] | null = null, contributors: NonNullable<ResourceResolution['contributors']> | undefined, keyConflicts: ResourceResolution['keyConflicts'], hint: string | null = null;
  const settled = !open.length && !broken.length;
  if (!layers.length) { orderSource = view === 'installed' ? 'unknown' : 'pack_default'; notes.push(`Nothing in ${target.path.split('/').at(-1)} supplies ${query.normalizedPath}.`); }
  else if (query.isTag) {
    const replaces = active.some(layer => layer.replace), lone = active.length === 1;
    if (active.length && settled && (!replaces || lone || ordered)) {
      orderSource = options ? 'options_txt' : 'pack_default';
      const from = lone ? 0 : active.findLastIndex(layer => layer.replace), used = from > 0 ? active.slice(from) : active;
      contributors = []; for (const layer of used) for (const value of layer.tagValues || []) { const id = value.replace(/\?$/, ''); if (!contributors.some(item => item.value === id)) contributors.push({ value: id, source: layer.sourceName, required: !value.endsWith('?') }); }
      mergedTagValues = contributors.map(item => item.value + (item.required ? '' : '?'));
      if (lone) winner = top!; else if (!replaces) notes.push('Every copy adds to this tag, so no single file wins. The result does not depend on their order.');
    } else if (active.length) {
      contributors = active.flatMap(layer => (layer.tagValues || []).map(value => ({ value: value.replace(/\?$/, ''), source: layer.sourceName, required: !value.endsWith('?') })));
      notes.push(broken.length ? 'A copy of this tag is not valid, so the merged result is not stated.' : open.length ? 'It is unknown whether every copy takes part, so the merged result is not stated. The values listed come from the copies that do.' : 'A copy replaces the tag and its position is unknown, so the merged result is not stated.');
    }
  } else if (active.length && settled && !tied) {
    winner = top!; orderSource = query.domain === 'assets' && options ? 'options_txt' : 'pack_default';
    if (isLang && active.length > 1) keyConflicts = languageConflicts(active);
  } else if (active.length || open.length) {
    if (query.domain === 'assets' && options) orderSource = tied || open.length ? 'unknown' : 'options_txt';
    notes.push(broken.length ? 'A copy that could not be read may be the effective one.' : open.length ? open.some(layer => layer.sourceKind === 'data_pack') ? 'The world\'s data pack order is unknown because worlds are never opened, so every candidate is listed without a winner.' : open.some(layer => layer.sourceKind === 'resource_pack') && !options ? 'Without a resourcePacks list in options.txt it is unknown which packs are selected, so no winner is stated.' : 'At least one copy may or may not be enabled, so no winner is stated.' : 'Several mods supply this file at the same position. Which one wins depends on the load order, which this check cannot confirm.');
    if (isLang && active.length > 1) keyConflicts = languageConflicts(active);
  } else notes.push('No copy of this file takes part here.');
  if (broken.length) notes.push(...broken.slice(0, 4).map(layer => `${layer.sourceName}/${layer.entryPath} is not usable: ${layer.problem}`));
  if (layers.some(layer => layer.state === 'legacy_path')) notes.push(`A copy uses the folder name of another game version. ${mcVersion} does not read it.`);

  const decided = !!winner || !!mergedTagValues, relevant = hooks.filter(hook => hook.relevant), dynamic = relevant.length > 0;
  const confidence: ResourceResolution['confidence'] = layers.length && !decided ? 'unknown' : !coverage.value.complete || dynamic || (view === 'source_preview' && layers.some(layer => layer.view === 'generated')) || (!layers.length && view === 'installed') || (query.candidatePaths.length > 1 && !!winner) ? 'partial_static' : 'verified_static';
  if (confidence === 'unknown') hint = query.domain === 'data' ? 'Run `/datapack list enabled` in a test world to see the live order, then compare it with the layers listed here.' : 'Check the selected packs on the Resource Packs screen, or the `resourcePacks` line of options.txt.';
  else if (dynamic) hint = `Code can change this at run time (${[...new Set(relevant.map(hook => hook.kind))].join(', ')}). Confirm it after \`/reload\` in a separate test world.`;
  else if (!coverage.value.complete) hint = 'Some files were not read. See the coverage for which, and why.';
  if (dynamic && hint && confidence === 'unknown') hint += ` Code can also change it at run time (${[...new Set(relevant.map(hook => hook.kind))].join(', ')}); check again after \`/reload\`.`;
  if (more) notes.push(`${more} more hook references were found and not listed.`);
  const clean = ({ data: _data, format: _format, ...layer }: Layer): ResourceLayerEntry => layer, shown = (list: Layer[]) => list.map(clean);
  return {
    schema: 1, checkedAt: Date.now(), targetRoot: target.path, resourceId: input.resourceId, namespace: query.namespace, domain: query.domain, normalizedPath: query.normalizedPath, isTag: query.isTag, semantics, orderSource, view, confidence,
    winner: winner && clean(winner), layers: shown(layers), mergedTagValues, ...(contributors ? { contributors } : {}), ...(keyConflicts?.length ? { keyConflicts } : {}), ...(sourcePreview.length ? { sourcePreview: shown(sourcePreview) } : {}),
    programmaticHooks: hooks.sort((a, b) => Number(!!b.relevant) - Number(!!a.relevant)).slice(0, 40), packFormatWarnings: formatWarnings(mcVersion, query.domain, expected, layers), runtimeCheckHint: hint, coverage: coverage.value, notes,
  };
}
const rank = (layer: Layer) => layer.state === 'active' ? 2 : layer.state === 'indeterminate' ? 1 : 0;
/** Keys that differ between active language files. A later file wins per key, and earlier files still supply the rest. */
function languageConflicts(layers: Layer[]): NonNullable<ResourceResolution['keyConflicts']> {
  const values = new Map<string, { source: string; value: string }[]>();
  for (const layer of layers) for (const [key, value] of Object.entries(layer.data || {})) if (typeof value === 'string') values.set(key, [...values.get(key) || [], { source: layer.sourceName, value: value.slice(0, 200) }]);
  return [...values].filter(([, list]) => new Set(list.map(item => item.value)).size > 1).slice(0, 100).map(([key, list]) => ({ key, values: list }));
}
function formatWarnings(mcVersion: string | null, domain: 'assets' | 'data', expected: number | null, layers: Layer[]): string[] {
  const out = new Set<string>();
  if (!mcVersion) return [];
  if (expected === null && layers.some(layer => layer.packFormat !== null)) out.add(`The ${domain === 'assets' ? 'resource' : 'data'} pack format of Minecraft ${mcVersion} is not in PAL's table, so pack formats were not compared.`);
  const singular = singularData(mcVersion);
  for (const layer of layers) {
    if (expected !== null && layer.format && !accepts(layer.format, expected) && layer.basis?.startsWith('Overlay') !== true) out.add(`${layer.sourceName} declares pack_format ${layer.packFormat}, expected ${expected} for MC ${mcVersion} (${domain}).`);
    if (domain === 'data' && layer.state === 'legacy_path') { const rel = layer.entryPath.split('/').slice(2).join('/'); for (const [many, one] of dataDirAliases) { if (singular && rel.startsWith(many + '/')) out.add(`${layer.sourceName} uses pre-1.21 plural folder "${many}/" on MC ${mcVersion} (expected "${one}/").`); else if (singular === false && rel.startsWith(one + '/')) out.add(`${layer.sourceName} uses 1.21+ singular folder "${one}/" on MC ${mcVersion} (expected "${many}/").`); } }
  }
  return [...out];
}
