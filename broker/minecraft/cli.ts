/**
 * `pal-mc mc …`: read-only Minecraft checks from a terminal, answered by the running PAL.
 *
 * The operations, their arguments and their types come from PAL's own catalog, so nothing is described twice, and PAL
 * validates every value again. Only the subcommands below exist: there is no way to name another RPC, and none of
 * these writes to a project, a game folder, a setting or a link.
 *
 * Every answer is one JSON object with `status`: complete, partial, failed, timeout, cancelled or disabled.
 */
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { request } from '../client.ts';

type Property = { type?: string; enum?: string[]; items?: { type?: string }; description?: string };
type Operation = { name: string; title: string; description: string; group: string; input: { properties?: Record<string, Property>; required?: string[] } };
type Status = 'complete' | 'partial' | 'failed' | 'timeout' | 'cancelled' | 'disabled';
class Usage extends Error {}

const exits: Record<Status, number> = { complete: 0, partial: 0, failed: 1, disabled: 4, timeout: 5, cancelled: 130 };
const defaultSeconds = 200, mostSeconds = 3600;
const help = `Usage: pal-mc mc COMMAND [--name value …]

  list                         the checks PAL can run
  help CHECK                   what one check takes
  run CHECK [--name value …]   run one check, such as: run check-parity --packRoot "/games/My Pack"
  detect PATH                  what kind of Minecraft folder or file this is
  page REPORT FIELD [--offset N]   more of a list that a report cut short
  links [--project PATH]       packs and projects linked to a project
  running                      checks that are running now
  cancel REQUEST               stop one of them
  status                       whether Minecraft tools are on, and what the index holds

For run and detect:
  --project PATH     the project to work from; this folder unless given
  --args JSON        arguments as one JSON object; named ones are added to it
  --timeout SECONDS  stop the check after this long (${defaultSeconds})
  --request NAME     a name to cancel it by from another terminal
  --fresh            read every file again instead of using the index

Everything here only reads. The answer is JSON with a status: complete, partial, failed, timeout, cancelled or disabled.
Exit codes: 0 complete or partial, 1 failed, 2 wrong arguments, 4 Minecraft tools are off, 5 timeout, 130 cancelled.`;

/** Splits arguments into words and flags; `known` says which flags exist and whether each takes a value. */
function parse(argv: string[], known: (flag: string) => 'value' | 'switch' | 'many' | undefined) {
  const words: string[] = [], flags = new Map<string, string[]>();
  for (let index = 0; index < argv.length; index++) {
    const item = argv[index]; if (!item.startsWith('--')) { words.push(item); continue; }
    const at = item.indexOf('='), name = item.slice(2, at < 0 ? undefined : at), kind = known(name);
    if (!kind) throw new Usage(`Unknown option --${name}`);
    if (flags.has(name) && kind !== 'many') throw new Usage(`--${name} is given twice`);
    let value = at < 0 ? undefined : item.slice(at + 1);
    if (kind === 'switch') { if (value !== undefined && value !== 'true' && value !== 'false') throw new Usage(`--${name} takes no value`); value ??= 'true'; }
    else if (value === undefined) { if (index + 1 >= argv.length || argv[index + 1].startsWith('--')) throw new Usage(`--${name} needs a value`); value = argv[++index]; }
    flags.set(name, [...flags.get(name) || [], value]);
  }
  return { words, flags, one: (name: string) => flags.get(name)?.[0] };
}
const plain = (argv: string[], names: string[] = []) => parse(argv, flag => names.includes(flag) ? 'value' : undefined);
function count(words: string[], ...names: string[]) {
  if (words.length < names.length) throw new Usage(`${names[words.length]} is missing`);
  if (words.length > names.length) throw new Usage(`Unexpected argument: ${words[names.length]}`);
}
function whole(value: string | undefined, name: string, most: number): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d{1,9}$/.test(value) || Number(value) > most) throw new Usage(`${name} must be a whole number up to ${most}`); return Number(value);
}
/** `check-parity`, `check_parity` and `mc_check_parity` are the same check. */
const operationName = (value: string) => 'mc_' + value.replace(/^mc[_-]/, '').replaceAll('-', '_');

function convert(name: string, property: Property, values: string[]): unknown {
  const single = (value: string, type?: string): unknown => {
    if (type === 'integer' || type === 'number') { const number = Number(value); if (!value.trim() || !Number.isFinite(number) || type === 'integer' && !Number.isInteger(number)) throw new Usage(`--${name} must be a ${type === 'integer' ? 'whole ' : ''}number`); return number; }
    if (type === 'object') { try { const parsed = JSON.parse(value); if (parsed && typeof parsed === 'object') return parsed; } catch { /* Said below. */ } throw new Usage(`--${name} must be a JSON object`); }
    return value;
  };
  if (property.type === 'array') return values.map(value => single(value, property.items?.type));
  if (property.type === 'boolean') return values[0] === 'true';
  if (property.enum && !property.enum.includes(values[0])) throw new Usage(`--${name} must be one of: ${property.enum.join(', ')}`);
  // Folder names are meant from where the command was typed; PAL runs somewhere else.
  return /Root$/.test(name) ? resolve(values[0]) : single(values[0], property.type);
}

function describe(operation: Operation) {
  const required = new Set(operation.input.required), lines = Object.entries(operation.input.properties || {}).map(([name, property]) =>
    `  --${name}${property.type === 'boolean' ? '' : ' ' + (property.enum?.join('|') || (property.type === 'array' ? 'VALUE (may be repeated)' : property.type === 'integer' ? 'N' : 'VALUE'))}${required.has(name) ? ' (required)' : ''}${property.description ? `\n      ${property.description}` : ''}`);
  return `${operation.title} (${operation.name})\n${operation.description}\n\n${lines.join('\n')}`;
}

const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));
function finish(status: Status, value: Record<string, unknown>) { print({ status, ...value }); process.exitCode = exits[status]; }
const failure = (error: any): Status => error?.code === 'MINECRAFT_DISABLED' ? 'disabled' : error?.code === 'TIMEOUT' ? 'timeout' : 'failed';

/** Runs one check, and stops it in PAL as well when the wait or the person ends. */
async function check(name: string, args: Record<string, unknown>, options: { cwd: string; seconds: number; requestId: string; fresh: boolean }) {
  const about = { operation: name, requestId: options.requestId }, controller = new AbortController(); let stopped = false;
  const leave = () => { if (stopped) process.exit(130); stopped = true; controller.abort(new Error('Cancelled')); };
  process.on('SIGINT', leave); process.on('SIGTERM', leave);
  try {
    const result = await request('mc.run', { name, args, cwd: options.cwd, requestId: options.requestId, fresh: options.fresh }, options.seconds * 1000, undefined, controller.signal);
    const partial = result?.coverage?.complete === false || /^partial/.test(String(result?.confidence || ''));
    finish(partial ? 'partial' : 'complete', { ...about, reportId: result?.reportId, result });
  } catch (error: any) {
    const status = stopped ? 'cancelled' : failure(error);
    if (status === 'failed' && error?.code === 'INVALID_ARGUMENTS') throw new Usage(error.message);
    const ended = status === 'timeout' || status === 'cancelled' ? await request('mc.cancel', { requestId: options.requestId }, 5000).catch(() => null) : undefined;
    finish(status, { ...about, ...(status === 'timeout' ? { message: `The check did not finish within ${options.seconds} seconds.` } : status === 'cancelled' ? {} : { message: String(error?.message || error), ...(error?.code ? { code: error.code } : {}), ...(error?.choices ? { choices: error.choices } : {}) }),
      ...(ended === undefined ? {} : { stopped: ended === true ? 'PAL stopped the check.' : ended === false ? 'The check had already ended.' : 'PAL did not confirm that the check stopped.' }) });
  } finally { process.off('SIGINT', leave); process.off('SIGTERM', leave); }
}

async function main([command = 'help', ...rest]: string[]) {
  if (command === '--help' || command === '-h' || command === 'help' && !rest.length) { console.log(help); return; }
  if (command === 'help') { const { words } = plain(rest); count(words, 'CHECK'); console.log(describe(await find(words[0]))); return; }
  if (command === 'status') { count(plain(rest).words); const value = await request('mc.status'); finish(value.enabled ? 'complete' : 'disabled', { result: value }); return; }
  if (command === 'running') { count(plain(rest).words); finish('complete', { result: await request('mc.running') }); return; }
  if (command === 'list') { count(plain(rest).words); finish('complete', { result: (await request('mc.catalog') as Operation[]).map(({ name, title, group, input }) => ({ name, title, group, required: input.required || [], options: Object.keys(input.properties || {}) })) }); return; }
  if (command === 'links') { const { words, one } = plain(rest, ['project']); count(words); finish('complete', { result: await request('mc.link.list', { sourceCwd: resolve(one('project') || '.') }) }); return; }
  if (command === 'cancel') { const { words } = plain(rest); count(words, 'REQUEST'); finish('complete', { requestId: words[0], stopped: await request('mc.cancel', { requestId: words[0] }) }); return; }
  if (command === 'page') { const { words, one } = plain(rest, ['offset', 'project']); count(words, 'REPORT', 'FIELD'); finish('complete', { result: await request('mc.page', { reportId: words[0], field: words[1], offset: whole(one('offset'), '--offset', 1_000_000) || 0, cwd: resolve(one('project') || '.') }, 60_000) }); return; }
  if (command !== 'run' && command !== 'detect') throw new Usage(`Unknown command: ${command}`);

  const operation = await find(command === 'detect' ? 'inspect_target' : rest.shift() ?? (() => { throw new Usage('CHECK is missing'); })()), properties = operation.input.properties || {};
  const options: Record<string, 'value' | 'switch'> = { project: 'value', args: 'value', timeout: 'value', request: 'value', fresh: 'switch' };
  const { words, flags, one } = parse(rest, flag => Object.hasOwn(properties, flag) ? properties[flag].type === 'boolean' ? 'switch' : properties[flag].type === 'array' ? 'many' : 'value' : options[flag]);
  if (command === 'detect') { count(words, 'PATH'); flags.set('path', [resolve(words[0])]); } else count(words);
  let args: Record<string, unknown> = {};
  if (one('args') !== undefined) { try { args = JSON.parse(one('args')!); } catch { throw new Usage('--args is not JSON'); } if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Usage('--args must be one JSON object'); }
  for (const name of Object.keys(args)) if (!Object.hasOwn(properties, name)) throw new Usage(`${operation.name} has no argument named ${name}`);
  for (const [name, values] of flags) if (Object.hasOwn(properties, name)) args[name] = convert(name, properties[name], values);
  for (const name of operation.input.required || []) if (args[name] === undefined) throw new Usage(`--${name} is missing`);
  const seconds = whole(one('timeout'), '--timeout', mostSeconds) ?? defaultSeconds; if (!seconds) throw new Usage('--timeout must be at least 1');
  await check(operation.name, args, { cwd: resolve(one('project') || '.'), seconds, requestId: one('request') || 'cli-' + randomUUID(), fresh: one('fresh') === 'true' });
}
async function find(value: string): Promise<Operation> {
  const found = (await request('mc.catalog') as Operation[]).find(item => item.name === operationName(value));
  if (!found) throw new Usage(`Unknown check: ${value}. “pal-mc mc list” names them.`); return found;
}

try { await main(process.argv.slice(2)); }
catch (error: any) {
  if (error instanceof Usage) { console.error(`${error.message}\nRun “pal-mc mc help” for what is possible.`); process.exitCode = 2; }
  else if (['ENOENT', 'ECONNREFUSED'].includes(error?.code)) finish('failed', { message: 'PAL is not running. Start it, then try again.', code: 'NOT_RUNNING' });
  else finish(failure(error), { message: String(error?.message || error), ...(error?.code ? { code: error.code } : {}) });
}
