/**
 * Programs PAL runs as the desktop account: what they inherit, what is removed from their output, and when they
 * have really ended.
 *
 * A model's command starts from a list of ordinary variables, so an account key that happens to be in the desktop's
 * environment is not handed to it. Values of known credentials are removed from output before it is shown, stored or
 * sent. A command's outcome is only certain once its whole process group is gone and its output has ended.
 */
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { processGroupAlive, terminateProcessGroup } from '../process-group.ts';

const ordinary = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'PWD', 'LANG', 'LANGUAGE', 'TZ', 'TERM', 'COLORTERM', 'TMPDIR', 'TMP', 'TEMP', 'EDITOR', 'VISUAL', 'PAGER', 'BROWSER', 'HOSTNAME', 'NO_COLOR', 'CI',
  'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS', 'HYPRLAND_INSTANCE_SIGNATURE', 'SWAYSOCK', 'DESKTOP_SESSION', 'SSH_AUTH_SOCK',
  'JAVA_HOME', 'JDK_HOME', 'JRE_HOME', 'GRADLE_HOME', 'GRADLE_USER_HOME', 'M2_HOME', 'MAVEN_HOME', 'ANDROID_HOME', 'ANDROID_SDK_ROOT', 'ANDROID_NDK_HOME', 'KOTLIN_HOME',
  'NVM_DIR', 'VOLTA_HOME', 'PNPM_HOME', 'BUN_INSTALL', 'CARGO_HOME', 'RUSTUP_HOME', 'GOPATH', 'GOROOT', 'PYENV_ROOT', 'VIRTUAL_ENV', 'CONDA_PREFIX', 'DOTNET_ROOT', 'CC', 'CXX', 'PKG_CONFIG_PATH', 'CMAKE_PREFIX_PATH']);
const ordinaryFamilies = /^(?:LC_[A-Z]+|XDG_[A-Z_]+|QT_[A-Z_]+|GDK_[A-Z_]+|SDK[A-Z_]*_DIR)$/;
const credentialName = /(?:^|_)(?:\w*KEY|\w*TOKEN|SECRETS?|PASSWORD|PASSWD|PASSPHRASE|PASS|PWD|CREDENTIALS?|AUTH|COOKIE|PAT|DSN)(?:_|$)/i;
const notCredentials = new Set(['PWD', 'OLDPWD', 'SSH_AUTH_SOCK', 'XAUTHORITY']);
/** PAL's own session capabilities never reach a program, whatever was asked for. */
const internal = /^(?:PAL|CERE)_.*(?:TOKEN|SECRET|KEY|SESSION)/;
export const variableName = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
export const looksLikeCredential = (name: string) => !notCredentials.has(name) && credentialName.test(name);

/** What a command starts with: ordinary variables, and those the user agreed to by name. */
export function commandEnvironment(extra: string[] = [], source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) if (value !== undefined && !internal.test(name) && (extra.includes(name) || (ordinary.has(name) || ordinaryFamilies.test(name)) && !looksLikeCredential(name))) env[name] = value;
  return { PATH: '/usr/bin:/bin', ...env, PAL_HOST_COMMAND: '1' };
}
/** What an interactive terminal starts with: everything, or everything that does not look like an account key. */
export function terminalEnvironment(accountVariables: boolean, source: NodeJS.ProcessEnv = process.env): { env: Record<string, string>; withheld: string[] } {
  const env: Record<string, string> = {}, withheld: string[] = [];
  for (const [name, value] of Object.entries(source)) { if (value === undefined || internal.test(name)) continue; if (!accountVariables && looksLikeCredential(name)) withheld.push(name); else env[name] = value; }
  return { env, withheld: withheld.sort() };
}

/** Values that must not appear in output: credential variables of this process and keys saved in PAL. */
export function credentialValues(saved: string[] = [], source: NodeJS.ProcessEnv = process.env): string[] {
  const values = new Set<string>();
  for (const [name, value] of Object.entries(source)) if (value && (looksLikeCredential(name) || internal.test(name))) values.add(value.trim());
  for (const value of saved) values.add(value.trim());
  // A short value would remove ordinary words from the output without protecting anything.
  return [...values].filter(value => value.length >= 8 && !/^(?:\/|true|false)/.test(value)).sort((a, b) => b.length - a.length);
}
/** Removes values from a stream, also when one is split over two chunks. */
export class Scrubber {
  private pending = ''; private readonly values: string[]; private readonly decoder = new StringDecoder('utf8');
  constructor(values: string[]) { this.values = values; }
  private clean(text: string) { for (const value of this.values) text = text.replaceAll(value, '[credential removed]'); return text; }
  push(chunk: Buffer): string {
    this.pending = this.clean(this.pending + this.decoder.write(chunk));
    // Hold back the longest end of the text that could be the start of a value.
    let hold = 0;
    for (const value of this.values) for (let size = Math.min(value.length - 1, this.pending.length); size > hold; size--) if (this.pending.endsWith(value.slice(0, size))) { hold = size; break; }
    const ready = this.pending.slice(0, this.pending.length - hold); this.pending = this.pending.slice(this.pending.length - hold);
    return ready;
  }
  end(): string { const rest = this.clean(this.pending + this.decoder.end()); this.pending = ''; return rest; }
}

export type HostResult = {
  exitCode: number | null; signal: string | null; stdout: string; stderr: string; truncated: boolean; timedOut: boolean; cancelled: boolean;
  /** `ended`: nothing of it is left. `running`: it ended itself, but programs it started are still there. `unconfirmed`: it was stopped and that could not be verified. */
  settled: 'ended' | 'running' | 'unconfirmed'; outputOpen: boolean;
};
export type HostRun = { argv: string[]; cwd: string; env: Record<string, string>; timeoutMs: number; signal: AbortSignal; secrets: string[]; limit?: number; drainMs?: number; graceMs?: number; onOutput?: (stdout: string) => void };

/** Runs one program in its own process group and resolves when its outcome is known, or known to be unknown. */
export function runHostProgram(run: HostRun): Promise<HostResult> {
  const { argv, signal, limit = 256 * 1024, drainMs = 2000 } = run;
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn(argv[0], argv.slice(1), { cwd: run.cwd, env: run.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const texts = { stdout: '', stderr: '' }, scrubbers = { stdout: new Scrubber(run.secrets), stderr: new Scrubber(run.secrets) };
    let truncated = false, timedOut = false, cancelled = false, stopping: Promise<boolean> | undefined, closed = false, settled = false;
    const add = (name: 'stdout' | 'stderr', text: string) => { const room = limit - texts[name].length; if (text.length > room) truncated = true; texts[name] += text.slice(0, Math.max(0, room)); };
    const stop = (why: 'timeout' | 'cancel') => {
      if (stopping || settled) return;
      if (why === 'timeout') timedOut = true; else cancelled = true;
      stopping = terminateProcessGroup(child.pid, run.graceMs).then(() => true, () => false);
      // The group can stay alive, or its leader can already be gone: the exit handler alone would then never answer.
      void stopping.then(() => finish(child.exitCode, child.signalCode));
    };
    const timer = setTimeout(() => stop('timeout'), run.timeoutMs), abort = () => stop('cancel');
    timer.unref(); signal.addEventListener('abort', abort, { once: true });
    const waitFor = (done: () => boolean | Promise<boolean>, ms: number) => new Promise<boolean>(answer => {
      const until = Date.now() + ms, step = async () => { if (await done()) answer(true); else if (Date.now() >= until) answer(false); else setTimeout(step, 25); }; void step();
    });
    let finishing = false;
    const finish = async (code: number | null, killed: NodeJS.Signals | null) => {
      if (finishing) return; finishing = true; clearTimeout(timer);
      const gone = async () => stopping ? await stopping : !await processGroupAlive(child.pid);
      // Give what the program started a moment to end, and buffered output a moment to arrive.
      let ended = await waitFor(gone, stopping ? 0 : drainMs).catch(() => false);
      if (stopping) ended = await stopping;
      await waitFor(() => closed, ended ? drainMs : 0);
      settled = true; signal.removeEventListener('abort', abort);
      for (const name of ['stdout', 'stderr'] as const) add(name, scrubbers[name].end());
      if (!closed) { child.stdout!.destroy(); child.stderr!.destroy(); child.unref(); }
      resolve({ exitCode: code, signal: killed, ...texts, truncated, timedOut, cancelled, settled: ended && closed ? 'ended' : stopping ? 'unconfirmed' : 'running', outputOpen: !closed });
    };
    for (const name of ['stdout', 'stderr'] as const) child[name]!.on('data', (chunk: Buffer) => { if (settled) return; add(name, scrubbers[name].push(chunk)); if (name === 'stdout') run.onOutput?.(texts.stdout); });
    child.on('error', error => { if (settled) return; settled = finishing = true; clearTimeout(timer); signal.removeEventListener('abort', abort); reject(Object.assign(new Error(`Could not start ${argv[0]}: ${error.message}`), { code: (error as any).code === 'ENOENT' ? 'not_found' : 'failed' })); });
    child.on('close', () => { closed = true; });
    child.on('exit', (code, killed) => { void finish(code, killed); });
  });
}
