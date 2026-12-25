/**
 * What KubeJS scripts change, as far as their text says it: recipes added, removed or rewritten, tag edits, registered
 * content, language keys, loot and items handed to players. The scripts are read, never run. An effect whose ID or
 * filter depends on the game or on another library is kept as unresolved, and one below a condition says so.
 */
import type { Diagnostic } from './parse.ts';
import { full, itemId, loose, recipe, type Recipe, type Ref } from './datapacks.ts';
import { Bag, BudgetSpent, Closure, Follower, Host, parseScript, Pattern_, Scope, truth, Unknown, type Site, type Value } from './script.ts';

export type ScriptKind = 'startup' | 'server' | 'client';
export type Match = { text: string } | { regex: string; flags: string } | { unknown: string };
export type Filter = { id?: Match; output?: Match; input?: Match; type?: Match; mod?: Match; any?: Filter[]; not?: Filter; unknown?: string };
export type Edit = { file: string; line: number; /** Conditions it stands under, outermost first. */ when: string[] } & (
  | { op: 'recipe'; recipe: Recipe } | { op: 'remove'; filter: Filter } | { op: 'replace'; what: 'input' | 'output'; filter: Filter; from: Match; to: Ref }
  | { op: 'tag'; registry: string; tag: string; how: 'add' | 'remove' | 'clear'; values: (Match | Ref)[] } | { op: 'register'; registry: string; id: Ref; type: string }
  | { op: 'lang'; lang: string; key: string; value: string } | { op: 'loot'; table: string; item: Ref } | { op: 'give'; item: Ref } | { op: 'hide'; item: Match });
export type ScriptFile = { path: string; kind: ScriptKind; text: string };
export type KubeResult = { edits: Edit[]; problems: { path: string; line: number; message: string }[]; files: number; stopped: string | null; legacy: { file: string; line: number }[] };

const stackOf = (id: Ref, count = 1) => new Host('stack', { id, count });
/** `4x mod:item`, `#tag`, `@mod`, `mod:item` or a stack made by Item.of. */
function refOf(value: Value, namespace = 'minecraft'): { id: Ref; count: number } | null {
  if (value instanceof Host) return value.kind === 'stack' ? value.data : null;
  if (value instanceof Unknown) return { id: '?' + value.text, count: 1 };
  if (typeof value === 'string') { const match = /^\s*(?:(\d+)\s*x\s+)?([#@]?)([a-z0-9_.-]+(?::[a-z0-9_./-]+)?)\s*$/.exec(value); if (!match) return null; const id = match[2] === '@' ? '@' + match[3] : match[2] + full(match[3], namespace); return { id, count: Number(match[1] || 1) }; }
  if (value instanceof Bag) { const id = value.props.get('item') ?? value.props.get('id'), tag = value.props.get('tag'), count = Number(value.props.get('count') ?? 1) || 1; if (id !== undefined) { const inner = refOf(id); return inner && { id: inner.id, count }; } if (typeof tag === 'string') return { id: '#' + full(tag), count }; if (tag instanceof Unknown) return { id: '?' + tag.text, count }; const inner = value.props.get('ingredient'); return inner !== undefined ? refOf(inner) : null; }
  return null;
}
function slotOf(value: Value): Ref[] { if (Array.isArray(value)) return [...new Set(value.flatMap(slotOf))]; if (value instanceof Pattern_) return [`?/${value.source}/`]; const ref = refOf(value); return ref ? [ref.id] : ['?ingredient']; }
/** Repeats an ingredient written with a count, as `4x mod:item` or `Item.of(id, 4)`. */
const slotsOf = (value: Value): Ref[][] => (Array.isArray(value) ? value : [value]).flatMap(item => { const ref = Array.isArray(item) ? null : refOf(item); return Array(Math.min(64, Math.max(1, ref?.count || 1))).fill(slotOf(item)); });
const isFluid = (value: Value) => value instanceof Host && value.kind === 'fluid' || value instanceof Bag && (value.props.has('fluid') || value.props.has('amount') && !value.props.has('item'));
const outsOf = (value: Value): Recipe['out'] => (Array.isArray(value) ? value : [value]).filter(item => !isFluid(item)).map(item => refOf(item)).map((ref): [Ref, number] => ref ? [ref.id, ref.count] : ['?result', 1]);
function matchOf(value: Value): Match {
  if (value instanceof Pattern_) return { regex: value.source, flags: value.flags };
  if (typeof value === 'string') { const regex = /^\/(.+)\/([a-z]*)$/.exec(value); return regex ? { regex: regex[1], flags: regex[2] } : { text: value }; }
  if (value instanceof Host && value.kind === 'stack') return value.data.id[0] === '?' ? { unknown: value.data.id.slice(1) } : { text: value.data.id };
  return { unknown: value instanceof Unknown ? value.text : 'a computed filter' };
}
function filterOf(value: Value): Filter {
  if (Array.isArray(value)) return { any: value.map(filterOf) };
  if (value instanceof Bag) {
    const out: Filter = {}; if (value.open) out.unknown = 'a filter that is put together at run time';
    for (const [key, item] of value.props) { if (item === undefined || item === null) continue; if (key === 'or' && Array.isArray(item)) out.any = item.map(filterOf); else if (key === 'not') out.not = filterOf(item); else if (key === 'id' || key === 'output' || key === 'input' || key === 'type' || key === 'mod') { if (Array.isArray(item)) { const parts = item.map(part => ({ [key]: matchOf(part) } as Filter)); out.any = out.any ? [{ any: out.any, not: undefined }, ...parts] : parts; } else out[key] = matchOf(item); } else out.unknown = `the filter ${key}`; }
    return Object.keys(out).length ? out : { unknown: 'an empty filter' };
  }
  if (value instanceof Host && value.kind === 'stack') return { output: matchOf(value) };
  // A plain text filter is an ID, or everything of one mod when it starts with @.
  if (typeof value === 'string') return value[0] === '@' ? { mod: { text: value.slice(1) } } : { id: matchOf(value) };
  if (value instanceof Pattern_) return { id: matchOf(value) };
  return { unknown: value instanceof Unknown ? value.text : 'a computed filter' };
}
/** Values as the JSON a script would have built, with run-time parts written as `?text`. */
function json(value: Value, depth = 0): any {
  if (value instanceof Unknown) return '?' + value.text; if (depth > 24 || value instanceof Closure || value instanceof Pattern_) return '?value';
  if (Array.isArray(value)) return value.slice(0, 500).map(item => json(item, depth + 1));
  if (value instanceof Host) return value.kind === 'stack' ? value.data.id[0] === '#' ? { tag: value.data.id.slice(1), count: value.data.count } : { item: value.data.id, count: value.data.count } : value.kind === 'fluid' ? { fluid: value.data.id, amount: 1 } : '?' + value.kind;
  if (value instanceof Bag) { const out: Record<string, any> = Object.create(null); for (const [key, item] of value.props) out[key] = json(item, depth + 1); return { ...out }; }
  return value;
}
const cooking = new Map(Object.entries({ smelting: 'smelting', blasting: 'blasting', smoking: 'smoking', campfireCooking: 'campfire_cooking', stonecutting: 'stonecutting' }));
const events = new Map(Object.entries({ 'ServerEvents.recipes': 'recipes', 'ServerEvents.tags': 'tags', 'StartupEvents.registry': 'registry', 'ClientEvents.lang': 'lang', 'LootJS.modifiers': 'loot', 'LootJS.lootTables': 'loot', 'ServerEvents.blockLootTables': 'loot', 'ServerEvents.entityLootTables': 'loot', 'ServerEvents.chestLootTables': 'loot', 'ServerEvents.genericLootTables': 'loot', 'ServerEvents.giftLootTables': 'loot', 'ServerEvents.fishingLootTables': 'loot', 'JEIEvents.hideItems': 'hide', 'REIEvents.hide': 'hide', 'RecipeViewerEvents.removeEntries': 'hide' }));
const legacy = new Map(Object.entries({ recipes: 'recipes', 'item.registry': 'registry:item', 'block.registry': 'registry:block', 'fluid.registry': 'registry:fluid', 'item.tags': 'tags:item', 'block.tags': 'tags:block', 'fluid.tags': 'tags:fluid', 'entity_type.tags': 'tags:entity_type', 'jei.hide.items': 'hide' }));

export function followScripts(files: ScriptFile[], options: { mods: Set<string> | null; limit?: number }): KubeResult {
  const edits: Edit[] = [], problems: KubeResult['problems'] = [], old: KubeResult['legacy'] = []; let stopped: string | null = null, kind: ScriptKind = 'startup', generated = 0;
  const shared = new Bag(), keep = <T extends Edit>(edit: T): T => { if (edits.length < 40_000) edits.push(edit); return edit; }, at = (site: Site) => ({ file: site.file, line: site.line, when: site.when });
  const event = (name: string, extra: any = {}) => new Host('event', { name, ...extra });
  const addRecipe = (site: Site, made: Recipe) => { generated++; return new Host('recipe', { edit: keep({ ...at(site), op: 'recipe', recipe: { ...made, id: made.id || `kubejs:unnamed/${generated}` } }) }); };
  function onRecipes(name: string, args: Value[], site: Site): Value | undefined {
    const [out, input, third] = args, basic = (type: string, slots: Ref[][], more: Partial<Recipe> = {}) => addRecipe(site, { id: '', type: full(type), out: outsOf(out), in: slots, exact: true, ...more });
    if (cooking.has(name)) return basic(cooking.get(name)!, [slotOf(input)]);
    if (name === 'shapeless') return basic('crafting_shapeless', slotsOf(input));
    if (name === 'shaped') {
      if (!Array.isArray(input) || !(third instanceof Bag) || third.open || !input.every(row => typeof row === 'string')) return basic('crafting_shaped', [['?pattern']], { exact: false });
      const made = recipe('', { type: 'minecraft:crafting_shaped', pattern: input, key: json(third), result: 'minecraft:stone' }, null)[0]; return basic('crafting_shaped', made.in, { grid: made.grid });
    }
    if (name === 'smithing') return basic('smithing_transform', args.slice(1).map(slotOf));
    if (name === 'custom') { const body = json(args[0]), made = body && typeof body === 'object' ? recipe('', body, options.mods)[0] : null; return addRecipe(site, made || { id: '', type: '?', out: [['?result', 1]], in: [], exact: false }); }
    if (name === 'remove') { keep({ ...at(site), op: 'remove', filter: filterOf(args[0]) }); return null; }
    if (name === 'replaceInput' || name === 'replaceOutput') { const whole = args.length >= 3, to = refOf(args[whole ? 2 : 1]); keep({ ...at(site), op: 'replace', what: name === 'replaceInput' ? 'input' : 'output', filter: whole ? filterOf(args[0]) : {}, from: matchOf(args[whole ? 1 : 0]), to: to?.id || '?replacement' }); return null; }
    return undefined;
  }
  /** `event.recipes.create.mixing(...)`: results first, then ingredients, which nearly every integration follows. */
  const custom = (type: string, args: Value[], site: Site) => { const single = args.length === 1 && args[0] instanceof Bag ? recipe('', { type, ...json(args[0]) }, options.mods)[0] : null; if (single) return addRecipe(site, single); const plain = type.replace(/^minecraft:/, ''), named = onRecipes(({ crafting_shaped: 'shaped', crafting_shapeless: 'shapeless', campfire_cooking: 'campfireCooking' } as Record<string, string>)[plain] || plain, args, site); if (type.startsWith('minecraft:') && named) return named; return addRecipe(site, { id: '', type, out: outsOf(args[0]), in: (Array.isArray(args[1]) ? args[1] : args.length > 1 ? [args[1]] : []).filter(item => !isFluid(item)).flatMap(slotsOf), exact: false }); };
  function onEvent(host: Host, name: string, args: Value[], site: Site, run: (fn: Value, args: Value[], why?: string) => Value): Value | undefined {
    const { data } = host;
    switch (data.name) {
      case 'recipes': { const done = onRecipes(name, args, site); if (done !== undefined) return done; if (name === 'forEachRecipe' || name === 'findRecipes') { if (args[1] instanceof Closure) run(args[1], [new Unknown('a recipe')], 'for each matching recipe'); return new Unknown('recipes'); } return undefined; }
      case 'tags': {
        if (name === 'add' || name === 'remove' || name === 'removeAll') { const tag = typeof args[0] === 'string' ? full(args[0].replace(/^#/, '')) : '?' + (args[0] instanceof Unknown ? args[0].text : 'tag'), values = args.slice(1).flat(4 as 1).map(item => { const ref = item instanceof Pattern_ ? null : refOf(item); return ref ? ref.id : matchOf(item); }); keep({ ...at(site), op: 'tag', registry: data.registry, tag, how: name === 'removeAll' ? 'clear' : name, values }); return host; }
        if (name === 'removeAllTagsFrom') return null; if (name === 'get') return new Unknown('the values of a tag'); return undefined;
      }
      case 'registry': {
        if (name !== 'create' && name !== 'createCustom') return undefined;
        const raw = args[0], id = typeof raw === 'string' && loose.test(raw) ? full(raw, 'kubejs') : '?' + (raw instanceof Unknown ? raw.text : 'id'); keep({ ...at(site), op: 'register', registry: data.registry, id, type: typeof args[1] === 'string' ? args[1] : 'basic' });
        return new Host('builder', { id });
      }
      case 'lang': {
        const put = (key: Value, value: Value) => { if (typeof key === 'string') keep({ ...at(site), op: 'lang', lang: data.lang, key, value: typeof value === 'string' ? value : '?' + (value instanceof Unknown ? value.text : 'value') }); };
        if (name === 'add' || name === 'addAll') { const pairs = args.find(arg => arg instanceof Bag); if (pairs instanceof Bag) for (const [key, value] of pairs.props) put(key, value); else if (args.length >= 2) put(args.at(-2)!, args.at(-1)!); return null; }
        if (/^rename(?:Item|Block|Entity)$/.test(name) && typeof args[0] === 'string') { put(`${name.slice(6).toLowerCase()}.${full(args[0]).replace(':', '.')}`, args[1]); return null; } return undefined;
      }
      case 'hide': if (name === 'hide' || name === 'remove') { for (const item of args.flat(4 as 1)) keep({ ...at(site), op: 'hide', item: matchOf(item) }); return null; } return undefined;
      case 'loot': return lootCall(new Host('loot', { table: typeof args[0] === 'string' ? args[0] : args[0] instanceof Pattern_ ? `/${args[0].source}/` : '?' }), name, args, site, run);
    }
    return undefined;
  }
  function lootCall(host: Host, name: string, args: Value[], site: Site, run: (fn: Value, args: Value[], why?: string) => Value): Value {
    const adds = /^(?:addLoot|addWeightedLoot|addAlternativesLoot|addSequenceLoot|addItem|addEntry|add|replaceLoot|addSimpleBlock)$/.test(name), given = name === 'addSimpleBlock' ? args.slice(1).length ? args.slice(1) : args : name === 'replaceLoot' ? args.slice(1) : args;
    if (adds) for (const item of given.flat(6 as 1)) { const ref = refOf(item); if (ref && (ref.id[0] === '?' || itemId.test(ref.id.replace(/^#/, ''))) && (typeof item !== 'string' || /:/.test(item))) keep({ ...at(site), op: 'loot', table: host.data.table, item: ref.id }); }
    for (const arg of args) if (arg instanceof Closure) run(arg, [host, host]); return host;
  }
  const follower: Follower = new Follower({
    global(name) {
      if (name === 'global') return shared; if (name === 'Object' || name === 'Platform' || name === 'Item' || name === 'Ingredient' || name === 'Fluid') return new Host(name); if (name === 'LootEntry') return new Host('Item');
      return undefined;
    },
    member(object, name, path) {
      if (object instanceof Host && object.kind === 'event') { if (object.data.name === 'recipes' && name === 'recipes') return new Host('recipes', { path: [] }); if (name === 'server' || name === 'player') return new Unknown(path); }
      if (object instanceof Host && object.kind === 'recipes') return new Host('recipes', { path: [...object.data.path, name] });
      if (object instanceof Host && object.kind === 'stack') return name === 'id' ? object.data.id[0] === '?' ? new Unknown(object.data.id.slice(1)) : object.data.id : name === 'count' ? object.data.count : undefined;
      return undefined;
    },
    call(object, name, args, site, run, path) {
      const handler = args.findLast(arg => arg instanceof Closure), listened = events.get(path) || (/^[A-Z]\w*Events?$/.test(path.split('.')[0]) ? 'other' : '');
      if (path === 'onEvent' && typeof args[0] === 'string') { old.push({ file: site.file, line: site.line }); const [found, registry] = (legacy.get(args[0]) || 'other').split(':'); if (handler) run(handler, [event(found, registry ? { registry } : {})]); return null; }
      if (listened && handler) {
        const first = typeof args[0] === 'string' ? args[0] : ''; if (listened === 'tags') run(handler, [event('tags', { registry: first.replace(/^minecraft:/, '') || '?' })]); else if (listened === 'registry') run(handler, [event('registry', { registry: first.replace(/^minecraft:/, '') || '?' })]); else if (listened === 'lang') run(handler, [event('lang', { lang: first || 'en_us' })]);
        else if (listened === 'other') run(handler, [new Unknown('event')], `when ${path}${first ? ` (${first})` : ''}`); else run(handler, [event(listened)]);
        return null;
      }
      if (object instanceof Host) switch (object.kind) {
        case 'event': return onEvent(object, name, args, site, run);
        case 'recipes': { const parts = [...object.data.path, name]; return custom(parts.length > 1 ? `${parts[0]}:${parts.slice(1).join('/')}` : full(parts[0]), args, site); }
        case 'recipe': { const { edit } = object.data; if (name === 'id') { const id = args[0]; edit.recipe.id = typeof id === 'string' ? full(id) : '?' + (id instanceof Unknown ? id.text : 'id'); } return object; }
        case 'stack': if ((name === 'withCount' || name === 'count' || name === 'copyWithCount') && typeof args[0] === 'number') return stackOf(object.data.id, args[0]); if (name === 'isEmpty') return new Unknown(path); return object;
        case 'builder': case 'fluid': for (const arg of args) if (arg instanceof Closure) run(arg, [new Unknown('a builder')]); return object;
        case 'loot': return lootCall(object, name, args, site, run);
        case 'Platform': if (name === 'isLoaded' && typeof args[0] === 'string' && options.mods) return options.mods.has(args[0]); return new Unknown(`Platform.${name}(${typeof args[0] === 'string' ? `'${args[0]}'` : ''})`);
        case 'Item': case 'Ingredient': { if (name !== 'of') return new Unknown(path); if (Array.isArray(args[0])) return args[0]; const ref = refOf(args[0]); return ref ? stackOf(ref.id, typeof args[1] === 'number' ? args[1] : ref.count) : args[0] instanceof Pattern_ ? args[0] : new Unknown('an item'); }
        case 'Fluid': return new Host('fluid', { id: typeof args[0] === 'string' ? args[0] : name });
      }
      // Items given to players from any handler. What triggers it stays a condition.
      if ((name === 'give' || name === 'giveInHand') && object instanceof Unknown) { const ref = refOf(args[0]); if (ref && (ref.id[0] === '?' || itemId.test(ref.id))) keep({ ...at(site), op: 'give', item: ref.id }); return null; }
      if (/^runCommand/.test(name) && typeof args[0] === 'string') { const give = /^\/?(?:.*\brun\s+)?give\s+\S+\s+([a-z0-9_.-]+:[a-z0-9_./-]+)/.exec(args[0]); if (give) keep({ ...at(site), op: 'give', item: give[1] }); return null; }
      if (path.startsWith('console.')) return null;
      return undefined;
    },
  }, options.limit);
  const priority = (text: string) => Number(/^\s*\/\/\s*priority:\s*(-?\d+)/m.exec(text)?.[1] || 0), ignored = (text: string) => /^\s*\/\/\s*ignored?:\s*true/m.test(text);
  for (kind of ['startup', 'server', 'client'] as const) {
    // Scripts of one kind share their top level and run by priority, then by path.
    const scope = new Scope(), list = files.filter(file => file.kind === kind && !ignored(file.text)).map(file => ({ ...file, order: priority(file.text) })).sort((a, b) => b.order - a.order || (a.path < b.path ? -1 : 1));
    for (const file of list) {
      const script = parseScript(file.text); for (const item of script.diagnostics.slice(0, 5)) problems.push({ path: file.path, line: item.line, message: item.message });
      try { follower.run(file.path, file.text, script, scope); } catch (error: any) { if (error instanceof BudgetSpent) { stopped = file.path; break; } if (error instanceof RangeError) { problems.push({ path: file.path, line: 1, message: 'This script nests calls deeper than PAL follows' }); continue; } throw error; }
    }
    if (stopped) break;
  }
  return { edits, problems, files: files.length, stopped, legacy: old };
}
export { truth };

// ---------- applying what is known ----------
export function matches(match: Match, value: string, inTag?: (tag: string, item: string) => boolean): boolean | null {
  if ('unknown' in match) return null;
  if ('regex' in match) { if (match.regex.length > 300 || /\([^)]*[+*}][^)]*\)[+*{]/.test(match.regex)) return null; /* one that could take forever is not tried */ try { return new RegExp(match.regex, match.flags.replace(/[^imsu]/g, '')).test(value.slice(0, 300)); } catch { return null; } }
  const text = match.text; if (text[0] === '@') return value.split(':')[0].replace(/^#/, '') === text.slice(1); if (text[0] === '#') return value === '#' + full(text.slice(1)) || !!inTag?.(full(text.slice(1)), value); if (text === '*') return true;
  return value === full(text) || value[0] === '#' && !!inTag?.(value.slice(1), full(text));
}
/** Whether a filter takes a recipe: yes, no, or not known from the script's text. */
export function takes(filter: Filter, item: Recipe, inTag?: (tag: string, item: string) => boolean): boolean | null {
  const parts: (boolean | null)[] = [], some = (list: (boolean | null)[]) => list.includes(true) ? true : list.includes(null) ? null : false;
  if (filter.unknown) parts.push(null); if (filter.id) parts.push(matches(filter.id, item.id)); if (filter.type) parts.push(matches(filter.type, item.type)); if (filter.mod) parts.push('text' in filter.mod ? item.id.startsWith(filter.mod.text + ':') : matches(filter.mod, item.id.split(':')[0]));
  if (filter.output) parts.push(some(item.out.map(([id]) => matches(filter.output!, id, inTag)))); if (filter.input) parts.push(some(item.in.flat().map(id => matches(filter.input!, id, inTag))));
  if (filter.any) parts.push(some(filter.any.map(part => takes(part, item, inTag)))); if (filter.not) { const inner = takes(filter.not, item, inTag); parts.push(inner === null ? null : !inner); }
  return parts.includes(false) ? false : parts.includes(null) ? null : true;
}
