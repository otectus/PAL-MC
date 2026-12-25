/**
 * What a player can get to: the least fixed point over recipes, loot, world generation, quest rewards and scripts.
 *
 * Anything that cannot be decided from files counts as possible, so "no known way" means that even the most generous
 * reading of the files offers none. Vanilla items are taken as obtainable, because the game's own recipes and drops
 * are not part of a pack. What a mod hands out in its code cannot be seen and stays a stated gap.
 */
import type { Ref } from './datapacks.ts';
import type { Graph, Known, Place } from './graph.ts';
import { gains, progress, type Progress, type Quest } from './quests.ts';

export type Producer = { kind: 'recipe' | 'loot' | 'world' | 'quest' | 'script' | 'modifier' | 'function' | 'declared'; label: string; place: Place | null; needs: Ref[][]; quest?: Quest; known?: Known; open?: string };
export type Reach = { graph: Graph; got: Map<string, { step: number; by: Producer | null }>; progress: Progress | null; producers: Map<string, Producer[]>; reachable(ref: Ref): boolean };

export function reach(graph: Graph, declared: string[] = []): Reach {
  const producers = new Map<string, Producer[]>(), got: Reach['got'] = new Map(), waiting = new Map<string, [item: string, by: Producer][]>(), queue: string[] = []; let step = 0;
  const add = (item: Ref, by: Producer) => { const targets = item[0] === '#' ? [...graph.members(item.slice(1))] : item[0] === '?' || item[0] === '@' ? [] : [item]; for (const id of targets) { const same = producers.get(id); if (same) same.push(by); else producers.set(id, [by]); } };
  const free = (ref: Ref): boolean => ref[0] === '?' || ref[0] === '@' || ref.startsWith('minecraft:') || ref[0] === '#' && (ref.startsWith('#minecraft:') || graph.outside(ref.slice(1)) || !!graph.tags.get('item ' + ref.slice(1))?.open || [...graph.members(ref.slice(1))].some(item => item.startsWith('minecraft:')));
  const met = (ref: Ref): boolean => free(ref) || (ref[0] === '#' ? [...graph.members(ref.slice(1))].some(item => got.has(item)) : got.has(ref));
  const give = (item: string, by: Producer | null) => { if (got.has(item)) return; got.set(item, { step: step++, by }); queue.push(item); };

  for (const id of declared) if (id[0] === '#') for (const item of graph.members(id.slice(1))) add(item, { kind: 'declared', label: 'named as obtainable elsewhere', place: null, needs: [] }); else add(id, { kind: 'declared', label: 'named as obtainable elsewhere', place: null, needs: [] });
  for (const list of graph.recipes.values()) for (const known of list) if (known.state !== 'off') for (const [item] of known.recipe.out) add(item, { kind: 'recipe', label: known.recipe.id, place: graph.place(known.layer, known.path, known.line), needs: known.recipe.in, known, ...(known.state === 'maybe' ? { open: known.why } : {}) });
  // A block's drops need the block; any other table is a source of its own, whose chances are not judged here.
  for (const [id, copies] of graph.loot) for (const { table, layer, path } of copies) { const block = /^([^:]+):blocks\/(.+)$/.exec(id), needs = block ? [[block[1] + ':' + block[2]]] : []; if (block && graph.world.has(needs[0][0])) needs.length = 0; for (const [item] of table.items) if (item !== needs[0]?.[0]) add(item, { kind: 'loot', label: id, place: graph.place(layer, path), needs }); }
  for (const block of graph.world) if (graph.selfDrops.has(block) || !graph.loot.has(block.replace(':', ':blocks/'))) add(block, { kind: 'world', label: `${block} in the world`, place: null, needs: [] });
  for (const { item, layer, path } of graph.modifiers) add(item, { kind: 'modifier', label: path, place: graph.place(layer, path), needs: [] });
  for (const { value, layer, path } of graph.functions) for (const item of value.gives) add(item, { kind: 'function', label: value.id, place: graph.place(layer, path), needs: [] });
  for (const edit of graph.scripts.edits) if (edit.op === 'loot' || edit.op === 'give') add(edit.item, { kind: 'script', label: edit.op === 'loot' ? 'loot added by a script' : 'handed out by a script', place: { target: graph.labels.pack, path: edit.file, line: edit.line }, needs: [], ...(edit.when.length ? { open: edit.when.join(' and ') } : {}) });
  const book = graph.quests; let state: Progress | null = null; const paid = new Set<string>(), rewards = new Map<string, Ref[]>();
  if (book) for (const quest of book.quests.values()) { const refs = [...new Set(gains(book, quest).map(gain => gain.item))]; if (refs.length) rewards.set(quest.id, refs); for (const ref of refs) add(ref, { kind: 'quest', label: quest.name, place: { target: graph.labels.pack, path: quest.path, line: quest.line }, needs: quest.tasks.filter(task => task.items.length && !task.optional).map(task => task.items), quest }); }

  const ready = (by: Producer) => by.needs.every(slot => slot.some(met));
  const settle = () => { while (queue.length) for (const [item, by] of waiting.get(queue.shift()!) || []) if (!got.has(item) && ready(by)) give(item, by); };
  for (const [item, list] of producers) for (const by of list) if (by.kind !== 'quest') for (const slot of by.needs) if (!slot.some(free)) for (const ref of slot) for (const id of ref[0] === '#' ? graph.members(ref.slice(1)) : [ref]) { const same = waiting.get(id); if (same) same.push([item, by]); else waiting.set(id, [[item, by]]); }
  for (const [item, list] of producers) { const by = list.find(one => one.kind !== 'quest' && ready(one)); if (by) give(item, by); } settle();
  // Quests hand out items and items complete quests, so both go on until neither moves.
  if (book) for (;;) {
    state = progress(book, quest => { const tasks = quest.tasks.filter(task => !task.optional), met_ = tasks.filter(task => !task.items.length || task.items.some(met)).length; return met_ >= (quest.minTasks > 0 ? Math.min(quest.minTasks, tasks.length) : tasks.length); }); let more = false;
    for (const id of state.done) if (!paid.has(id)) { paid.add(id); for (const ref of rewards.get(id) || []) for (const item of ref[0] === '#' ? graph.members(ref.slice(1)) : [ref]) if (!got.has(item)) { more = true; give(item, producers.get(item)?.find(by => by.quest?.id === id) || null); } } if (!more) break; settle();
  }
  return { graph, got, progress: state, producers, reachable: met };
}

export type Link = { what: string; how: string; place: Place | null };
/** `need` is the item the last quest of a chain asks for in vain; `gone` the recipe for it that was switched off. */
export type Chain = { end: 'cycle' | 'none' | 'removed' | 'undefined' | 'quest'; links: Link[]; loop?: string[]; /** The circle is one of quests, by name, rather than of items. */ quests?: true; need?: Ref; gone?: Known };
/** Why something cannot be reached: the shortest line of requirements down to what has no source, or back to itself. */
export function blocking(state: Reach, start: Ref): Chain {
  const { graph } = state, trail = new Map<string, Link>(), before = new Map<string, string | null>([[start, null]]), queue: Ref[] = [start], line = (end: Ref, last: Link): Link[] => { const out = [last]; for (let at = before.get(end) ?? null; at; at = before.get(at) ?? null) out.unshift(trail.get(at)!); return out; };
  let loop: Chain | null = null;
  while (queue.length && trail.size < 3000) {
    const ref = queue.shift()!; if (ref[0] === '#') {
      const members = [...graph.members(ref.slice(1))]; if (!members.length) return { end: graph.has(ref) === false ? 'undefined' : 'none', links: line(ref, { what: ref, how: graph.has(ref) === false ? 'No file defines this tag' : 'This tag has no items', place: null }) };
      trail.set(ref, { what: ref, how: `Any of ${members.length} ${members.length === 1 ? 'item' : 'items'} would do, and none can be obtained`, place: null }); for (const item of members.slice(0, 40)) if (!before.has(item)) { before.set(item, ref); queue.push(item); } continue;
    }
    const list = state.producers.get(ref) || [];
    if (!list.length) { const gone = removedBy(graph, ref); return { end: graph.has(ref) === false ? 'undefined' : gone ? 'removed' : 'none', links: line(ref, { what: ref, how: graph.has(ref) === false ? 'Nothing registers this item' : gone ? `${gone.why || 'It is switched off'} (${gone.recipe.id}), and nothing else makes it` : 'No recipe, loot, world generation, quest or script in these files gives it', place: gone?.by || (gone ? graph.place(gone.layer, gone.path, gone.line) : null) }), ...(gone && graph.has(ref) !== false ? { gone } : {}) }; }
    // The source with the fewest things missing leads the explanation.
    const open = list.map(by => ({ by, missing: by.needs.filter(slot => !slot.some(state.reachable)) })).sort((a, b) => a.missing.length - b.missing.length), best = open[0];
    if (!best.missing.length && best.by.quest) { const chain = questBlock(state, best.by.quest); return { ...chain, links: [...line(ref, { what: ref, how: `Only the quest “${best.by.quest.name}” gives it`, place: best.by.place }), ...chain.links] }; }
    trail.set(ref, { what: ref, how: best.by.kind === 'quest' ? `Given by the quest “${best.by.label}”, which needs ${best.missing.map(slot => slot.slice(0, 3).join(' or ')).join(' and ')}` : `${best.by.kind === 'loot' ? 'Dropped through' : 'Made by'} ${best.by.label}, which needs ${best.missing.map(slot => slot.slice(0, 3).join(' or ')).join(' and ')}`, place: best.by.place });
    for (const { missing } of open.slice(0, 6)) for (const slot of missing) for (const need of slot.slice(0, 40)) if (!before.has(need)) { before.set(need, ref); queue.push(need); } else if (!loop) { const path = [ref]; let at: string | null = ref; while (at && at !== need) { at = before.get(at) ?? null; if (at) path.unshift(at); } if (at === need) loop = { end: 'cycle', links: line(ref, trail.get(ref)!), loop: path.filter(item => item[0] !== '#') }; }
  }
  return loop || { end: 'none', links: line(start, trail.get(start) || { what: start, how: 'No known source', place: null }) };
}
function questBlock(state: Reach, quest: Quest): Chain {
  const { graph } = state, seen = new Set<string>(), links: Link[] = []; let at: Quest | undefined = quest;
  while (at) {
    if (seen.has(at.id)) return { end: 'cycle', links, loop: [...seen].slice([...seen].indexOf(at.id)).map(id => graph.quests!.quests.get(id)!.name), quests: true }; seen.add(at.id); const place = { target: graph.labels.pack, path: at.path, line: at.line };
    const next: Quest | undefined = at.deps.map(id => graph.quests!.quests.get(id)).find(dep => dep && !state.progress!.done.has(dep.id)), task = at.tasks.find(item => item.items.length && !item.optional && !item.items.some(state.reachable));
    if (state.progress!.open.has(at.id) || !next) { if (task) { links.push({ what: at.name, how: `The quest asks for ${task.items.slice(0, 3).join(' or ')}, which cannot be obtained`, place: { ...place, line: task.line } }); } else links.push({ what: at.name, how: 'Its prerequisites can never all be met', place }); return { end: 'quest', links, ...(task ? { need: task.items[0] } : {}) }; }
    links.push({ what: at.name, how: `Waits for the quest “${next.name}”`, place }); at = next;
  }
  return { end: 'quest', links };
}
export const questBlocked = questBlock;
/**
 * Whether the files settle that a chain is closed. A mod's own recipes that only turn two items into each other, such
 * as a block and its slab, say nothing: the mod hands the first one out in code. Once the pack changed one of them, or
 * a definition is missing, the block is real as far as files go.
 */
export function settled(state: Reach, chain: Chain): boolean {
  if (chain.end === 'quest' && chain.need) { const deeper = blocking(state, chain.need); return deeper.end === 'quest' ? true : settled(state, deeper); }
  if (chain.end !== 'cycle' || chain.quests) return chain.end !== 'none';
  const { graph } = state, loop = new Set(chain.loop); return [...graph.recipes.values(), ...graph.replaced.values()].some(list => list.some(known => (known.layer.authored || known.state === 'off' && !!known.by || !!known.changed) && known.recipe.out.some(([id]) => loop.has(id))));
}
/** The least that would open a blocked chain: what to change, where, and what stays unknown until the game runs it. */
export type Correction = { subject: string; change: string; place: Place | null; open: string };
export function correction(state: Reach, chain: Chain, depth = 0): Correction {
  const last = chain.links.at(-1)!, asking = [...chain.links].reverse().find(link => link !== last && link.place), names = (list: string[]) => list.slice(0, 8).join(' → ');
  if (chain.end === 'quest' && chain.need && depth < 8) { const deeper = blocking(state, chain.need); if (deeper.end !== 'quest' || deeper.need !== chain.need) return correction(state, { ...deeper, links: [last, ...deeper.links] }, depth + 1); }
  if (chain.end === 'quest') return { subject: last.what, change: `Change the prerequisites of “${last.what}” so that enough of them can be completed.`, place: last.place, open: 'Whether players already past this quest keep their progress.' };
  if (chain.end === 'removed') return { subject: last.what, change: `Keep one recipe for ${last.what}: exempt ${chain.gone?.recipe.id || 'it'} from what switches it off, or add another recipe.`, place: last.place, open: chain.gone?.why ? `Whether ${last.what} was left out on purpose: ${chain.gone.why}.` : 'Whether it was switched off on purpose.' };
  if (chain.end === 'undefined') return { subject: last.what, change: `Name ${last.what[0] === '#' ? 'a tag that exists' : 'an item that exists'} in place of ${last.what}${asking ? '' : ' where it is asked for'}, or add what registers it.`, place: asking?.place || last.place, open: 'Whether a mod that is missing here would add it.' };
  if (chain.end === 'cycle') { const { quests } = chain; return { subject: chain.loop?.[0] || last.what, change: quests ? `Take one prerequisite out of the circle ${names([...chain.loop!, chain.loop![0]])}.` : `Give one of ${chain.loop!.slice(0, 8).join(', ')} a source that needs none of the others, such as one recipe or a quest reward.`, place: last.place, open: quests ? 'Which of them is meant to come first.' : 'Whether a drop or trade made in code already starts the circle.' }; }
  return { subject: last.what, change: `Add one source for ${last.what}, such as a recipe, a loot entry or a quest reward, or ask for something else.`, place: last.place || asking?.place || null, open: `Whether a mod already hands out ${last.what} in code. If it does, name it under external and ask again.` };
}
/** A recipe for the item that a script or a condition switched off. */
export const removedBy = (graph: Graph, item: string): Known | null => { let found: Known | null = null; for (const list of graph.recipes.values()) for (const known of list) if (known.state === 'off' && known.recipe.out.some(([id]) => id === item)) { if (known.by) return known; found ??= known; } return found; };
/** How a reachable item is obtained, from what is taken as given up to the item. */
export function route(state: Reach, item: string, limit = 12): Link[] {
  const out: Link[] = [], seen = new Set<string>(), visit = (id: string): void => {
    if (seen.has(id) || out.length >= limit) return; seen.add(id); const found = state.got.get(id), by = found?.by; if (!by) return;
    for (const slot of by.needs) { if (slot.some(ref => ref[0] !== '#' && ref.startsWith('minecraft:'))) continue; const ids = slot.flatMap(ref => ref[0] === '#' ? [...state.graph.members(ref.slice(1))] : [ref]).filter(ref => (state.got.get(ref)?.step ?? Infinity) < found.step).sort((a, b) => state.got.get(a)!.step - state.got.get(b)!.step); if (ids.length) visit(ids[0]); }
    if (out.length < limit) out.push({ what: id, how: `${{ recipe: 'Made by', loot: 'Dropped through', world: 'Found as', quest: 'Given by the quest', script: 'Given:', modifier: 'Added to loot by', function: 'Given by the function', declared: 'Taken as given:' }[by.kind]} ${by.label}${by.open ? ` (only if: ${by.open})` : ''}`, place: by.place });
  };
  visit(item); return out;
}
