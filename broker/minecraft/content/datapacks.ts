/**
 * Reads recipes, loot tables, advancements, functions and load conditions of data packs into small facts. A recipe
 * type this code knows is read exactly; for any other type the parts that look like ingredients and results are
 * collected and the recipe is marked as not exact, so nothing about a custom machine is claimed as certain.
 */
import type { Diagnostic } from './parse.ts';

/** `mod:item`, `#ns:tag`, or `?text` for something only known at run time. */
export type Ref = string;
export type Recipe = {
  id: string; type: string; out: [item: Ref, count: number][]; in: Ref[][];
  /** Rows of a shaped recipe, each cell an index into `in`, with the empty border removed. */
  grid?: number[][]; exact: boolean; /** A load condition whose outcome is not known, or that is not met. */ cond?: string; off?: true; /** More result data than a count, such as components, as text. */ data?: string;
};
export type Loot = { id: string; items: [item: Ref, sure: boolean][]; tables: string[]; opaque?: true };
export type Advancement = { id: string; parent: string | null; loot: string[]; recipes: string[] };
export type Commands = { id: string; gives: string[]; calls: string[] };
export type Condition = { met: boolean | null; text: string };
export type Problem = { path: string; line: number; message: string };

export const itemId = /^[a-z0-9_.-]+:[a-z0-9_./-]+$/, loose = /^(?:[a-z0-9_.-]+:)?[a-z0-9_./-]+$/;
export const full = (id: string, namespace = 'minecraft') => id.includes(':') ? id : `${namespace}:${id}`;
const record = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value);
const bare = (type: unknown) => typeof type === 'string' ? type.replace(/^minecraft:/, '') : '';

/** Whether a load condition holds, given which mods are installed. */
export function condition(value: any, mods: Set<string> | null): Condition {
  if (Array.isArray(value)) return every(value.map(item => condition(item, mods)));
  if (!record(value)) return { met: null, text: 'a condition that cannot be read' };
  const type = String(value.type ?? value.condition ?? '').replace(/^[a-z_]+:/, ''), list = Array.isArray(value.values) ? value.values : Array.isArray(value.conditions) ? value.conditions : [];
  const loaded = (names: string[], any = false): Condition => { const text = `${names.join(any ? ' or ' : ' and ')} installed`; return { met: mods ? any ? names.some(name => mods.has(name)) : names.every(name => mods.has(name)) : null, text }; };
  switch (type) {
    case 'true': return { met: true, text: 'always' }; case 'false': return { met: false, text: 'never' };
    case 'mod_loaded': return typeof value.modid === 'string' ? loaded([value.modid]) : { met: null, text: type };
    case 'all_mods_loaded': case 'any_mods_loaded': case 'any_mod_loaded': return loaded(list.filter((item: unknown) => typeof item === 'string'), type !== 'all_mods_loaded');
    case 'not': { const inner = condition(value.value ?? value.condition, mods); return { met: inner.met === null ? null : !inner.met, text: `not (${inner.text})` }; }
    case 'and': return every(list.map((item: any) => condition(item, mods)));
    case 'or': { const parts = list.map((item: any) => condition(item, mods)); return { met: parts.some((item: Condition) => item.met) ? true : parts.every((item: Condition) => item.met === false) ? false : null, text: parts.map((item: Condition) => item.text).join(' or ') }; }
  }
  const about = value.item ?? value.tag ?? value.flag ?? value.name ?? value.key; return { met: null, text: type + (typeof about === 'string' ? ' ' + about : '') };
}
const every = (parts: Condition[]): Condition => ({ met: parts.some(item => item.met === false) ? false : parts.every(item => item.met) ? true : null, text: parts.filter(item => item.met !== true).map(item => item.text).join(' and ') || parts.map(item => item.text).join(' and ') });
export const conditionOf = (json: any, mods: Set<string> | null): Condition | null => { const value = json?.['neoforge:conditions'] ?? json?.['fabric:load_conditions'] ?? json?.conditions; return Array.isArray(value) ? value.length ? every(value.map(item => condition(item, mods))) : null : record(value) && (value.type || value.condition) ? condition(value, mods) : null; };

/** The items an ingredient accepts. Null when it is not an item ingredient at all, such as a fluid. */
export function ingredient(value: any): Ref[] | null {
  if (typeof value === 'string') return value[0] === '?' ? [value] : loose.test(value.replace(/^#/, '')) ? [value[0] === '#' ? '#' + full(value.slice(1)) : full(value)] : null;
  if (Array.isArray(value)) { const all = value.map(ingredient); return all.some(Boolean) ? [...new Set(all.flatMap(item => item || []))] : null; }
  if (!record(value)) return null;
  if (typeof value.item === 'string') return [value.item[0] === '?' ? value.item : full(value.item)];
  if (typeof value.tag === 'string' && !value.fluid && value.amount === undefined && !/fluid/.test(String(value.type))) return [value.tag[0] === '?' ? value.tag : '#' + full(value.tag.replace(/^#/, ''))];
  if (value.items !== undefined) return ingredient(value.items);
  if (Array.isArray(value.children)) return ingredient(bare(value.type).endsWith('intersection') ? value.children[0] : value.children);
  if (value.base !== undefined && value.subtracted !== undefined) return ingredient(value.base);
  if (value.ingredient !== undefined) return ingredient(value.ingredient);
  if (record(value.item)) return ingredient(value.item);
  if (typeof value.id === 'string' && value.amount === undefined) return [full(value.id)];
  return null;
}
/** Results in every spelling the game and most mods use. */
export function results(value: any, count = 1): { out: Recipe['out']; data: string } {
  const none = { out: [] as Recipe['out'], data: '' };
  if (typeof value === 'string') return value[0] === '?' ? { out: [[value, count]], data: '' } : loose.test(value) ? { out: [[full(value), count]], data: '' } : none;
  if (Array.isArray(value)) { const all = value.slice(0, 64).map(item => results(item)); return { out: all.flatMap(item => item.out), data: all.map(item => item.data).join('') }; }
  if (!record(value) || value.fluid !== undefined || value.FluidName !== undefined || value.amount !== undefined && value.item === undefined) return none;
  const size = Number(value.count ?? value.Count ?? count), data = JSON.stringify(value.components ?? value.nbt ?? value.tag ?? '', (_key, item) => typeof item === 'bigint' ? item.toString() : item), extra = data === '""' ? '' : data.slice(0, 400);
  // Machines that work in the world name a block or block state in place of an item.
  for (const key of ['item', 'id', 'result', 'output', 'stack', 'basePredicate', 'name', 'Name', 'block', 'drops']) if (value[key] !== undefined) { const inner = results(value[key], Number.isFinite(size) ? size : 1); if (inner.out.length) return { out: inner.out, data: inner.data + (typeof value[key] === 'string' ? extra : '') }; }
  if (typeof value.tag === 'string') return { out: [['#' + full(value.tag), Number.isFinite(size) ? size : 1]], data: '' };
  return none;
}
const outputKeys = /^(?:results?|outputs?|(?:main|primary|secondary|extra|bonus|optional|chance)_?(?:results?|outputs?)|(?:result|output)_?(?:item|stack)s?|(?:item|stack)_?(?:result|output)s?|by_?products?|products?|(?:block|adult|item)_results?)$/i;
const inputKeys = /ingredient|input|reagent|catalyst|pedestal|base|addition|template|material|item|center|central|activation|cast|mold|tool|slots?$|^[a-z]$/i;

export function recipe(id: string, json: any, mods: Set<string> | null, depth = 0): Recipe[] {
  if (!record(json)) return [];
  const type = typeof json.type === 'string' ? full(json.type) : '?', short = bare(type), when = conditionOf(json, mods), state = when && when.met !== true ? { cond: when.text.slice(0, 200), ...(when.met === false ? { off: true as const } : {}) } : {};
  if (/(?:^|:)conditional$/.test(type) && Array.isArray(json.recipes) && depth < 3) return json.recipes.slice(0, 40).flatMap((item: any) => { const inner = recipe(id, item?.recipe, mods, depth + 1), own = conditionOf(item, mods); return own && own.met !== true ? inner.map(one => ({ ...one, cond: [one.cond, own.text].filter(Boolean).join(' and ').slice(0, 200), ...(own.met === false ? { off: true as const } : {}) })) : inner; });
  const done = (out: ReturnType<typeof results>, slots: (Ref[] | null)[], more: Partial<Recipe> = {}): Recipe[] => [{ id, type, out: out.out, in: slots.map(slot => slot && slot.length ? slot : ['?ingredient']), exact: !!out.out.length && slots.every(slot => slot?.length), ...(out.data ? { data: out.data } : {}), ...state, ...more }];
  switch (short) {
    case 'crafting_shaped': {
      const rows: string[] = Array.isArray(json.pattern) ? json.pattern.filter((row: unknown) => typeof row === 'string') : [], keys = record(json.key) ? json.key : {}, used = [...new Set(rows.join('').replaceAll(' ', ''))], width = Math.max(0, ...rows.map(row => row.length));
      let grid = rows.map(row => [...row.padEnd(width)].map(char => char === ' ' ? -1 : used.indexOf(char))); while (grid.length && grid[0].every(cell => cell < 0)) grid.shift(); while (grid.length && grid.at(-1)!.every(cell => cell < 0)) grid.pop(); while (grid[0]?.length && grid.every(row => row[0] < 0)) grid = grid.map(row => row.slice(1)); while (grid[0]?.length && grid.every(row => row.at(-1)! < 0)) grid = grid.map(row => row.slice(0, -1));
      return done(results(json.result), used.map(char => ingredient(keys[char])), { grid });
    }
    case 'crafting_shapeless': return done(results(json.result), (Array.isArray(json.ingredients) ? json.ingredients : []).map(ingredient));
    case 'smelting': case 'blasting': case 'smoking': case 'campfire_cooking': case 'stonecutting': return done(results(json.result, Number(json.count) || 1), [ingredient(json.ingredient)]);
    case 'smithing': return done(results(json.result), [json.base, json.addition].map(ingredient));
    case 'smithing_transform': return done(results(json.result), [json.template, json.base, json.addition].filter(item => item !== undefined).map(ingredient));
    case 'smithing_trim': return [{ id, type, out: [], in: [], exact: true, ...state }];
  }
  if (/^crafting_(?:special|decorated)/.test(short) || short === 'crafting_transmute' && !json.result) return [{ id, type, out: [], in: [], exact: false, ...state }];
  // Another mod's machine: collect what looks like results and ingredients.
  const inner = json.recipe !== undefined && record(json.recipe) && json.recipe.type && depth < 3 ? recipe(id, json.recipe, mods, depth + 1) : null; if (inner?.length) return inner.map(item => ({ ...item, type, exact: false, ...state }));
  const out: Recipe['out'] = [], slots: Ref[][] = []; let data = '';
  if (Array.isArray(json.pattern) && record(json.key)) for (const value of Object.values(json.key)) { const slot = ingredient(value); if (slot) slots.push(slot); }
  for (const [key, value] of Object.entries(json)) {
    if (key === 'type' || key === 'conditions' || key === 'pattern' || key === 'key' || key.includes(':')) continue;
    if (outputKeys.test(key)) { const found = results(value); out.push(...found.out); data += found.data; continue; }
    if (!record(value) && !Array.isArray(value) && !(typeof value === 'string' && inputKeys.test(key) && itemId.test(value.replace(/^#/, '')))) continue;
    if (typeof value !== 'string' && !inputKeys.test(key) && !record(value)) continue;
    const parts = Array.isArray(value) && (/s$/i.test(key) || value.some(item => Array.isArray(item))) ? value : [value];
    for (const part of parts.slice(0, 64)) { const slot = ingredient(part); if (slot) slots.push(slot); }
  }
  return [{ id, type, out: out.slice(0, 64), in: slots.slice(0, 64), exact: false, ...(data ? { data: data.slice(0, 400) } : {}), ...state }];
}

export function loot(id: string, json: any): Loot {
  const items = new Map<string, boolean>(), tables = new Set<string>(); let opaque = false, nodes = 0;
  const harmless = (value: any) => (Array.isArray(value) ? value : value ? [value] : []).every(item => bare(item?.condition) === 'survives_explosion');
  const entry = (value: any, sure: boolean): void => {
    if (!record(value) || ++nodes > 5000) return; const own = sure && harmless(value.conditions);
    switch (bare(value.type)) {
      case 'item': if (typeof value.name === 'string') items.set(full(value.name), items.get(full(value.name)) || own); return;
      case 'tag': if (typeof value.name === 'string') items.set('#' + full(value.name), false); return;
      case 'loot_table': { const next = value.value ?? value.name; if (typeof next === 'string') tables.add(full(next)); else table(next, own); return; }
      case 'alternatives': case 'group': case 'sequence': (Array.isArray(value.children) ? value.children : []).forEach((child: any, index: number) => entry(child, own && (bare(value.type) !== 'alternatives' || !index))); return;
      case 'empty': return;
      default: opaque = true; if (typeof value.name === 'string' && itemId.test(value.name)) items.set(value.name, false);
    }
  };
  const table = (value: any, sure: boolean): void => { for (const pool of Array.isArray(value?.pools) ? value.pools : []) { const entries = Array.isArray(pool?.entries) ? pool.entries : [], rolls = typeof pool?.rolls === 'number' ? pool.rolls : record(pool?.rolls) ? Number(pool.rolls.min ?? 0) : 1; for (const item of entries) entry(item, sure && entries.length === 1 && rolls >= 1 && harmless(pool.conditions)); } };
  table(json, true); return { id, items: [...items].slice(0, 2000), tables: [...tables], ...(opaque ? { opaque } : {}) };
}
export function advancement(id: string, json: any): Advancement { const rewards = record(json?.rewards) ? json.rewards : {}, list = (value: unknown) => (Array.isArray(value) ? value : []).filter((item): item is string => typeof item === 'string').map(item => full(item)); return { id, parent: typeof json?.parent === 'string' ? full(json.parent) : null, loot: list(rewards.loot), recipes: list(rewards.recipes) }; }
export function commands(id: string, text: string): Commands {
  const gives = new Set<string>(), calls = new Set<string>();
  for (const line of text.split('\n')) { if (/^\s*#/.test(line)) continue; const give = /(?:^|\brun\s+|^\s*\/?)give\s+\S+\s+([a-z0-9_.-]+:[a-z0-9_./-]+)/.exec(line); if (give) gives.add(give[1]); for (const call of line.matchAll(/(?:^|\s)function\s+(#?[a-z0-9_.-]+:[a-z0-9_./-]+)/g)) calls.add(call[1]); }
  return { id, gives: [...gives], calls: [...calls] };
}
/** Blocks a world generation file places by name. Structures are stored in a binary format and are not read. */
export const worldBlocks = (text: string): string[] => [...new Set([...text.matchAll(/"Name"\s*:\s*"([a-z0-9_.-]+:[a-z0-9_./-]+)"/g)].map(item => item[1]))];
export const firstProblem = (diagnostics: Diagnostic[]) => diagnostics.find(item => item.severity === 'error') || diagnostics[0];

/** The same crafting written twice compares equal: order of shapeless parts and of alternatives does not matter, geometry does. */
export function sameness(item: Recipe): string {
  const slots = item.in.map(slot => [...slot].sort().join('|')), out = item.out.map(([id, count]) => `${count}x${id}`).sort().join('+');
  return JSON.stringify([item.type, out, item.data || '', item.cond || '', item.grid ? item.grid.map(row => row.map(cell => cell < 0 ? '' : slots[cell])) : item.type === 'minecraft:crafting_shapeless' ? [...slots].sort() : slots]);
}
