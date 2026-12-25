/**
 * MC-02: one mod in two editions, compared by what it does. Behaviors are matched by registry ID, event, saved field,
 * payload and responsibility first, by name second, and by the user's own mapping before both. Nothing here proposes a
 * replacement; it shows what one edition has and the other does not, with the source on both sides.
 */
import { readFileSync } from 'node:fs';
import type { Context } from './operations.ts';
import { collectFacts, payloadKey, payloadStem, type Facts, type Field, type Listener, type Payload, type Place } from './port-facts.ts';
import { readSources } from './java-source.ts';
import { accepts, dataDirAliases, formatsFor, singularData } from './locations.ts';
import { readPackMeta } from './descriptors.ts';
import { withoutComments, type ProjectModule } from './modules.ts';
import { withZip } from './packs.ts';
import { ConfinedRoot, CoverageLog, ReadRefusal, type ReadScope } from './reader.ts';
import { plural, Report } from './report.ts';
import type { AnalysisReport, Span } from './types.ts';
import { compareMaven } from './versions.ts';
import { editionModules, newestBuild, projectView, sourceFolders, type ProjectView } from './workspace.ts';

const renamed: Record<string, string[]> = JSON.parse(readFileSync(new URL('./event-names.json', import.meta.url), 'utf8')).renamed;
const squeeze = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '');
export type PortInput = { mod: ReadScope; other?: ReadScope; from?: string; to?: string; map?: string[]; mcVersion?: string };
type Resources = { files: Map<string, { file: string; generated: boolean }>; formats: { file: string; line: number; resource: boolean | null; data: boolean | null; text: string }[]; wrong: { file: string; read: string }[]; roots: string[]; runs: boolean };
type Edition = { role: string; label: string; view: ProjectView; module: ProjectModule; mc: string | null; facts: Facts; resources: Resources };

const identity = (module: ProjectModule) => `${module.loader}${module.mcVersion ? ' ' + module.mcVersion.value : ''}`;
function chooseModule(view: ProjectView, wanted: string | undefined, prefer: (module: ProjectModule) => number, except?: ProjectModule): ProjectModule {
  const { modules } = view.project; if (wanted) { const found = modules.find(module => [module.id, module.path, module.name].includes(wanted)); if (!found) throw Object.assign(new Error(`${view.label} has no module ${wanted}. It has ${modules.map(module => module.id).slice(0, 20).join(', ')}.`), { code: 'MODULE_MISSING' }); return found; }
  const able = modules.filter(module => module !== except && module.loader !== 'unknown' && module.loader !== 'mixed' && module.sourceSets.length).sort((a, b) => prefer(b) - prefer(a));
  if (!able.length) throw Object.assign(new Error(except ? `${view.label} has only one edition. Choose another project to compare it with, or name both modules.` : `${view.label} has no module with a known loader and source code.`), { code: 'EDITION_MISSING' }); return able[0];
}
async function edition(role: string, view: ProjectView, module: ProjectModule, mcFallback: string | undefined, coverage: CoverageLog, signal: AbortSignal): Promise<Edition> {
  const at = (owner: ProjectModule, name: string) => owner.path ? `${owner.path}/${name}` : name, mc = module.mcVersion?.value.includes('$') ? null : module.mcVersion?.value ?? mcFallback ?? null;
  // Shared code belongs to every edition built from it.
  const owners = editionModules(view.project, module), source = await readSources(view.root, sourceFolders(owners), coverage, signal);
  return { role, label: `${view.label}${module.id === ':' ? '' : ' ' + module.id}`, view, module, mc, facts: collectFacts(source), resources: await readResources(view.root, owners, mc, at, coverage, signal) };
}

/** Resource files under the name the newest format gives them, so one file is the same file in both editions. */
async function readResources(root: ConfinedRoot, owners: ProjectModule[], mc: string | null, at: (module: ProjectModule, name: string) => string, coverage: CoverageLog, signal: AbortSignal): Promise<Resources> {
  const out: Resources = { files: new Map(), formats: [], wrong: [], roots: [], runs: false }, singular = singularData(mc); let seen = 0;
  for (const owner of owners) {
    const script = await root.optional(at(owner, 'build.gradle'), 512 * 1024, signal) ?? await root.optional(at(owner, 'build.gradle.kts'), 512 * 1024, signal), code = script ? withoutComments(script) : '';
    if (/\b(?:data|clientData|serverData)\s*(?:\{|\()|\.data\(\)|["']runData["']/.test(code)) out.runs = true;
    const roots = [...new Set(['src/main/resources', 'src/generated/resources', ...[...code.matchAll(/srcDirs?\s*\(?\s*(?:\[\s*)?['"]([\w./-]+)['"]/g)].map(match => match[1]).filter(name => !/java|kotlin/.test(name) && !name.includes('..'))])];
    for (const name of roots) {
      const base = at(owner, name); if (!await root.isFolder(base, signal)) continue; out.roots.push(base); const generated = /generat/i.test(name), queue = ['assets', 'data'].map(part => `${base}/${part}`);
      const meta = await root.optional(base + '/pack.mcmeta', 256 * 1024, signal); if (meta) { const read = readPackMeta(meta), expected = formatsFor(mc); if (read.format || read.packFormat !== null) { const format = read.format || { min: read.packFormat!, max: read.packFormat!, declared: read.packFormat }; out.formats.push({ file: base + '/pack.mcmeta', line: Math.max(1, meta.slice(0, Math.max(0, meta.indexOf('pack_format'))).split('\n').length), resource: expected?.resource != null ? accepts(format, expected.resource) : null, data: expected ? accepts(format, expected.data) : null, text: format.min === format.max ? String(format.min) : `${format.min} to ${format.max}` }); } }
      while (queue.length) {
        const folder = queue.shift()!; let listed; try { listed = await root.list(folder, signal); } catch (error) { if (!(error instanceof ReadRefusal && error.code === 'missing')) coverage.failed(folder, error); continue; }
        for (const entry of listed.entries) {
          if (entry.kind === 'folder') { if (!entry.name.startsWith('.')) queue.push(entry.path); continue; } if (entry.kind !== 'file') continue; coverage.seen(); if (++seen > 60_000) { coverage.omit(1, 'resource-limit'); return out; }
          const rel = entry.path.slice(base.length + 1), parts = /^data\/([^/]+)\/(.+)$/.exec(rel); let canonical = rel;
          if (parts) for (const [many, one] of dataDirAliases) { const plural = parts[2].startsWith(many + '/'), single = parts[2].startsWith(one + '/'); if (!plural && !single) continue; canonical = `data/${parts[1]}/${one}${parts[2].slice((plural ? many : one).length)}`; if (singular !== null && singular !== single) out.wrong.push({ file: entry.path, read: `data/${parts[1]}/${singular ? one : many}` }); break; }
          if (!out.files.has(canonical) || !generated) out.files.set(canonical, { file: entry.path, generated });
        }
      }
    }
  }
  return out;
}

type State = 'same' | 'changed' | 'only here' | 'mapped';
export async function portReview({ index, signal, open }: Context, input: PortInput): Promise<AnalysisReport> {
  const report = new Report('mc_port_review'), coverage = new CoverageLog(), first = await projectView(index, await open(input.mod), {}, coverage, signal), second = input.other ? await projectView(index, await open(input.other), {}, coverage, signal) : first;
  const age = (module: ProjectModule) => module.mcVersion && !module.mcVersion.value.includes('$') ? module.mcVersion.value : '0', older = (module: ProjectModule) => (module.loader === 'forge' ? 2 : 0) + (module.id === ':' ? 1 : 0), newer = (module: ProjectModule) => (module.loader === 'neoforge' ? 2 : 0) + (module.id === ':' ? 1 : 0);
  const oldModule = chooseModule(first, input.from, older, !input.other && input.to ? chooseModule(first, input.to, newer) : undefined), newModule = chooseModule(second, input.to, newer, input.other ? undefined : oldModule);
  const old = await edition('old', first, oldModule, undefined, coverage, signal), now = await edition(second === first ? 'old' : 'new', second, newModule, input.mcVersion, coverage, signal), mapping = mappings(input.map || []);
  if (age(oldModule) !== '0' && age(newModule) !== '0' && compareMaven(age(oldModule), age(newModule)) > 0) report.limit(`${old.label} is for a newer Minecraft than ${now.label}. The first one is read as the edition that was ported.`);
  const rows: string[][] = [], span = (side: Edition, place: Place | undefined): Span | false => !!place && { target: side.role === 'old' ? 'project' : 'counterpart', path: place.path, line: place.line, excerpt: place.excerpt };
  const row = (area: string, name: string, left: string, right: string, state: State, certainty: string) => rows.push([area, name, left, right, state, certainty]);
  const tools: Tools = { report, old, now, mapping, span, row };
  registries(tools); events(tools); items(tools); runtime(tools); networking(tools); await packs(tools, index, signal);
  report.limit('Source is read as text: types from other libraries, reflection and values computed while the game runs are not resolved.');
  for (const side of [old, now]) { if (side.facts.computedIds) report.limit(`${side.label}: ${plural(side.facts.computedIds, 'registration')} with an ID the code computes ${side.facts.computedIds === 1 ? 'was' : 'were'} not compared.`); if (side.facts.computedKeys) report.limit(`${side.label}: ${plural(side.facts.computedKeys, 'saved field')} with a computed name ${side.facts.computedKeys === 1 ? 'was' : 'were'} not compared.`); if (!side.mc) report.limit(`${side.label} states no Minecraft version, so its folder names and pack format were not judged.`); }
  report.table('behaviors', 'Behaviors in both editions', ['Area', 'Behavior', old.label, now.label, 'State', 'Matched by'], rows);
  report.next('Mark a difference as intended to keep it out of later reviews. It comes back when the code it refers to changes.');
  report.data = { editions: [old, now].map(side => ({ label: side.label, module: side.module.id, loader: side.module.loader, mcVersion: side.mc })) };
  const errors = report.count('error'), warnings = report.count('warning'), changed = rows.filter(item => item[4] === 'only here' || item[4] === 'changed').length;
  return report.finish({ targets: [{ role: 'project', label: old.label }, { role: second === first ? 'project' : 'counterpart', label: now.label }], coverage: coverage.value, confidence: 'partial', verdict: errors ? 'problems' : warnings ? 'review' : changed ? 'differences' : 'aligned', summary: `${identity(oldModule)} and ${identity(newModule)}: ${plural(rows.length, 'behavior')} compared, ${changed} different, ${plural(errors, 'problem')} and ${plural(warnings, 'point')} to review.` });
}
/** The user's own pairs: `event:LivingHurtEvent=LivingIncomingDamageEvent`, `field:Mana=mana`, `item:old_name=new_name`. */
type Mapping = { area: string; from: string; to: string }[];
function mappings(list: string[]): Mapping { return list.map(text => { const match = /^(?:([a-z_]+):)?([^=]+)=(.+)$/.exec(text.trim()); if (!match) throw Object.assign(new Error(`"${text.slice(0, 80)}" is not a mapping. Write area:old=new, such as field:Mana=mana.`), { code: 'INVALID_ARGUMENTS' }); return { area: match[1] || '', from: match[2].trim(), to: match[3].trim() }; }); }
const mapped = (mapping: Mapping, area: string, name: string) => mapping.find(item => (!item.area || item.area === area) && item.from === name)?.to;
type Tools = { report: Report; old: Edition; now: Edition; mapping: Mapping; span(side: Edition, place: Place | undefined): Span | false; row(area: string, name: string, left: string, right: string, state: State, certainty: string): void };

function registries({ report, old, now, mapping, span, row }: Tools) {
  const left = old.facts.registered, right = now.facts.registered, used = new Set<string>();
  for (const [key, places] of left) {
    const colon = key.indexOf(':'), kind = key.slice(0, colon), id = key.slice(colon + 1), chosen = mapped(mapping, kind, id), target = chosen ? `${kind}:${chosen}` : key, match = right.get(target) || (chosen ? undefined : [...right].find(([other]) => other.slice(other.indexOf(':') + 1) === id && !left.has(other))?.[1]);
    if (match) { used.add([...right].find(([, value]) => value === match)![0]); row('Registry', key, places[0].path, match[0].path, chosen ? 'mapped' : 'same', chosen ? 'your mapping' : 'ID'); continue; }
    const near = [...right.keys()].find(other => !left.has(other) && squeeze(other) === squeeze(key));
    row('Registry', key, places[0].path, near || '—', near ? 'changed' : 'only here', near ? 'similar name' : 'ID');
    report.add({ rule: near ? 'registry-id-renamed' : 'registry-id-missing', severity: 'warning', confidence: near ? 'possible' : 'likely', subject: `${old.module.id}>${now.module.id}:${key}`, title: near ? `${key} may be registered as ${near} in ${now.label}` : `${now.label} does not register ${key}`, detail: 'Worlds and items saved by the older edition refer to this ID.', evidence: [span(old, places[0]), span(now, near ? right.get(near)![0] : undefined)], next: 'Register it, add an alias, or mark the difference as intended.' });
  }
  for (const [key, places] of right) if (!left.has(key) && !used.has(key)) row('Registry', key, '—', places[0].path, 'only here', 'ID');
  for (const side of [old, now]) {
    for (const [key, places] of side.facts.registered) if (places.length > 1 && !key.startsWith('custom:')) report.add({ rule: 'registry-duplicate', severity: 'error', confidence: 'likely', title: `${side.label} registers ${key} ${places.length} times`, detail: 'The game stops when one ID is registered twice.', evidence: places.map(place => span(side, place)) });
    for (const register of side.facts.registers) if (!register.attached && !side.facts.registers.some(other => other.attached && other.place.path === register.place.path && other.name === register.name)) { const looped = side.facts.registers.every(other => !other.attached); if (!looped) report.add({ rule: 'register-not-attached', severity: 'warning', confidence: 'possible', title: `${side.label} creates ${register.name} but no code was found that adds it to the mod event bus`, detail: 'Entries of a deferred register that is not on the bus never exist in the game.', evidence: [span(side, register.place)] }); }
  }
}

const lineage = (event: string): string[] => renamed[event] || (/^TickEvent\./.test(event) ? [event.slice(10)] : [event]);
function events({ report, old, now, mapping, span, row }: Tools) {
  const modern = now.module.loader === 'neoforge' && old.module.loader === 'forge', groups = (list: Listener[]) => { const out = new Map<string, Listener[]>(); for (const item of list) out.set(item.event, [...out.get(item.event) || [], item]); return out; }, left = groups(old.facts.listeners), right = groups(now.facts.listeners), used = new Set<Listener>();
  const own = (event: string) => /^(?:RegisterPayloadHandlersEvent|RegisterCapabilitiesEvent|AttachCapabilitiesEvent|RegisterMenuScreensEvent|RegisterClientExtensionsEvent)$/.test(event);
  for (const [event, listeners] of left) {
    const chosen = mapped(mapping, 'event', event), names = chosen ? [chosen] : modern ? lineage(event) : [event], partners = names.flatMap(name => right.get(name) || []);
    for (const listener of listeners) {
      const short = squeeze(listener.method.split('.').at(-1)!), partner = partners.find(item => !used.has(item) && item.method === listener.method) || partners.find(item => !used.has(item) && squeeze(item.method.split('.').at(-1)!) === short) || (partners.filter(item => !used.has(item)).length === 1 && listeners.length === 1 ? partners.find(item => !used.has(item)) : undefined), label = `${event} → ${listener.method}`;
      if (!partner) {
        row('Event', label, `${listener.place.path}:${listener.place.line}`, '—', 'only here', 'event name'); if (own(event)) continue;
        const none = modern && !chosen && renamed[event]?.length === 0, kept = event === 'PlayerEvent.Clone' && now.facts.responsibilities.has('Kept after death'), any = partners.length > 0 || kept;
        report.add({ rule: 'event-unpaired', severity: any ? 'info' : 'warning', confidence: any ? 'possible' : 'likely', subject: `${old.module.id}>${now.module.id}:${label}`, title: kept ? `${now.label} has no listener for ${event}; an attachment is kept after death there` : any ? `${now.label} listens to ${names.join(' or ')} elsewhere, but nothing matches ${listener.method}` : `${now.label} has no listener for ${event}`, detail: none ? 'This event has no direct successor in NeoForge 1.21.1, so what it did needs another place.' : names[0] !== event ? `NeoForge calls it ${names.join(' or ')}.` : undefined, evidence: [span(old, listener.place), ...partners.slice(0, 2).map(item => span(now, item.place))] }); continue;
      }
      used.add(partner); const differs: string[] = [];
      if (listener.priority !== partner.priority) differs.push(`priority ${listener.priority} and ${partner.priority}`); if (listener.cancelled !== partner.cancelled) differs.push(`${listener.cancelled ? 'receives' : 'skips'} cancelled events, and the other ${partner.cancelled ? 'receives' : 'skips'} them`);
      if (listener.bus && partner.bus && listener.bus !== partner.bus && !own(event)) differs.push(`${listener.bus} bus and ${partner.bus} bus`); if (listener.side !== partner.side) differs.push(`${listener.side} side and ${partner.side} side`);
      const ticking = /TickEvent|LivingTickEvent/.test(event), before = listener.pre, after = partner.pre; if (ticking && before !== after && (before || after)) differs.push(`${before === 'pre' ? 'start' : before === 'post' ? 'end' : 'both halves'} of the tick and ${after === 'pre' ? 'start' : after === 'post' ? 'end' : 'both halves'}`);
      row('Event', label, `${listener.place.path}:${listener.place.line}`, `${partner.event}${partner.pre ? '.' + (partner.pre === 'pre' ? 'Pre' : 'Post') : ''} at ${partner.place.path}:${partner.place.line}`, differs.length ? 'changed' : chosen ? 'mapped' : 'same', chosen ? 'your mapping' : partner.method === listener.method ? 'event and method' : 'event');
      if (differs.length) report.add({ rule: 'event-differs', severity: 'warning', confidence: 'likely', subject: `${old.module.id}>${now.module.id}:${label}`, title: `${listener.method} listens differently in the two editions`, detail: `${differs.join('; ')}.`, evidence: [span(old, listener.place), span(now, partner.place)] });
      else if (event === 'LivingHurtEvent' && partner.event === 'LivingDamageEvent') report.add({ rule: 'event-order-differs', severity: 'info', confidence: 'likely', title: `${listener.method} now runs after armor and enchantments are counted`, detail: 'LivingHurtEvent ran before them. LivingIncomingDamageEvent is the one that still does.', evidence: [span(old, listener.place), span(now, partner.place)] });
      if (ticking && !before && listener.event.startsWith('TickEvent.')) report.add({ rule: 'tick-runs-twice', severity: 'info', confidence: 'likely', title: `${listener.method} does not look at the phase, so it runs twice each tick on Forge`, evidence: [span(old, listener.place)] });
    }
  }
  for (const [event, listeners] of right) for (const listener of listeners) if (!used.has(listener)) row('Event', `${event} → ${listener.method}`, '—', `${listener.place.path}:${listener.place.line}`, 'only here', 'event name');
}

/** Item state field by field: what an item saved by the older edition still has after the update. */
function items({ report, old, now, mapping, span, row }: Tools) {
  const rows: string[][] = [], componentGame = now.mc !== null && compareMaven(now.mc, '1.20.5') >= 0 && (old.mc === null || compareMaven(old.mc, '1.20.5') < 0);
  const yes = (list: Place[]) => list.length ? `${list[0].path}:${list[0].line}` : '—';
  for (const field of old.facts.fields.values()) {
    const chosen = mapped(mapping, 'field', field.key), name = chosen || field.key, other = now.facts.fields.get(name) || (chosen ? undefined : [...now.facts.fields.values()].find(item => squeeze(item.key) === squeeze(field.key))), component = now.facts.components.get(squeeze(name)) || [...now.facts.components.values()].find(item => squeeze(item.id).endsWith(squeeze(name)) && squeeze(name).length > 3), codec = now.facts.codecFields.get(name) || now.facts.codecFields.get(field.key);
    const certainty = chosen ? 'your mapping' : other?.key === field.key || codec ? 'field name' : 'similar name';
    if (field.domain === 'item') {
      const stillRead = now.facts.customDataReads.has(field.key) || !componentGame && !!other?.reads.length, state = component ? 'component' : other?.writes.length ? 'custom data' : codec ? 'codec field' : 'nothing';
      const fresh = state === 'nothing' ? 'lost' : 'kept', existing = !field.writes.length ? 'not written before' : stillRead || !componentGame && state !== 'nothing' ? 'kept' : 'lost', missing = component ? component.defaults || !component.reads.length ? 'default' : 'may be null' : other?.reads.length ? 'default of the read' : '—';
      rows.push([field.key, yes(field.reads), yes(field.writes), component ? component.id : state, component ? component.persistent ? 'yes' : 'no' : state === 'nothing' ? '—' : 'yes', component ? component.synced ? 'yes' : 'no' : state === 'nothing' ? '—' : 'yes', stillRead ? 'yes' : componentGame ? 'no' : '—', fresh, existing, missing]);
      row('Item state', field.key, yes(field.writes.length ? field.writes : field.reads), component ? `component ${component.id}` : state === 'nothing' ? '—' : state, state === 'nothing' ? 'only here' : chosen ? 'mapped' : component || componentGame ? 'changed' : 'same', certainty);
      const evidence = [span(old, field.writes[0] || field.reads[0]), span(now, component?.place || other?.reads[0] || codec)];
      if (state === 'nothing' && field.writes.length) report.add({ rule: 'item-field-missing', severity: 'warning', confidence: 'likely', subject: `item:${field.key}`, title: `${now.label} neither writes nor stores the item field ${field.key}`, evidence });
      else if (state !== 'nothing' && componentGame && field.writes.length && !stillRead) report.add({ rule: 'item-migration-missing', severity: 'warning', confidence: 'likely', subject: `migrate:${field.key}`, title: `Items that already have ${field.key} lose it in ${now.label}`, detail: `The game moves old item tags into custom data. Nothing here reads ${field.key} from there${component ? ` to fill the component ${component.id}` : ''}.`, evidence, next: 'Read the old field once and write the new state, or mark the loss as intended.' });
      if (component && !component.persistent && field.writes.length) report.add({ rule: 'component-not-saved', severity: 'error', confidence: 'likely', subject: `persist:${component.id}`, title: `The component ${component.id} is not saved, and ${field.key} was`, detail: 'Its registration has no persistent codec, so the value is gone after a restart.', evidence: [span(now, component.place), span(old, field.writes[0])] });
      if (component && !component.synced) report.add({ rule: 'component-not-synced', severity: 'info', confidence: 'possible', subject: `sync:${component.id}`, title: `The component ${component.id} is not sent to clients`, detail: 'Item tags always were. Without a network codec the client falls back to the persistent one when there is one, or never sees the value.', evidence: [span(now, component.place)] });
    } else {
      const found = other || codec; row('Saved data', field.key, yes(field.writes.length ? field.writes : field.reads), other ? yes(other.writes.length ? other.writes : other.reads) : codec ? `${codec.path}:${codec.line}` : '—', !found ? 'only here' : chosen ? 'mapped' : other && other.key !== field.key ? 'changed' : 'same', certainty);
      if (!found && field.writes.length) report.add({ rule: 'saved-field-missing', severity: 'warning', confidence: field.domain === 'other' ? 'possible' : 'likely', subject: `saved:${field.key}`, title: `${now.label} does not read the saved field ${field.key}`, detail: 'Worlds saved by the older edition still contain it.', evidence: [span(old, field.writes[0])] });
      else if (other && other.key !== field.key && !chosen) report.add({ rule: 'saved-field-renamed', severity: 'warning', confidence: 'likely', subject: `saved:${field.key}`, title: `The saved field ${field.key} is called ${other.key} in ${now.label}`, detail: 'Names of saved fields count upper and lower case, so older worlds lose this value unless both are read.', evidence: [span(old, field.writes[0] || field.reads[0]), span(now, other.reads[0] || other.writes[0])] });
    }
  }
  for (const side of [old, now]) for (const field of side.facts.fields.values()) halves(side, field, report, span);
  report.table('items', 'Item state, field by field', ['Field', `Read in ${old.label}`, `Written in ${old.label}`, `Now kept in`, 'Saved', 'Sent to clients', 'Old data still read', 'New items', 'Existing items', 'Without a value'], rows);
}
function halves(side: Edition, field: Field, report: Report, span: Tools['span']) {
  if (field.writes.length && !field.reads.length && !side.facts.codecFields.has(field.key) && field.domain !== 'other') report.add({ rule: 'field-never-read', severity: 'info', confidence: 'possible', subject: `${side.role}${side.module.id}:unread:${field.key}`, title: `${side.label} writes ${field.key} but no code reads it`, evidence: [span(side, field.writes[0])] });
}

const duties = ['Held by the game object', 'Offered as a capability', 'Looked up through a capability', 'Saved with the game object', 'Kept after death', 'Marked as changed', 'Sent to clients', 'Sent to clients at login', 'Sent to clients after respawn', 'Sent to clients after changing dimension', 'Sent to players who come near', 'Withdrawn when it goes away'];
function runtime({ report, old, now, span, row }: Tools) {
  const left = old.facts.responsibilities, right = now.facts.responsibilities, rows: string[][] = [], at = (list?: Place[]) => list ? `${list[0].path}:${list[0].line}` : '—'; if (!left.size && !right.size) return;
  for (const name of duties) { const a = left.get(name), b = right.get(name); if (!a && !b) continue; rows.push([name, at(a), at(b)]); row('Runtime state', name, at(a), at(b), a && b ? 'same' : 'only here', 'responsibility');
    // An attachment that is sent by the game itself covers the moments a mod used to handle one by one.
    const covered = /^Sent to/.test(name) && right.has('Sent to clients') || name === 'Withdrawn when it goes away' && !right.has('Offered as a capability');
    if (a && !b && !covered && name !== 'Looked up through a capability') report.add({ rule: 'state-responsibility-missing', severity: 'warning', confidence: 'possible', subject: `duty:${name}`, title: `Runtime state is “${name.toLowerCase()}” in ${old.label}, and nothing in ${now.label} does that`, detail: 'A capability lookup and an attachment are different things and can exist together. Check which code should take over this part.', evidence: a.slice(0, 3).map(place => span(old, place)) }); }
  report.table('state', 'Who takes care of runtime state', ['Responsibility', old.label, now.label], rows);
}

function networking({ report, old, now, mapping, span, row }: Tools) {
  const left = old.facts.payloads, right = now.facts.payloads, rows: string[][] = [], show = (payload?: Payload) => payload ? `${payload.name} (${payload.direction === 'server' ? 'to server' : payload.direction === 'client' ? 'to client' : 'direction unknown'})` : '—';
  for (const side of [old, now]) for (const payload of side.facts.payloads.values()) {
    if (payload.encode && payload.decode && payload.encode !== payload.decode && !payload.loose && payload.encode.map(bare).join() !== payload.decode.map(bare).join()) report.add({ rule: 'payload-codec-order', severity: 'error', confidence: 'likely', title: `${side.label}: ${payload.name} is written as ${payload.encode.join(', ') || 'nothing'} and read as ${payload.decode.join(', ') || 'nothing'}`, detail: 'Both ends have to use the same order and types.', evidence: [span(side, payload.place)] });
    else if (payload.encode && payload.decode && !payload.loose) for (const [i, text] of payload.encode.entries()) { const a = limit(text), b = limit(payload.decode[i] || ''); if (a !== null && b !== null && a > b) report.add({ rule: 'payload-bound', severity: 'warning', confidence: 'likely', title: `${side.label}: ${payload.name} may write ${a} characters where only ${b} are read`, evidence: [span(side, payload.place)] }); }
    const { handler } = payload; if (!handler) continue;
    if (side.module.loader === 'forge' && handler.touchesGame && handler.changes && !handler.scheduled && !payload.mainThread) report.add({ rule: 'handler-off-thread', severity: 'warning', confidence: 'likely', title: `${side.label}: the handler of ${payload.name} changes the game outside the main thread`, detail: 'Handlers registered this way run on the network thread. Nothing here hands the work to the main thread.', evidence: [span(side, handler.place)] });
    if (payload.direction === 'server' && handler.changes && !handler.checks.length) report.add({ rule: 'handler-unchecked', severity: 'info', confidence: 'possible', title: `${side.label}: the server acts on ${payload.name} without a check that was recognized`, detail: 'A changed client can send any payload at any time. Distance, ownership, an open menu or permission usually decides.', evidence: [span(side, handler.place)] });
  }
  const paired = new Set<Payload>(), partner = (payload: Payload) => { const chosen = mapped(mapping, 'payload', payload.name); if (chosen) return right.get(payloadKey(chosen)); const exact = right.get(payload.key); if (exact) return exact; const near = [...right.values()].filter(other => !left.has(other.key) && payloadStem(other.name) === payloadStem(payload.name) && (!other.direction || !payload.direction || other.direction === payload.direction)); return near.length === 1 ? near[0] : undefined; };
  for (const payload of left.values()) {
    const chosen = mapped(mapping, 'payload', payload.name), other = partner(payload); if (other) paired.add(other); rows.push([payload.key, show(payload), show(other), payload.encode?.join(' ') || '—', other?.encode?.join(' ') || '—', payload.handler?.checks.join(', ') || '—', other?.handler?.checks.join(', ') || '—']);
    const differs: string[] = [];
    if (other) {
      if (payload.direction && other.direction && payload.direction !== other.direction) differs.push('it goes the other way'); if (payload.encode && other.encode && !payload.loose && !other.loose && payload.encode.map(bare).join() !== other.encode.map(bare).join()) differs.push(`it carries ${other.encode.join(', ') || 'nothing'} instead of ${payload.encode.join(', ') || 'nothing'}`);
      const lost = payload.handler && other.handler ? payload.handler.checks.filter(check => !other.handler!.checks.includes(check)) : []; if (lost.length && !other.handler!.checks.length) report.add({ rule: 'handler-check-missing', severity: 'error', confidence: 'likely', subject: `check:${payload.key}`, title: `The server checks ${lost.join(', ')} for ${payload.name} in ${old.label}, and nothing in ${now.label}`, evidence: [span(old, payload.handler!.place), span(now, other.handler!.place)] });
      const answers = payload.handler?.replies.filter(reply => !(other.handler?.replies || []).some(name => name === reply || payloadStem(right.get(name)?.name || name) === payloadStem(left.get(reply)?.name || reply))) || []; if (answers.length && other.handler) report.add({ rule: 'handler-reply-missing', severity: 'warning', confidence: 'possible', subject: `reply:${payload.key}`, title: `Handling ${payload.name} no longer sends ${answers.map(reply => left.get(reply)?.name || reply).join(', ')} back`, detail: 'The screen that asked may keep showing the old state.', evidence: [span(old, payload.handler!.place), span(now, other.handler.place)] });
      if (differs.length) report.add({ rule: 'payload-differs', severity: 'info', confidence: 'likely', subject: `payload:${payload.key}`, title: `${payload.name} is not the same in both editions: ${differs.join('; ')}`, evidence: [span(old, payload.place), span(now, other.place)] });
    } else report.add({ rule: 'payload-unpaired', severity: 'warning', confidence: 'likely', subject: `payload:${payload.key}`, title: `${now.label} has no counterpart of the payload ${payload.name}`, evidence: [span(old, payload.place)] });
    row('Network', payload.name, `${payload.place.path}:${payload.place.line}`, other ? `${other.place.path}:${other.place.line}` : '—', !other ? 'only here' : differs.length ? 'changed' : chosen ? 'mapped' : 'same', chosen ? 'your mapping' : 'payload name');
  }
  for (const payload of right.values()) if (!paired.has(payload)) row('Network', payload.name, '—', `${payload.place.path}:${payload.place.line}`, 'only here', 'payload name');
  const trace = (side: Edition) => new Map(side.facts.actions.map(action => { const payload = side.facts.payloads.get(action.payload); return [`${action.screen}|${payloadStem(payload?.name || action.payload)}`, { action, text: [`${action.screen}${action.action ? '.' + action.action : ''}`, payload?.name || action.payload, payload?.handler?.place.excerpt || 'no handler found', payload?.handler?.replies.map(reply => side.facts.payloads.get(reply)?.name || reply).join(', ') || 'no answer found'].join(' → '), handled: !!payload?.handler }] as const; }));
  const [a, b] = [trace(old), trace(now)], keys = new Set([...a.keys(), ...b.keys()]); if (keys.size) report.table('traces', 'From a screen to the server and back', [old.label, now.label], [...keys].map(key => [a.get(key)?.text ?? null, b.get(key)?.text ?? null]));
  for (const [key, item] of a) if (!b.has(key) && right.size) { row('Screen', item.text.split(' → ').slice(0, 2).join(' → '), `${item.action.place.path}:${item.action.place.line}`, '—', 'only here', 'screen and payload'); report.add({ rule: 'screen-action-unpaired', severity: 'info', confidence: 'possible', subject: `screen:${key}`, title: `${item.action.screen} sends ${left.get(item.action.payload)?.name || item.action.payload} in ${old.label}; no such step was found in ${now.label}`, evidence: [span(old, item.action.place)] }); }
  if (rows.length) report.table('payloads', 'Payloads', ['Payload', old.label, now.label, `Fields in ${old.label}`, `Fields in ${now.label}`, `Checks in ${old.label}`, `Checks in ${now.label}`], rows);
}
const bare = (field: string) => field.replace(/\(.*$/, ''), limit = (field: string) => { const match = /\((\d+)\)$/.exec(field); return match ? Number(match[1]) : null; };

async function packs({ report, old, now, span, row }: Tools, index: Context['index'], signal: AbortSignal) {
  const count = new Map<string, [number, number, number]>(), missing: { file: string; canonical: string }[] = [];
  for (const [canonical, item] of old.resources.files) { const kind = canonical.split('/').slice(0, 1).concat(canonical.split('/').slice(2, 3)).join('/'), entry = count.get(kind) || [0, 0, 0]; count.set(kind, entry); if (now.resources.files.has(canonical)) entry[0]++; else { entry[1]++; missing.push({ file: item.file, canonical }); } }
  for (const canonical of now.resources.files.keys()) if (!old.resources.files.has(canonical)) { const kind = canonical.split('/').slice(0, 1).concat(canonical.split('/').slice(2, 3)).join('/'), entry = count.get(kind) || [0, 0, 0]; entry[2]++; count.set(kind, entry); }
  report.table('resources', 'Assets and data', ['Folder', 'In both', `Only in ${old.label}`, `Only in ${now.label}`], [...count].sort().map(([kind, numbers]) => [kind, ...numbers]));
  const byFolder = new Map<string, typeof missing>(); for (const item of missing) { const folder = item.canonical.split('/').slice(0, 3).join('/'); byFolder.set(folder, [...byFolder.get(folder) || [], item]); }
  for (const [folder, list] of byFolder) report.add({ rule: 'resource-missing', severity: 'info', confidence: 'verified', subject: `resource:${folder}`, title: `${plural(list.length, 'file')} below ${folder} ${list.length === 1 ? 'is' : 'are'} not in ${now.label}`, detail: list.slice(0, 5).map(item => item.canonical).join(', '), evidence: list.slice(0, 4).map(item => ({ target: 'project', path: item.file })) });
  for (const side of [old, now]) {
    const target = side.role === 'old' ? 'project' : 'counterpart', { wrong } = side.resources, groups = new Map<string, typeof wrong>(); for (const item of wrong) groups.set(item.read, [...groups.get(item.read) || [], item]);
    for (const [read, list] of groups) report.add({ rule: 'resource-path-wrong', severity: 'error', confidence: 'verified', subject: `path:${side.module.id}:${read}`, title: `${side.label}: Minecraft ${side.mc} reads ${read}, and ${plural(list.length, 'file')} ${list.length === 1 ? 'is' : 'are'} in a folder of another version`, detail: 'The game ignores them without a message.', evidence: list.slice(0, 5).map(item => ({ target, path: item.file })) });
    for (const format of side.resources.formats) if (format.resource === false && format.data === false) report.add({ rule: 'pack-format-wrong', severity: 'warning', confidence: 'verified', title: `${side.label}: pack format ${format.text} fits neither resources nor data of Minecraft ${side.mc}`, evidence: [{ target, path: format.file, line: format.line }] });
    if (side.mc && !formatsFor(side.mc)) report.limit(`PAL has no pack formats for Minecraft ${side.mc}, so ${side.label}'s pack.mcmeta was not judged.`);
    // Generated files count only when a build picks them up.
    const generated = [...side.resources.files].filter(([, item]) => item.generated), build = newestBuild(side.view, side.module);
    if (generated.length && build) { const names = new Set(await withZip(side.view.root, build.rel, async archive => archive.entries.map(entry => entry.name), signal)), absent = generated.filter(([, item]) => { const rel = item.file.split('/resources/').at(-1)!; return !names.has(rel); }); if (absent.length) report.add({ rule: 'generated-not-packaged', severity: 'warning', confidence: 'verified', subject: `packaged:${side.module.id}`, title: `${plural(absent.length, 'generated file')} ${absent.length === 1 ? 'is' : 'are'} not in ${build.meta.fileName}`, detail: 'The JAR is older than the generated files, or the build does not include their folder.', evidence: [{ target, path: build.rel }, ...absent.slice(0, 4).map(([, item]) => ({ target, path: item.file }))] }); }
    if (side.facts.providers.size && !side.resources.runs) report.add({ rule: 'datagen-run-missing', severity: 'info', confidence: 'possible', subject: `datagen:${side.module.id}`, title: `${side.label} has data providers, but no data run was found in its build script`, evidence: [span(side, [...side.facts.providers.values()][0])] });
    if (side.facts.providers.size && !generated.length) report.limit(`${side.label} has data providers and no generated files here. Run data generation to compare its output.`);
  }
  for (const [name, place] of old.facts.providers) { const other = now.facts.providers.get(name) || [...now.facts.providers].find(([key]) => squeeze(key).replace(/^mod/, '') === squeeze(name).replace(/^mod/, ''))?.[1]; row('Data generation', name, `${place.path}:${place.line}`, other ? `${other.path}:${other.line}` : '—', other ? 'same' : 'only here', 'provider name'); if (!other && now.facts.providers.size) report.add({ rule: 'provider-unpaired', severity: 'warning', confidence: 'likely', subject: `provider:${name}`, title: `${now.label} does not add the data provider ${name}`, evidence: [span(old, place)] }); }
  if (old.facts.providers.size && !now.facts.providers.size) report.add({ rule: 'datagen-missing', severity: 'warning', confidence: 'likely', title: `${old.label} generates data, and ${now.label} adds no provider`, evidence: [...old.facts.providers.values()].slice(0, 4).map(place => span(old, place)) });
}
