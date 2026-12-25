/** MC-04 and MC-05: a review of what a pack or mod defines, and the trace of one item, tag, recipe or quest through it. */
import { detectIn } from '../detect.ts';
import type { Context } from '../operations.ts';
import { readSources, type Source } from '../java-source.ts';
import type { ProjectModule } from '../modules.ts';
import { gameRootOf } from '../parity.ts';
import { CoverageLog, type ReadScope } from '../reader.ts';
import { plural, Report } from '../report.ts';
import { contentAreas, type AnalysisReport, type ContentArea } from '../types.ts';
import { installedView, oneEdition, projectView, sourceFolders, type InstalledView, type ProjectView } from '../workspace.ts';
import { checkData, checkProgress, checkQuests, checkRewards, checkScripts, scopeFor, span } from './checks.ts';
import { checkConfigs } from './configs.ts';
import { full, type Ref } from './datapacks.ts';
import { buildGraph, type Draft, type Graph, type Known } from './graph.ts';
import { checkKeybinds } from './keybinds.ts';
import { checkLanguage } from './language.ts';
import { gains, questId, type Quest } from './quests.ts';
import { blocking, correction, questBlocked, reach, route, settled, type Chain, type Link } from './reach.ts';

export type ContentView = 'installed' | 'source' | 'generated' | 'packaged';
type Targets = { target: ReadScope; mod?: ReadScope; gameRoot?: string; view?: ContentView; module?: string; mcVersion?: string; draft?: Draft };
export type ContentInput = Targets & { areas?: ContentArea[]; namespace?: string; external?: string[]; tiers?: string[]; locale?: string; snapshot?: ReadScope };
export type TraceInput = Targets & { subject: string; external?: string[] };

type Loaded = { pack: InstalledView | null; project: ProjectView | null; view: ContentView; mcVersion: string | null; edition: ProjectModule | null; others: ProjectModule[]; sources: () => Promise<Source> };
/** The instance and the mod project of a request. Either can stand alone. */
async function load({ index, signal, open }: Context, input: Targets, coverage: CoverageLog): Promise<Loaded> {
  const target = await open(input.target), identity = await detectIn(target, signal); let pack: InstalledView | null = null, project: ProjectView | null = null;
  if (identity.kind === 'mod_repo') project = await projectView(index, target, { module: input.module, generated: true }, coverage, signal);
  else if (identity.kind === 'modpack_instance') pack = await installedView(index, target, { gameRoot: input.gameRoot }, coverage, signal);
  else if (['data_pack', 'resource_pack', 'general_folder'].includes(identity.kind) && !target.isFile) pack = { root: target, label: target.path.split('/').at(-1)!, identity, game: identity.kind === 'general_folder' ? await gameRootOf(target, identity, input.gameRoot, signal).catch(() => '') : '', jars: [], loader: 'unknown', mcVersion: identity.mcVersion };
  else throw Object.assign(new Error('Choose an installed instance, a mod project or an unpacked pack for this check.'), { code: 'NOT_A_CONTENT_TARGET' });
  if (input.mod && !project) project = await projectView(index, await open(input.mod), { module: input.module, generated: true }, coverage, signal);
  let edition: ProjectModule | null = null, others: ProjectModule[] = []; if (project) ({ view: project, module: edition, others } = oneEdition(project, { module: input.module, pack }));
  const view = input.view || (pack && !input.mod ? 'installed' : 'source'); if (view !== 'installed' && !project) throw Object.assign(new Error(`The ${view} view needs the mod project.`), { code: 'MOD_REQUIRED' });
  if (view === 'packaged' && !project!.built.length) throw Object.assign(new Error('This project has not built a JAR yet. Build it first, or review its source.'), { code: 'NOTHING_BUILT' });
  const versions = project?.project.modules.map(module => module.mcVersion?.value).filter((value): value is string => !!value && !value.includes('$')) || [];
  let read: Promise<Source> | null = null; const sources = () => read ||= readSources(project!.root, sourceFolders(project!.project.modules), coverage, signal);
  return { pack, project, view, edition, others, sources, mcVersion: pack?.mcVersion || (new Set(versions).size === 1 ? versions[0] : null) || input.mcVersion || null };
}
const graphOf = (context: Context, loaded: Loaded, input: Targets, coverage: CoverageLog) => buildGraph(context.index, { pack: loaded.pack, project: loaded.project && { root: loaded.project.root, label: loaded.project.label, model: loaded.project.project, built: loaded.project.built }, view: loaded.view, mcVersion: loaded.mcVersion, draft: input.draft }, coverage, context.signal);
const editionName = (module: ProjectModule) => `${module.id === ':' ? 'the root module' : module.id} (${[module.loader, module.mcVersion?.value].filter(Boolean).join(' ')})`;
const targetsOf = ({ pack, project, view }: Loaded) => [...(pack ? [{ role: 'pack', label: pack.label }] : []), ...(project ? [{ role: `project (${view})`, label: project.label }] : [])];
function generalLimits(report: Report, loaded: Loaded, graph: Graph | null, input: Targets) {
  if (!loaded.mcVersion) report.limit('The Minecraft version is unknown, so both folder spellings were read and vanilla names were not checked.'); else if (graph && !graph.vanilla) report.limit(`PAL has no list of vanilla items and tags for Minecraft ${loaded.mcVersion}, so references to them were not checked.`);
  if (loaded.others.length) report.limit(`This checkout holds several editions. Only ${editionName(loaded.edition!)} was checked, not ${loaded.others.map(editionName).join(' or ')}. Choose a module to check another one.`);
  if (!loaded.pack) report.limit('No instance was given, so names that belong to other mods could not be checked.'); if (input.draft?.length) report.limit(`${plural(input.draft.length, 'proposed file')} ${input.draft.length === 1 ? 'was' : 'were'} checked in memory. Nothing was written.`);
  report.limit(graph?.layers.some(layer => layer.kind === 'pack') && 'Whether a world enables a data pack, and in which order, is stored in the world. Worlds are never opened, so every pack folder counts as possible.');
}

export async function contentReview(context: Context, input: ContentInput): Promise<AnalysisReport> {
  const coverage = new CoverageLog(), report = new Report('contentReview'), loaded = await load(context, input, coverage), areas = new Set<ContentArea>(input.areas?.length ? input.areas : contentAreas), { pack, project } = loaded, scope = scopeFor(input.namespace);
  const wantsGraph = ['data', 'scripts', 'quests', 'rewards', 'progression', 'language'].some(area => areas.has(area as ContentArea)), graph = wantsGraph ? await graphOf(context, loaded, input, coverage) : null;
  if (graph) {
    if (areas.has('data')) checkData(graph, scope, report); if (areas.has('scripts')) checkScripts(graph, report); if (areas.has('quests')) checkQuests(graph, report);
    if (areas.has('rewards')) checkRewards(graph, report, input.tiers); if (areas.has('progression') && graph.quests) checkProgress(reach(graph, input.external?.map(ref => ref[0] === '#' ? '#' + full(ref.slice(1)) : full(ref))), report);
  }
  if (areas.has('configs')) await checkConfigs(context, { pack, snapshot: input.snapshot ? await context.open(input.snapshot) : null, draft: input.draft }, report, coverage);
  if (areas.has('keybinds')) await checkKeybinds(context, { pack, project, view: loaded.view, sources: loaded.sources }, report, coverage);
  if (graph && areas.has('language')) await checkLanguage(context, { pack, project, view: loaded.view, sources: loaded.sources, graph, locale: input.locale, scope, draft: input.draft }, report, coverage);
  generalLimits(report, loaded, graph, input);
  const errors = report.count('error'), warnings = report.count('warning'), judged = [graph?.quests && plural(graph.quests.quests.size, 'quest'), graph?.scripts.files && plural(graph.scripts.files, 'script'), graph && plural([...graph.recipes.values()].flat().filter(item => scope.judged(item.layer, item.recipe.id)).length, 'own recipe'), graph && `${graph.mods.size} mods as context`].filter(Boolean);
  if (graph) report.data.content = { recipes: graph.recipes.size, tags: graph.tags.size, items: graph.items.size, layers: graph.layers.length, quests: graph.quests?.quests.size || 0, scripts: graph.scripts.files, scriptEdits: graph.scripts.edits.length };
  if (errors && !input.draft?.length) report.next('Follow one finding with the content trace, then propose a small edit. The same review can check that edit before it is applied.');
  return report.finish({ targets: targetsOf(loaded), coverage: coverage.value, verdict: errors ? 'problems_found' : warnings ? 'review_suggested' : 'nothing_found', summary: `${errors ? plural(errors, 'error') : 'No errors'}, ${plural(warnings, 'warning')} and ${plural(report.count('info'), 'note')} in ${[...areas].join(', ')}${judged.length ? ` (${judged.join(', ')})` : ''}.` });
}

const steps = (report: Report, links: Link[], title: string, id: string) => report.table(id, title, ['Step', 'What', 'How', 'File'], links.map((link, position) => [position + 1, link.what, link.how, link.place ? `${link.place.path}${link.place.line ? ':' + link.place.line : ''}` : '—']));
const endings: Record<Chain['end'], string> = { cycle: 'its sources need each other, and nothing starts the cycle', removed: 'the recipes for it are switched off', undefined: 'something on the way does not exist', quest: 'it depends on a quest that cannot be completed', none: 'no file gives it' };
const needsText = (known: Known) => known.recipe.in.map(slot => slot.slice(0, 3).join(' or ') + (slot.length > 3 ? ' …' : '')).join(' + ') || 'nothing listed';

export async function traceContent(context: Context, input: TraceInput): Promise<AnalysisReport> {
  const coverage = new CoverageLog(), report = new Report('traceContent'), loaded = await load(context, input, coverage), graph = await graphOf(context, loaded, input, coverage), state = reach(graph, input.external), text = input.subject.trim(), at = (known: Known) => graph.place(known.layer, known.path, known.line);
  const finish = (verdict: string, summary: string) => { generalLimits(report, loaded, graph, input); return report.finish({ targets: targetsOf(loaded), coverage: coverage.value, verdict, summary }); }, quests = graph.quests?.quests, id = questId(text.replace(/^quest:/, ''));
  const quest = id && quests?.get(id) || /^quest:/.test(text) && [...quests?.values() || []].find(item => item.name.toLowerCase() === text.slice(6).trim().toLowerCase()) || null;
  if (quest) return traceQuest(quest);
  const task = id ? [...quests?.values() || []].find(item => item.tasks.some(one => one.id === id) || item.rewards.some(one => one.id === id)) : null; if (task) return traceQuest(task);
  if (id && /^[0-9a-f]{16}$/i.test(text)) { const known = graph.quests?.definitions.filter(item => item.id === id) || []; return finish(known.length ? 'definition' : 'not_found', known.length ? `${id} is a ${known[0].kind} named ${known[0].name} in ${known[0].path}:${known[0].line}.` : `No quest file defines ${id}.`); }
  if (text[0] === '#') return traceTag('#' + full(text.slice(1)));
  const name = full(text); if (/^(?:recipe:)/.test(text)) return traceRecipe(full(text.slice(7)));
  // One name can be both an item and a recipe. The item says more, and lists the recipe.
  if (graph.has(name) === true || state.producers.has(name) || !graph.recipes.has(name)) return traceItem(name); return traceRecipe(name);

  function traceRecipe(recipe: string): AnalysisReport {
    const copies = graph.recipes.get(recipe) || [], old = graph.replaced.get(recipe) || []; if (!copies.length) return finish('not_found', `No file or script defines the recipe ${recipe}.`);
    report.table('copies', 'Copies of this recipe', ['State', 'From', 'Makes', 'Needs', 'File'], [...old.map(item => ({ item, state: 'replaced' })), ...copies.map(item => ({ item, state: item.state === 'on' ? 'active' : item.state === 'off' ? 'off' : 'depends' }))].map(({ item, state }) => [state, item.layer.name, item.recipe.out.map(([out, count]) => `${count}x ${out}`).join(', '), needsText(item), `${at(item).path}${item.line ? ':' + item.line : ''}`]));
    explain(copies); for (const known of copies) if (known.state !== 'off') for (const slot of known.recipe.in) if (!slot.some(state.reachable)) blocker(slot[0], blocking(state, slot[0])); const live = copies.filter(item => item.state !== 'off');
    return finish(live.length ? live.every(item => item.state === 'on') ? 'active' : 'depends' : 'switched_off', live.length ? `${recipe} is ${live.every(item => item.state === 'on') ? 'active' : 'active under a condition'} and makes ${live[0].recipe.out.map(([out, count]) => `${count}x ${out}`).join(', ') || 'nothing listed'}.` : `${recipe} is switched off: ${copies[0].why || 'no active copy'}.`);
  }
  /** Every condition or script line that decides about a recipe, in order. */
  function explain(list: Known[]) {
    for (const known of list) if (known.why) report.add({ rule: known.state === 'off' ? 'recipe-off' : 'recipe-depends', severity: 'info', confidence: known.state === 'off' ? 'verified' : 'possible', subject: `${known.recipe.id} ${known.path}`, title: `${known.recipe.id}: ${known.why}`, evidence: [span(known.by), span(at(known))] });
    for (const known of list) if (known.changed) report.add({ rule: 'recipe-rewritten', severity: 'info', confidence: 'likely', subject: `rewritten ${known.recipe.id}`, title: `Scripts rewrite the ingredients or result of ${known.recipe.id}`, evidence: [...known.changed.map(item => span(item)), span(at(known))] });
  }
  function correct(chain: Chain) { const { place, ...item } = correction(state, chain), list = (report.data.corrections ??= []) as { change: string }[]; if (list.length < 20 && !list.some(one => one.change === item.change)) list.push({ ...item, ...(place ? { target: place.target, path: place.path, ...(place.line ? { line: place.line } : {}) } : {}) } as { change: string }); }
  function blocker(ref: Ref, chain: Chain) { correct(chain); const sure = settled(state, chain); report.add({ rule: chain.end === 'cycle' ? 'progress-cycle' : chain.end === 'none' ? 'progress-no-source' : 'progress-blocked', severity: sure ? 'error' : 'warning', confidence: sure ? 'likely' : 'possible', subject: `blocked ${ref}`, title: `${ref} ${sure ? 'cannot be obtained' : 'has no known source'}: ${endings[chain.end]}`, detail: [chain.links.map(link => `${link.what}: ${link.how}`).join(' → '), chain.loop && `Cycle: ${chain.loop.join(' → ')} → ${chain.loop[0]}.`, !sure && 'A mod may still hand it out in code, such as a drop or trade.'].filter(Boolean).join(' ').slice(0, 1500), evidence: chain.links.map(link => span(link.place)) }); }
  function traceTag(tag: string): AnalysisReport {
    const states = [...graph.tags.values()].filter(item => '#' + item.id === tag); if (!states.length) return finish(graph.has(tag) === null ? 'outside' : 'not_found', graph.has(tag) === false ? `No file defines ${tag}.` : `${tag} is not defined in these files. It belongs to the game, the loader or a library.`);
    for (const item of states) {
      report.table('files-' + item.registry, `Files of the ${item.registry} tag`, ['From', 'How', 'Entries', 'File'], [...item.files].sort((a, b) => a.layer.tier - b.layer.tier).map(({ layer, path, tag: file }) => [layer.name, file.replace ? 'replaces' : 'adds', file.values.join(', '), graph.place(layer, path).path]));
      report.table('edits-' + item.registry, 'Script edits', ['Change', 'Entries', 'When', 'Where'], item.edits.map(edit => [edit.how, edit.values.map(value => typeof value === 'string' ? value : 'text' in value ? value.text : '…').join(', '), edit.when.join(' and ') || 'always', `${edit.file}:${edit.line}`]));
      report.table('members-' + item.registry, `Entries after merging${item.open ? ', without those decided at run time' : ''}`, ['Entry', 'Exists', ...(item.registry === 'item' ? ['Obtainable'] : [])], [...graph.members(item.id, item.registry)].sort().map(ref => [ref, graph.has(ref, item.registry) === false ? 'no' : 'yes', ...(item.registry === 'item' ? [state.reachable(ref) ? 'yes' : 'no known way'] : [])]));
    }
    const users = [...graph.recipes.values()].flat().filter(known => known.state !== 'off' && known.recipe.in.some(slot => slot.includes(tag))); report.table('uses', 'Recipes that use it', ['Recipe', 'Makes', 'File'], users.slice(0, 200).map(known => [known.recipe.id, known.recipe.out.map(([out]) => out).join(', '), at(known).path]));
    const size = graph.members(states[0].id, states[0].registry).size; return finish('traced', `${tag} has ${plural(size, 'entry', 'entries')} from ${plural(states.reduce((sum, item) => sum + item.files.length, 0), 'file')} and ${plural(states.reduce((sum, item) => sum + item.edits.length, 0), 'script edit')}. ${plural(users.length, 'recipe')} ${users.length === 1 ? 'uses' : 'use'} it.`);
  }
  function traceItem(item: string): AnalysisReport {
    const known = graph.has(item), making = [...graph.recipes.values()].flat().filter(one => one.recipe.out.some(([out]) => out === item || out[0] === '#' && graph.members(out.slice(1)).has(item))), live = making.filter(one => one.state !== 'off'), registered = graph.registered.find(edit => edit.id === item);
    if (known === false && !making.length && !state.producers.has(item)) return finish('not_found', `Nothing in these files registers ${item}.`);
    if (registered) report.add({ rule: 'item-registered', severity: 'info', confidence: 'verified', subject: 'registered ' + item, title: `A script registers ${item}`, evidence: [span({ target: graph.labels.pack, path: registered.file, line: registered.line })] });
    report.table('recipes', 'Recipes that make it', ['State', 'Recipe', 'Type', 'Needs', 'File'], making.sort((a, b) => Number(a.state === 'off') - Number(b.state === 'off')).slice(0, 200).map(one => [one.state === 'on' ? 'active' : one.state === 'off' ? 'off' : 'depends', one.recipe.id, one.recipe.type, needsText(one), `${at(one).path}${one.line ? ':' + one.line : ''}`]));
    explain([...live.filter(one => one.why || one.changed).slice(0, 20), ...making.filter(one => one.state === 'off').slice(0, 20)]);
    const other = (state.producers.get(item) || []).filter(by => by.kind !== 'recipe'); report.table('sources', 'Other sources', ['Kind', 'Source', 'Needs', 'Only if', 'File'], other.slice(0, 200).map(by => [by.kind, by.label, by.needs.map(slot => slot.slice(0, 3).join(' or ')).join(' + ') || '—', by.open || '—', by.place ? `${by.place.path}${by.place.line ? ':' + by.place.line : ''}` : '—']));
    report.table('tags', 'Tags that contain it', ['Tag', 'Registry'], [...graph.tags.values()].filter(tag => graph.members(tag.id, tag.registry).has(item)).map(tag => ['#' + tag.id, tag.registry]));
    const asked = [...quests?.values() || []].flatMap(one => one.tasks.filter(task => task.items.some(ref => ref === item || ref[0] === '#' && graph.members(ref.slice(1)).has(item))).map(task => ({ quest: one, task }))); report.table('quests', 'Quests that ask for it', ['Quest', 'Count', 'Can be completed', 'File'], asked.map(({ quest: one, task }) => [one.name, task.count, state.progress?.done.has(one.id) ? 'yes' : 'no', `${task.path}:${task.line}`]));
    const can = state.reachable(item), found = state.got.get(item); if (can && item.startsWith('minecraft:') && graph.has(item) !== false) { /* Survival play gives vanilla items; a pack recipe would be a misleading first step. */ } else if (can) steps(report, route(state, item), 'One way to get it', 'route'); else { const chain = blocking(state, item); steps(report, chain.links, 'Where it stops', 'blocked'); blocker(item, chain); }
    const open = live.length ? live.filter(one => one.state === 'maybe') : [];
    return finish(!can ? settled(state, blocking(state, item)) ? 'blocked' : 'no_known_way' : found?.by?.open || open.length && open.length === live.length ? 'depends' : 'obtainable', !can ? `${item} has no complete way to it: ${endings[blocking(state, item).end]}.` : item.startsWith('minecraft:') ? `${item} is a vanilla item and counts as obtainable. ${plural(live.length, 'recipe')} of this pack ${live.length === 1 ? 'makes' : 'make'} it.` : `${item} can be obtained. ${plural(live.length, 'recipe')} ${live.length === 1 ? 'makes' : 'make'} it, ${plural(making.length - live.length, 'recipe')} ${making.length - live.length === 1 ? 'is' : 'are'} switched off, and ${plural(other.length, 'other source')} ${other.length === 1 ? 'gives' : 'give'} it.${open.length && open.length === live.length ? ` First open condition: ${open[0].why}.` : ''}`);
  }
  function traceQuest(one: Quest): AnalysisReport {
    const book = graph.quests!, name = (dep: string) => book.quests.get(dep)?.name || book.definitions.find(item => item.id === dep)?.name || 'not defined', place = { target: graph.labels.pack, path: one.path, line: one.line }, done = state.progress!.done.has(one.id);
    report.add({ rule: 'quest-defined', severity: 'info', confidence: 'verified', subject: one.id, title: `“${one.name}” is quest ${one.id} in the chapter ${book.chapters.get(one.chapter)?.name}`, detail: `It opens after ${one.deps.length ? one.min > 0 ? `${one.min} of ${one.deps.length} prerequisites` : one.need === 'one' ? 'any one of its prerequisites' : 'all of its prerequisites' : 'nothing'}${one.started ? ', counting them once they are started' : ''}.${one.repeat ? ' It can be repeated.' : ''}${one.optional ? ' It is optional.' : ''}`, evidence: [span(place)] });
    report.table('dependencies', 'Prerequisites', ['Quest', 'ID', 'Can be completed'], one.deps.map(dep => [name(dep), dep, state.progress!.done.has(dep) ? 'yes' : book.quests.has(dep) ? 'no' : book.definitions.some(item => item.id === dep) ? '—' : 'not defined, so it is ignored']));
    report.table('tasks', 'Tasks', ['Type', 'Asks for', 'Count', 'Obtainable', 'File'], one.tasks.map(task => [task.type, task.items.join(' or ') || task.names?.value || '—', task.count, !task.items.length ? 'not judged' : task.items.some(state.reachable) ? 'yes' : 'no', `${task.path}:${task.line}`]));
    report.table('rewards', 'Rewards', ['Item', 'Guaranteed', 'At most', 'Average', 'How'], gains(book, one).map(gain => [gain.item, gain.sure, gain.most, gain.mean === null ? 'unknown' : gain.mean.toFixed(2), gain.how]));
    report.table('next', 'Quests that need it', ['Quest', 'ID'], [...book.quests.values()].filter(item => item.deps.includes(one.id)).map(item => [item.name, item.id]));
    for (const task of one.tasks) if (task.items.length && !task.optional && !task.items.some(state.reachable)) { const chain = blocking(state, task.items[0]); steps(report, chain.links, `Where ${task.items[0]} stops`, 'blocked-' + task.id); blocker(task.items[0], chain); }
    if (!done) { const chain = questBlocked(state, one); correct(chain); steps(report, chain.links, 'Where the quest stops', 'quest'); }
    const makers = one.tasks.flatMap(task => task.items).filter(ref => ref[0] !== '#' && ref[0] !== '?').flatMap(ref => [...graph.recipes.values()].flat().filter(known => known.recipe.out.some(([out]) => out === ref))); explain(makers.slice(0, 30)); report.table('recipes', 'Recipes for what it asks', ['State', 'Recipe', 'Needs', 'File'], makers.slice(0, 100).map(known => [known.state === 'on' ? 'active' : known.state === 'off' ? 'off' : 'depends', known.recipe.id, needsText(known), `${at(known).path}${known.line ? ':' + known.line : ''}`]));
    const chain = done ? null : questBlocked(state, one), sure = !!chain && settled(state, chain), why = chain?.links.at(-1)?.how || 'its prerequisites cannot be met';
    return finish(!chain ? 'completable' : sure ? 'blocked' : 'no_known_way', !chain ? `“${one.name}” can be completed as far as these files show.` : sure ? `“${one.name}” cannot be completed: ${why}.` : `No file shows how “${one.name}” can be completed: ${why.replace('which cannot be obtained', 'which no file gives')}.`);
  }
}
