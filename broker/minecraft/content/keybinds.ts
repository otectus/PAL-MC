/**
 * Default key bindings and whether they collide.
 *
 * Defaults come from `new KeyMapping(...)` in the project's source and in the installed mods' compiled classes.
 * What the player has set comes only from the `key_` lines of options.txt and is shown separately; no other setting
 * is read. Two bindings collide by the rule NeoForge and Forge use: their contexts overlap, and either the same key
 * is held with modifiers that overlap, or one binding's key is the other's modifier.
 */
import { ACC, ClassFormatError, parseClass } from '../jvm-index.ts';
import { callsIn, names, textValue, type Source } from '../java-source.ts';
import type { Context } from '../operations.ts';
import { withZip } from '../packs.ts';
import { ReadRefusal, type ConfinedRoot, type CoverageLog } from '../reader.ts';
import { plural, type Report } from '../report.ts';
import type { Span } from '../types.ts';
import type { InstalledView, ProjectView } from '../workspace.ts';
import { ZipSecurityError } from '../zip-reader.ts';

export type KeyContext = 'UNIVERSAL' | 'GUI' | 'IN_GAME' | 'unknown';
export type Binding = { action: string; key: string | null; modifier: string; context: KeyContext; owner: string; span: Span | null };
const codes = new Map<number, string>([[32, 'space'], [39, 'apostrophe'], [44, 'comma'], [45, 'minus'], [46, 'period'], [47, 'slash'], [59, 'semicolon'], [61, 'equal'], [91, 'left.bracket'], [92, 'backslash'], [93, 'right.bracket'], [96, 'grave.accent'], [161, 'world.1'], [162, 'world.2'], [256, 'escape'], [257, 'enter'], [258, 'tab'], [259, 'backspace'], [260, 'insert'], [261, 'delete'], [262, 'right'], [263, 'left'], [264, 'down'], [265, 'up'], [266, 'page.up'], [267, 'page.down'], [268, 'home'], [269, 'end'], [280, 'caps.lock'], [281, 'scroll.lock'], [282, 'num.lock'], [283, 'print.screen'], [284, 'pause'], [330, 'keypad.decimal'], [331, 'keypad.divide'], [332, 'keypad.multiply'], [333, 'keypad.subtract'], [334, 'keypad.add'], [335, 'keypad.enter'], [336, 'keypad.equal'], [340, 'left.shift'], [341, 'left.control'], [342, 'left.alt'], [343, 'left.win'], [344, 'right.shift'], [345, 'right.control'], [346, 'right.alt'], [347, 'right.win'], [348, 'menu']]);
for (let at = 0; at < 10; at++) { codes.set(48 + at, String(at)); codes.set(320 + at, 'keypad.' + at); } for (let at = 0; at < 26; at++) codes.set(65 + at, String.fromCharCode(97 + at)); for (let at = 0; at < 25; at++) codes.set(290 + at, 'f' + (at + 1));
const byName = new Map([...codes].map(([code, name]) => [name.replaceAll('.', '_').toUpperCase(), code])); for (const [alias, code] of [['ESC', 256], ['RETURN', 257], ['PAGEUP', 266], ['PAGEDOWN', 267], ['PRTSC', 283], ['LSHIFT', 340], ['LCONTROL', 341], ['LALT', 342], ['RSHIFT', 344], ['RCONTROL', 345], ['RALT', 346], ['GRAVE', 96], ['EQUALS', 61], ['LBRACKET', 91], ['RBRACKET', 93], ['CAPSLOCK', 280], ['KP_DECIMAL', 330], ['KP_DIVIDE', 331], ['KP_MULTIPLY', 332], ['KP_SUBTRACT', 333], ['KP_ADD', 334], ['KP_ENTER', 335], ['KP_EQUAL', 336]] as const) byName.set(alias, code);
for (let at = 0; at < 10; at++) { byName.set('KP_' + at, 320 + at); byName.set('NUMPAD' + at, 320 + at); }
/** The name options.txt uses for a key, or null for one that is not bound. */
export const keyName = (code: number, mouse = false): string | null => code < 0 ? null : mouse ? 'key.mouse.' + (['left', 'right', 'middle'][code] || code + 1) : codes.has(code) ? 'key.keyboard.' + codes.get(code) : 'scancode or key ' + code;
const vanillaKeys: [action: string, key: string, context: KeyContext][] = ([['forward', 'w'], ['left', 'a'], ['back', 's'], ['right', 'd'], ['jump', 'space'], ['sneak', 'left.shift'], ['sprint', 'left.control'], ['attack', '!left'], ['chat', 't'], ['playerlist', 'tab'], ['command', 'slash'], ['togglePerspective', 'f5']] as const).map(([action, key]): [string, string, KeyContext] => ['key.' + action, key[0] === '!' ? 'key.mouse.' + key.slice(1) : 'key.keyboard.' + key, 'IN_GAME']);
for (const [action, key] of [['inventory', 'e'], ['swapOffhand', 'f'], ['drop', 'q'], ['socialInteractions', 'p'], ['screenshot', 'f2'], ['fullscreen', 'f11'], ['advancements', 'l'], ['saveToolbarActivator', 'c'], ['loadToolbarActivator', 'x'], ...Array.from({ length: 9 }, (_item, at) => [`hotbar.${at + 1}`, String(at + 1)])]) vanillaKeys.push(['key.' + action, 'key.keyboard.' + key, 'UNIVERSAL']); vanillaKeys.push(['key.use', 'key.mouse.right', 'UNIVERSAL'], ['key.pickItem', 'key.mouse.middle', 'UNIVERSAL']);

const holds = (modifier: string, key: string) => ({ SHIFT: /\.(?:left|right)\.shift$/, CONTROL: /\.(?:left|right)\.control$/, ALT: /\.(?:left|right)\.alt$/ } as Record<string, RegExp>)[modifier]?.test(key) || false;
/** Whether two bindings can both react: yes, only because one key is the other's modifier, no, or only if a context that is not known overlaps. */
export function collide(a: Pick<Binding, 'key' | 'modifier' | 'context'>, b: Pick<Binding, 'key' | 'modifier' | 'context'>): 'yes' | 'chord' | 'no' | 'unknown' {
  if (!a.key || !b.key) return 'no'; const known = a.context !== 'unknown' && b.context !== 'unknown', overlap = a.context === 'UNIVERSAL' || b.context === 'UNIVERSAL' || a.context === b.context;
  const same = a.key === b.key && (a.modifier === b.modifier || (a.modifier === 'NONE' || b.modifier === 'NONE') && [a.context, b.context].some(context => context === 'IN_GAME' || context === 'UNIVERSAL' || context === 'unknown')), chord = holds(a.modifier, b.key) || holds(b.modifier, a.key);
  return !same && !chord ? 'no' : known ? overlap ? same ? 'yes' : 'chord' : 'no' : 'unknown';
}
/** Only the key lines of options.txt. Every other line, such as the last server, is dropped before anything looks at it. */
export function readKeyLines(content: string): Map<string, { key: string; modifier: string; line: number }> {
  const out = new Map<string, { key: string; modifier: string; line: number }>(); content.split(/\r?\n/).forEach((text, index) => { const match = /^key_([^:]{1,200}):(key\.[a-z0-9_.]+|scancode\.\d+)(?::(SHIFT|CONTROL|ALT|NONE))?$/.exec(text); if (match) out.set(match[1], { key: match[2], modifier: match[3] || 'NONE', line: index + 1 }); }); return out;
}

type Given = { name: string; code: number; mouse: boolean; modifier: string; context: KeyContext };
/** The arguments of any `KeyMapping` constructor, told apart by what they are. */
function fromConstants(given: (string | number | { owner: string; name: string })[]): Given | null {
  const name = given.find(item => typeof item === 'string') as string | undefined, numbers = given.filter((item): item is number => typeof item === 'number'), fields = given.filter((item): item is { owner: string; name: string } => typeof item === 'object'); if (!name || !numbers.length) return null;
  const context = fields.find(item => /KeyConflictContext$/.test(item.owner))?.name, modifier = fields.find(item => /KeyModifier$/.test(item.owner))?.name, custom = fields.some(item => /ConflictContext/i.test(item.owner) && !/\/KeyConflictContext$/.test(item.owner));
  return { name, code: numbers.at(-1)!, mouse: fields.some(item => /InputConstants\$Type$/.test(item.owner) && item.name === 'MOUSE'), modifier: modifier || 'NONE', context: custom ? 'unknown' : context === 'GUI' || context === 'IN_GAME' ? context : 'UNIVERSAL' };
}
const watched = 'net/minecraft/client/KeyMapping', likely = /(?:key|bind|client|input|hotkey|control|shortcut)/i;
async function jarKeys({ index, signal }: Context, root: ConfinedRoot, jar: { rel: string; meta: { sha256: string } }): Promise<(Given & { member: string })[]> {
  return await index.fact(jar.meta.sha256, 'keybinds', 2, async () => await withZip(root, jar.rel, async archive => {
    const out: (Given & { member: string })[] = []; let work = 0;
    for (const entry of archive.entries) {
      if (!entry.name.endsWith('.class') || entry.uncompressedSize > 1024 * 1024 || !likely.test(entry.name)) continue; if (++work % 100 === 0) { signal.throwIfAborted(); await new Promise(resolve => setImmediate(resolve)); }
      let data: Buffer; try { data = await archive.read(entry.name, 1024 * 1024); } catch (error) { if (error instanceof ZipSecurityError) continue; throw error; } if (!data.includes(watched)) continue;
      try { for (const method of parseClass(data, watched).methods) if (!(method.access & ACC.abstract)) for (const call of method.calls) if (call.given) { const found = fromConstants(call.given); if (found) out.push({ ...found, member: entry.name }); } } catch (error) { if (!(error instanceof ClassFormatError)) throw error; }
    }
    return out;
  }, signal));
}
function sourceKeys(project: ProjectView, source: Source): { found: Binding[]; open: number } {
  const found: Binding[] = []; let open = 0;
  for (const file of source.files) for (const type of file.types) for (const call of callsIn(file, type.body)) {
    if (call.name !== 'KeyMapping' && call.name !== 'KeyBinding' || !(file.kotlin || call.receiver.endsWith('new')) || type.name.includes('.') && file.types.some(other => other !== type && other.body[0] > type.body[0] && other.body[0] < call.at && other.body[1] > call.at)) continue;
    const args = call.args.map(range => names(file, range)), action = textValue(source, file, call.args[0], type.name), raw = call.args.slice(1).map(range => file.tokens.slice(range[0], range[1] + 1).map(token => token.text).join('')), numeric = raw.map(text => /^-?\d+$/.test(text) ? Number(text) : null), named = args.slice(1).flat().map(name => /^(?:GLFW_)?KEY_(\w+)$/.exec(name)?.[1]).find(Boolean), button = args.slice(1).flat().map(name => /^(?:GLFW_)?MOUSE_BUTTON_(\w+)$/.exec(name)?.[1]).find(Boolean);
    const code = button ? { LEFT: 0, RIGHT: 1, MIDDLE: 2 }[button] ?? Number(button) - 1 : named ? named === 'UNKNOWN' ? -1 : byName.get(named) ?? null : args.slice(1).flat().includes('UNKNOWN') ? -1 : numeric.find(item => item !== null) ?? null; if (!action || code === null) { open++; continue; }
    const all = args.flat(), context = all.includes('IN_GAME') ? 'IN_GAME' : all.includes('GUI') ? 'GUI' : call.args.length >= 5 && !all.includes('UNIVERSAL') && !all.includes('KeyConflictContext') ? 'unknown' : 'UNIVERSAL';
    if (!found.some(item => item.action === action && item.span?.path === file.path)) found.push({ action, key: keyName(code, !!button || all.includes('MOUSE')), modifier: ['SHIFT', 'CONTROL', 'ALT'].find(name => all.includes(name)) || 'NONE', context, owner: project.label, span: { target: project.label, path: file.path, line: call.line } });
  }
  return { found, open };
}

export async function checkKeybinds(context: Context, { pack, project, view, sources }: { pack: InstalledView | null; project: ProjectView | null; view: string; sources: () => Promise<Source> }, report: Report, coverage: CoverageLog) {
  const all: Binding[] = vanillaKeys.map(([action, key, where]) => ({ action, key, modifier: 'NONE', context: where, owner: 'Minecraft', span: null })), own = new Set<string>(); let open = 0;
  const fromJar = async (root: ConfinedRoot, jar: { rel: string; meta: { sha256: string; fileName: string; displayName: string | null; primaryModId: string | null } }, target: string, mine: boolean) => { try { for (const item of await jarKeys(context, root, jar)) { if (all.some(other => other.action === item.name)) continue; all.push({ action: item.name, key: keyName(item.code, item.mouse), modifier: item.modifier, context: item.context, owner: jar.meta.displayName || jar.meta.primaryModId || jar.meta.fileName, span: { target, path: jar.meta.fileName, member: item.member } }); if (mine) own.add(item.name); } } catch (error) { coverage.failed(jar.rel, error); } };
  if (project && view !== 'installed') { if (view === 'packaged') { for (const jar of project.built.filter(item => !item.meta.isAuxiliary)) await fromJar(project.root, jar, project.label, true); } else { const found = sourceKeys(project, await sources()); open = found.open; for (const item of found.found) if (!all.some(other => other.action === item.action)) { all.push(item); own.add(item.action); } } }
  const mine = new Set(project && view !== 'installed' ? [...project.project.modules.flatMap(module => module.modIds), ...project.built.flatMap(jar => jar.meta.modIds)] : []); if (pack) for (const jar of pack.jars) if (!jar.meta.modIds.some(id => mine.has(id))) await fromJar(pack.root, jar, pack.label, false);
  // A collision matters when one side is the project's; for a pack as a whole every pair counts once.
  const groups = new Map<string, { sure: boolean; items: Binding[] }>(), chords = new Map<string, Set<Binding>>();
  for (let a = 0; a < all.length; a++) for (let b = a + 1; b < all.length; b++) {
    const one = all[a], two = all[b]; if (one.owner === two.owner && one.owner === 'Minecraft' || own.size && !own.has(one.action) && !own.has(two.action)) continue; const hit = collide(one, two);
    if (hit === 'no') { if (one.key && one.key === two.key && one.modifier === two.modifier && (own.has(one.action) || own.has(two.action))) report.add({ rule: 'key-shared-apart', severity: 'info', confidence: 'possible', subject: `apart ${one.action} ${two.action}`, title: `${one.action} and ${two.action} share ${one.key}, but are active at different times`, detail: `One works ${one.context === 'GUI' ? 'in screens' : 'while playing'}, the other ${two.context === 'GUI' ? 'in screens' : 'while playing'}, so this is not a conflict.`, evidence: [one.span, two.span] }); continue; }
    if (hit === 'chord') { const modifier = holds(one.modifier, two.key!) ? one.modifier : two.modifier; const list = chords.get(modifier) || new Set<Binding>(); chords.set(modifier, list); list.add(one).add(two); continue; }
    const key = `${one.modifier === two.modifier && one.modifier !== 'NONE' ? one.modifier + '+' : ''}${one.key === two.key ? one.key : `${one.key} and ${two.key}`}`, group = groups.get(key) || { sure: false, items: [] as Binding[] }; groups.set(key, group); group.sure ||= hit === 'yes'; for (const item of [one, two]) if (!group.items.includes(item)) group.items.push(item);
  }
  const text = (item: Binding) => `${item.action} (${item.owner}${item.modifier !== 'NONE' ? `, ${item.modifier}` : ''}${item.context !== 'UNIVERSAL' ? `, ${item.context === 'IN_GAME' ? 'while playing' : item.context === 'GUI' ? 'in screens' : 'context not known'}` : ''})`;
  for (const [key, { sure, items }] of [...groups].sort((a, b) => b[1].items.length - a[1].items.length)) report.add({ rule: 'key-conflict', severity: sure ? 'warning' : 'info', confidence: sure ? 'likely' : 'possible', subject: `key ${key} ${items.map(item => item.action).sort().join(' ')}`, title: `${plural(items.length, 'action')} use ${key} by default`, detail: items.slice(0, 12).map(text).join('; ') + (items.length > 12 ? `; and ${items.length - 12} more` : ''), evidence: items.map(item => item.span) });
  for (const [modifier, items] of chords) report.add({ rule: 'key-modifier-shared', severity: 'info', confidence: 'likely', subject: `chord ${modifier} ${[...items].map(item => item.action).sort().join(' ')}`, title: `${plural([...items].filter(item => item.modifier === modifier).length, 'shortcut')} with ${modifier} also ${items.size === 2 ? 'triggers' : 'trigger'} actions bound to ${modifier} alone`, detail: [...items].slice(0, 12).map(item => `${item.key} · ${text(item)}`).join('; '), evidence: [...items].map(item => item.span) });
  report.table('keys', 'Default keys', ['Action', 'Key', 'Modifier', 'Active', 'From'], all.filter(item => item.owner !== 'Minecraft').map(item => [item.action, item.key || 'not bound', item.modifier === 'NONE' ? '—' : item.modifier, item.context, item.owner]));
  if (pack && !pack.root.isFile) {
    const path = pack.game ? pack.game + '/options.txt' : 'options.txt', content = await pack.root.optional(path, 1024 * 1024, context.signal, problem => { if (problem instanceof ReadRefusal) coverage.skip(path, problem.code); });
    if (content !== null) { const set = readKeyLines(content), defaults = new Map(all.map(item => [item.action, item])), rows = [...set].filter(([action, item]) => { const known = defaults.get(action); return !known || (known.key || 'key.keyboard.unknown') !== item.key || known.modifier !== item.modifier; }).map(([action, item]) => [action, defaults.has(action) ? defaults.get(action)!.key || 'not bound' : 'not known', item.key === 'key.keyboard.unknown' ? 'not bound' : (item.modifier !== 'NONE' ? item.modifier + '+' : '') + item.key, `${path}:${item.line}`]); report.table('keys-set', 'Keys set in options.txt that differ from the known default', ['Action', 'Default', 'Set to', 'Line'], rows); }
  }
  if (open) report.limit(`${plural(open, 'key binding')} in the source ${open === 1 ? 'has' : 'have'} a name or key that is computed, so ${open === 1 ? 'it was' : 'they were'} left out.`); report.limit(pack && 'Default keys of mods were read from classes whose name or folder suggests client or key code. Bindings made elsewhere or through a library are not listed.');
  report.data.keybinds = { found: all.length - vanillaKeys.length, conflicts: groups.size };
}
