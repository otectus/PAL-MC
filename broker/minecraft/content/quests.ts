/**
 * Reads FTB Quests files and answers what can be completed.
 *
 * The rules follow FTB Quests' own code (2001.4.22 and 2101.1.41): an ID is a signed 64-bit number written as
 * hexadecimal text or as a decimal number, a prerequisite whose ID nothing defines is dropped when the file loads,
 * and a quest waits for all, one, or a given number of its prerequisites. A cycle is therefore only a dead end when
 * no alternative leads into it.
 */
import { commands, full, itemId, type Ref } from './datapacks.ts';
import type { Parsed } from './parse.ts';

export type ObjectKind = 'group' | 'chapter' | 'quest' | 'link' | 'task' | 'reward' | 'table';
export type At = { path: string; line: number };
export type Definition = At & { id: string; kind: ObjectKind; name: string; owner: string | null };
export type Task = At & { id: string; type: string; items: Ref[]; count: number; optional: boolean; consumes: boolean | null; names?: { kind: 'advancement' | 'dimension' | 'entity' | 'biome' | 'structure' | 'stage' | 'stat' | 'observe'; value: string } };
export type Reward = At & { id: string; type: string; item: Ref | null; count: number; bonus: number; table: string | null; inline?: Table; command?: string; gives?: string[] };
export type Table = At & { id: string; name: string; rolls: number; empty: number; entries: { weight: number; reward: Reward }[]; crate: string | null };
export type Quest = At & {
  id: string; name: string; chapter: string; deps: string[]; /** Prerequisites written in a form that names nothing. */ odd: string[];
  need: 'all' | 'one'; started: boolean; min: number; minTasks: number; optional: boolean; repeat: boolean; branches: number; tasks: Task[]; rewards: Reward[];
};
export type TextUse = At & { key: string; where: string };
export type QuestBook = {
  definitions: Definition[]; quests: Map<string, Quest>; chapters: Map<string, At & { id: string; name: string; group: string | null; quests: string[] }>; tables: Map<string, Table>; groups: Map<string, string>;
  links: (At & { id: string; to: string })[]; texts: TextUse[]; /** `quests/lang/<locale>.snbt` of newer versions. */ lang: Map<string, Map<string, At & { text: string }>>; defaultConsume: boolean | null; files: number;
};

const record = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value);
const list = (value: unknown): any[] => Array.isArray(value) ? value : [];
const number = (value: unknown, fallback = 0) => { const out = typeof value === 'number' || typeof value === 'bigint' ? Number(value) : NaN; return Number.isFinite(out) ? out : fallback; };
const flag = (value: unknown) => value === true || value === 1;
const MAX = 0x7fffffffffffffffn;

/** The ID in the form FTB Quests prints, or null when it names nothing. Text is hexadecimal; numbers are decimal. */
export function questId(value: unknown): string | null {
  let id: bigint;
  if (typeof value === 'bigint') id = value; else if (typeof value === 'number') { if (!Number.isSafeInteger(value)) return null; id = BigInt(value); }
  else if (typeof value === 'string') { const text = /^#?([+-]?)([0-9a-f]{1,32})$/i.exec(value.trim()); if (!text) return null; id = BigInt('0x' + text[2]); if (id > MAX) return null; if (text[1] === '-') id = -id; }
  else return null;
  return id === 0n ? null : BigInt.asUintN(64, id).toString(16).toUpperCase().padStart(16, '0');
}
/** What an item task accepts, or the item a reward hands out. Filters from Item Filters are read when they list items or a tag. */
export function questItem(value: any, depth = 0): { refs: Ref[]; count: number } {
  if (typeof value === 'string') { const text = /^(?:(\d+)x\s+)?(#?[a-z0-9_.-]+(?::[a-z0-9_./-]+)?)/.exec(value.trim()); return text ? { refs: [text[2][0] === '#' ? '#' + full(text[2].slice(1)) : full(text[2])], count: Number(text[1] || 1) } : { refs: [], count: 1 }; }
  if (!record(value) || depth > 6 || typeof value.id !== 'string') return { refs: [], count: 1 };
  const count = number(value.count ?? value.Count, 1) || 1, tag = record(value.tag) ? value.tag : record(value.components) ? value.components : {};
  const inner = (items: any[]) => ({ refs: [...new Set(items.flatMap(item => questItem(item, depth + 1).refs))], count });
  switch (value.id) {
    case 'itemfilters:tag': return { refs: typeof tag.value === 'string' ? ['#' + full(tag.value)] : ['?an item filter'], count };
    case 'itemfilters:or': return inner(list(tag.items));
    case 'itemfilters:and': case 'itemfilters:not': case 'itemfilters:xor': case 'itemfilters:mod': case 'itemfilters:id_regex': case 'itemfilters:custom': case 'itemfilters:strong_nbt': case 'itemfilters:weak_nbt': return { refs: ['?an item filter'], count };
    case 'ftbfiltersystem:smart_filter': { const text = Object.values(tag).find(item => typeof item === 'string') as string | undefined, whole = /^(?:or)?\(?((?:item_tag|item)\([a-z0-9_.:/-]+\))+\)?$/.test(text || ''); return { refs: whole ? [...text!.matchAll(/(item_tag|item)\(([a-z0-9_.:/-]+)\)/g)].map(item => (item[1] === 'item_tag' ? '#' : '') + full(item[2])) : ['?a smart filter'], count }; }
    case 'ftbquests:missing': case 'minecraft:air': return { refs: [], count };
  }
  return { refs: itemId.test(full(value.id)) ? [full(value.id)] : [], count };
}

export function readQuests(files: { path: string; /** Below the quests folder. */ rel: string; parsed: Parsed }[]): QuestBook {
  const book: QuestBook = { definitions: [], quests: new Map(), chapters: new Map(), tables: new Map(), groups: new Map(), links: [], texts: [], lang: new Map(), defaultConsume: null, files: files.length };
  const define = (id: string | null, kind: ObjectKind, name: string, owner: string | null, at: At) => { if (id) book.definitions.push({ id, kind, name, owner, ...at }); };
  const texts = (value: unknown, where: string, at: At) => { for (const text of Array.isArray(value) ? value : [value]) if (typeof text === 'string') { for (const key of text.matchAll(/\{([A-Za-z0-9_][A-Za-z0-9_.-]*)\}/g)) book.texts.push({ key: key[1], where, ...at }); if (text[0] === '{' || text[0] === '[') for (const key of text.matchAll(/"translate"\s*:\s*"([^"]{1,200})"/g)) book.texts.push({ key: key[1], where, ...at }); } };
  for (const file of files) {
    const { value, lineOf } = file.parsed; if (!record(value)) continue; const parsed = file.parsed, at = (...path: (string | number)[]): At => ({ path: file.path, line: lineOf.call(parsed, ...path) ?? 1 });
    const title = (item: any, fallback: string) => typeof item?.title === 'string' && item.title ? item.title.slice(0, 120) : fallback;
    const reward = (item: any, path: (string | number)[], owner: string): Reward => {
      const got = questItem(item.item), id = questId(item.id) || '', type = String(item.type || 'item').replace(/^ftbquests:/, ''), where = at(...path), out: Reward = { ...where, id, type, item: got.refs[0] || null, count: number(item.count, 0) || got.count, bonus: number(item.random_bonus), table: questId(item.table_id) };
      if (record(item.table_data)) out.inline = table(item.table_data, [...path, 'table_data'], 'an internal table', '');
      if (type === 'command' && typeof item.command === 'string') { out.command = item.command.slice(0, 300); const { gives } = commands('', item.command.replace(/^\//, '')); if (gives.length) out.gives = gives; }
      define(id, 'reward', type, owner, where); texts(item.title, 'reward title', where); return out;
    };
    function table(item: any, path: (string | number)[], name: string, id: string): Table { const entries = list(item.rewards).filter(record).map((entry, index) => ({ weight: number(entry.weight, 1), reward: reward(entry, [...path, 'rewards', index], id) })); return { ...at(...path), id, name: title(item, name), rolls: number(item.loot_size, 1), empty: number(item.empty_weight), entries, crate: record(item.loot_crate) ? String(item.loot_crate.string_id || '') || null : null }; }
    const [folder] = file.rel.split('/');
    if (file.rel === 'data.snbt') { book.defaultConsume = value.default_consume_items === undefined ? null : flag(value.default_consume_items); texts(value.title, 'file title', at('title')); }
    else if (file.rel === 'chapter_groups.snbt') list(value.chapter_groups).forEach((group, index) => { const id = questId(group?.id); if (!id) return; const where = at('chapter_groups', index); book.groups.set(id, title(group, id)); define(id, 'group', title(group, id), null, where); texts(group.title, 'group title', where); });
    else if (folder === 'lang') { const locale = file.rel.slice(5).replace(/\.snbt$/, '').toLowerCase(), map = new Map<string, At & { text: string }>(); for (const [key, text] of Object.entries(value)) { const joined = Array.isArray(text) ? text.join('\n') : String(text); map.set(key, { ...at(key), text: joined.slice(0, 2000) }); texts(text, 'quest text', at(key)); } book.lang.set(locale, map); }
    else if (folder === 'reward_tables') { const id = questId(value.id), name = title(value, file.rel.slice(14).replace(/\.snbt$/, '')); if (id) { define(id, 'table', name, null, at('id')); book.tables.set(id, { ...table(value, [], name, id), ...at('id') }); texts(value.title, 'table title', at('title')); } }
    else if (folder === 'chapters') {
      const id = questId(value.id); if (!id) continue; const name = title(value, String(value.filename || file.rel.slice(9).replace(/\.snbt$/, ''))), chapter = { ...at('id'), id, name, group: questId(value.group), quests: [] as string[] };
      define(id, 'chapter', name, chapter.group, at('id')); texts(value.title, 'chapter title', at('title')); texts(value.subtitle, 'chapter subtitle', at('subtitle')); book.chapters.set(id, chapter);
      list(value.quest_links).forEach((link, index) => { const own = questId(link?.id), to = questId(link?.linked_quest), where = at('quest_links', index); define(own, 'link', 'link', id, where); if (to) book.links.push({ ...where, id: own || '', to }); });
      list(value.quests).forEach((item, index) => {
        const questKey = questId(item?.id); if (!questKey) return; const path = ['quests', index] as (string | number)[], where = at(...path, 'id'), deps: string[] = [], odd: string[] = [];
        for (const dep of list(item.dependencies)) { const found = questId(dep); if (found) { if (!deps.includes(found)) deps.push(found); } else odd.push(String(dep).slice(0, 60)); }
        const tasks = list(item.tasks).filter(record).map((task, position): Task => {
          const type = String(task.type || 'item').replace(/^ftbquests:/, ''), got = questItem(task.item), own = at(...path, 'tasks', position), taskId = questId(task.id) || ''; define(taskId, 'task', type, questKey, own); texts(task.title, 'task title', own);
          const names = (['advancement', 'dimension', 'entity', 'biome', 'structure', 'stage', 'stat'] as const).find(kind => type === (kind === 'entity' ? 'kill' : kind) && typeof task[kind] === 'string' && task[kind]);
          return { ...own, id: taskId, type, items: type === 'item' ? got.refs.length ? got.refs : ['?an item'] : [], count: number(task.count, got.count) || 1, optional: flag(task.optional_task), consumes: task.consume_items === undefined ? null : flag(task.consume_items), ...(names ? { names: { kind: names, value: task[names] } } : type === 'observation' && typeof task.to_observe === 'string' ? { names: { kind: 'observe' as const, value: task.to_observe } } : {}) };
        });
        const requirement = String(item.dependency_requirement || 'all_completed');
        const quest: Quest = { ...where, id: questKey, name: title(item, ''), chapter: id, deps, odd, need: requirement.startsWith('one') ? 'one' : 'all', started: requirement.endsWith('started'), min: number(item.min_required_dependencies), minTasks: number(item.min_required_tasks), optional: flag(item.optional), repeat: flag(item.can_repeat), branches: number(item.max_completable_dependents), tasks, rewards: list(item.rewards).filter(record).map((entry, position) => reward(entry, [...path, 'rewards', position], questKey)) };
        define(questKey, 'quest', quest.name, id, where); chapter.quests.push(questKey); book.quests.set(questKey, quest);
        for (const key of ['title', 'subtitle', 'description']) texts(item[key], `quest ${key}`, at(...path, key));
      });
    }
  }
  // A quest without a title of its own shows the first task's; newer versions keep titles in the language files.
  const english = book.lang.get('en_us'); for (const quest of book.quests.values()) quest.name = (quest.name || english?.get(`quest.${quest.id}.title`)?.text || quest.tasks.flatMap(task => task.items.filter(ref => ref[0] !== '?').map(ref => ref.split(':')[1].replaceAll('_', ' ')))[0] || quest.tasks[0]?.type || quest.id).slice(0, 120);
  for (const chapter of book.chapters.values()) { const text = english?.get(`chapter.${chapter.id}.title`)?.text; if (text) chapter.name = text.slice(0, 120); }
  return book;
}
const titleKey = /\{([A-Za-z0-9_][A-Za-z0-9_.-]*)\}/g;
/** Whether a title is only a name for a text kept in the pack's language files. */
export const namesAreKeys = (book: QuestBook) => [...book.quests.values(), ...book.chapters.values()].some(item => item.name.search(titleKey) >= 0);
/** Puts titles as players read them: keys replaced by the pack's English text, colour codes taken out. */
export function readableNames(book: QuestBook, english: ReadonlyMap<string, string>) {
  const plain = (name: string) => name.replace(titleKey, (whole, key: string) => english.get(key) ?? whole).replace(/(?<!\\)&[0-9a-fk-or]/gi, '').trim().slice(0, 120) || name;
  for (const quest of book.quests.values()) quest.name = plain(quest.name); for (const chapter of book.chapters.values()) chapter.name = plain(chapter.name); for (const item of book.definitions) item.name = plain(item.name);
}

export type Progress = { done: Set<string>; /** Quests whose prerequisites can be met. */ open: Set<string> };
/** Every quest that can be completed, as a least fixed point. `able` says whether the tasks themselves can be done. */
export function progress(book: QuestBook, able: (quest: Quest) => boolean = () => true): Progress {
  const done = new Set<string>(), open = new Set<string>(), chapters = new Set<string>(), groups = new Set<string>(), owner = new Map<string, string>(), waiting = new Map<string, Set<string>>(), queue: string[] = [...book.quests.keys()], queued = new Set(queue);
  for (const quest of book.quests.values()) for (const task of quest.tasks) if (task.id) owner.set(task.id, quest.id);
  for (const quest of book.quests.values()) for (const dep of quest.deps) { const add = (key: string) => { const set = waiting.get(key); if (set) set.add(quest.id); else waiting.set(key, new Set([quest.id])); }; add(owner.get(dep) ?? dep); }
  const met = (quest: Quest, dep: string) => { const at = owner.get(dep) ?? dep; return book.quests.has(at) ? (quest.started ? open : done).has(at) : book.chapters.has(at) ? chapters.has(at) : groups.has(at); };
  const wake = (id: string) => { for (const next of waiting.get(id) || []) if (!queued.has(next)) { queued.add(next); queue.push(next); } };
  while (queue.length) {
    const id = queue.pop()!, quest = book.quests.get(id)!; queued.delete(id); if (done.has(id)) continue;
    const deps = quest.deps.filter(dep => exists(book, owner, dep)), count = deps.filter(dep => met(quest, dep)).length;
    if (!open.has(id)) { if (!(quest.min > 0 ? count >= quest.min : quest.need === 'one' && deps.length ? count > 0 : count === deps.length)) continue; open.add(id); wake(id); }
    if (!able(quest)) continue; done.add(id); wake(id);
    const chapter = book.chapters.get(quest.chapter)!; if (!chapters.has(chapter.id) && chapter.quests.every(item => done.has(item) || book.quests.get(item)!.optional)) { chapters.add(chapter.id); wake(chapter.id); const { group } = chapter; if (group && [...book.chapters.values()].every(item => item.group !== group || chapters.has(item.id))) { groups.add(group); wake(group); } }
  }
  return { done, open };
}
const exists = (book: QuestBook, owner: Map<string, string>, id: string) => book.quests.has(id) || book.chapters.has(id) || book.groups.has(id) || owner.has(id);

export type Cycle = { quests: string[]; closed: boolean; /** Quests outside it that wait for it. */ behind: number };
export type Duplicate = { id: string; definitions: Definition[] };
export type Structure = { missing: { quest: Quest; id: string }[]; self: Quest[]; cycles: Cycle[]; short: { quest: Quest; have: number }[]; branches: { quest: Quest; parent: Quest; need: number }[]; duplicates: Duplicate[]; badLinks: (At & { id: string; to: string })[]; badTables: { reward: Reward; owner: string }[]; depth: Map<string, number> };
export function structure(book: QuestBook): Structure {
  const byId = new Map<string, Definition[]>(); for (const item of book.definitions) { const same = byId.get(item.id); if (same) same.push(item); else byId.set(item.id, [item]); }
  const owner = new Map<string, string>(); for (const quest of book.quests.values()) for (const task of quest.tasks) if (task.id) owner.set(task.id, quest.id);
  const real = (quest: Quest) => quest.deps.filter(dep => exists(book, owner, dep)), next = (quest: Quest) => real(quest).flatMap(dep => { const at = owner.get(dep) ?? dep; return book.quests.has(at) ? [at] : book.chapters.get(at)?.quests || []; });
  const { done, open } = progress(book), missing: Structure['missing'] = [], self: Quest[] = [], short: Structure['short'] = [], branches: Structure['branches'] = [];
  for (const quest of book.quests.values()) {
    for (const id of quest.deps) if (!exists(book, owner, id)) missing.push({ quest, id }); if (quest.deps.some(dep => (owner.get(dep) ?? dep) === quest.id)) self.push(quest);
    const have = real(quest).length; if (quest.min > have) short.push({ quest, have });
    if (quest.need === 'all' && !quest.min) { const parents = new Map<string, number>(); for (const dep of real(quest)) for (const parent of book.quests.get(dep)?.deps || []) if ((book.quests.get(parent)?.branches || 0) > 0) parents.set(parent, (parents.get(parent) || 0) + 1); for (const [id, count] of parents) { const parent = book.quests.get(id)!; if (count > parent.branches) branches.push({ quest, parent, need: count }); } }
  }
  const cycles = components([...book.quests.keys()], id => next(book.quests.get(id)!)).filter(group => group.length > 1).map((group): Cycle => {
    const members = new Set(group), closed = group.some(id => !open.has(id)); let behind = 0;
    if (closed) { const seen = new Set(group), queue = [...group], after = new Map<string, string[]>(); for (const quest of book.quests.values()) for (const id of next(quest)) { const same = after.get(id); if (same) same.push(quest.id); else after.set(id, [quest.id]); } while (queue.length) for (const id of after.get(queue.pop()!) || []) if (!seen.has(id) && !done.has(id)) { seen.add(id); queue.push(id); if (!members.has(id)) behind++; } }
    return { quests: group, closed, behind };
  });
  // The longest way in through prerequisites, with every cycle counted once.
  const depth = new Map<string, number>(), measure = (start: string) => { const stack: [string, boolean][] = [[start, false]], path = new Set<string>(); while (stack.length) { const [id, back] = stack.pop()!; if (back) { path.delete(id); depth.set(id, Math.max(0, ...next(book.quests.get(id)!).filter(dep => dep !== id && depth.has(dep)).map(dep => depth.get(dep)! + 1))); continue; } if (depth.has(id) || path.has(id)) continue; path.add(id); stack.push([id, true]); for (const dep of next(book.quests.get(id)!)) if (!depth.has(dep) && !path.has(dep)) stack.push([dep, false]); } };
  for (const id of book.quests.keys()) measure(id);
  const every = [...[...book.quests.values()].flatMap(quest => quest.rewards.map(reward => ({ reward, owner: quest.id }))), ...[...book.tables.values()].flatMap(table => table.entries.map(entry => ({ reward: entry.reward, owner: table.id })))];
  return {
    missing, self, cycles, short, branches, depth, duplicates: [...byId].filter(([, same]) => same.length > 1).map(([id, definitions]) => ({ id, definitions })), badLinks: book.links.filter(link => !book.quests.has(link.to)),
    badTables: every.filter(({ reward }) => ['random', 'loot', 'choice', 'all_table'].includes(reward.type) && !reward.inline && (!reward.table || !book.tables.has(reward.table))),
  };
}
/** Strongly connected groups, without recursion. */
export function components(ids: string[], next: (id: string) => string[]): string[][] {
  const index = new Map<string, number>(), low = new Map<string, number>(), on = new Set<string>(), stack: string[] = [], out: string[][] = []; let count = 0;
  for (const start of ids) {
    if (index.has(start)) continue; const work: { id: string; edges: string[]; at: number }[] = [], enter = (id: string) => { index.set(id, count); low.set(id, count++); stack.push(id); on.add(id); work.push({ id, edges: next(id), at: 0 }); }; enter(start);
    while (work.length) {
      const top = work.at(-1)!;
      if (top.at < top.edges.length) { const to = top.edges[top.at++]; if (!index.has(to)) enter(to); else if (on.has(to)) low.set(top.id, Math.min(low.get(top.id)!, index.get(to)!)); continue; }
      work.pop(); const parent = work.at(-1); if (parent) low.set(parent.id, Math.min(low.get(parent.id)!, low.get(top.id)!));
      if (low.get(top.id) === index.get(top.id)) { const group: string[] = []; for (;;) { const id = stack.pop()!; on.delete(id); group.push(id); if (id === top.id) break; } out.push(group.reverse()); }
    }
  }
  return out;
}

export type Gain = { quest: Quest; item: Ref; /** Always handed out. */ sure: number; /** The most one claim can give, when that is known. */ most: number; /** Average per claim, when every weight is known. */ mean: number | null; how: 'fixed' | 'random' | 'choice' };
/** What a quest hands out. Chances, choices and fixed amounts stay apart; they are never added up. */
export function gains(book: QuestBook, quest: Quest): Gain[] {
  const out: Gain[] = [];
  const add = (reward: Reward, how: Gain['how'], mean: number | null, sure: boolean, depth: number): void => {
    if (depth > 4) return; const item = reward.item, table = reward.inline || (reward.table ? book.tables.get(reward.table) : undefined);
    if (reward.type === 'item' && item) { out.push({ quest, item, sure: sure ? reward.count : 0, most: reward.count + reward.bonus, mean: mean === null ? null : mean * (reward.count + reward.bonus / 2), how }); return; }
    if (reward.gives) for (const id of reward.gives) out.push({ quest, item: id, sure: 0, most: 1, mean: null, how });
    if (!table) return; const total = table.entries.reduce((sum, entry) => sum + entry.weight, 0) + (reward.type === 'loot' ? table.empty : 0);
    for (const entry of table.entries) {
      if (reward.type === 'all_table') add(entry.reward, how, mean, sure, depth + 1);
      else if (reward.type === 'choice') add(entry.reward, 'choice', null, false, depth + 1);
      // An entry of weight zero is always handed out; the others are drawn once per roll.
      else if (!entry.weight) add(entry.reward, how, mean, sure, depth + 1); else add(entry.reward, how === 'choice' ? how : 'random', mean === null || !total ? null : mean * table.rolls * entry.weight / total, false, depth + 1);
    }
  };
  for (const reward of quest.rewards) add(reward, 'fixed', 1, true, 0); return out;
}
