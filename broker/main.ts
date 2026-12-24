import net from 'node:net';
import { spawn } from 'node:child_process';
import { activatePendingRecovery } from './recovery.ts';
import { chmod, unlink, lstat, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { socketPath, paths, privateDir, ensureUserPath } from './paths.ts';
import { Core } from './core.ts';
import { MobileGateway } from './remote/server.ts';
import { JsonLines } from './wire.ts';
import { Fanout } from './fanout.ts';
import type { FanoutClient } from './fanout.ts';
import { requirePeerCredentials, sameUserPeer, trustedServer } from './peercred.ts';
import { linuxNative } from './telemetry/native.ts';
/** systemd restarts the service for this status; see packaging/pal-mc-broker.service. */
const restartStatus = 75;
requirePeerCredentials();
process.umask(0o077);
// Whoever starts the broker (the service, the interface's fallback, a development shell), the
// provider CLIs in ~/.local/bin are found and every provider process inherits the same PATH.
ensureUserPath();
privateDir(paths().runtime);
const path = socketPath();
// One broker per runtime directory. A predecessor that is still exiting (a restart) or still
// starting holds the lock briefly; a second launcher waits for it instead of racing it.
await (async () => {
  let native;
  try { native = linuxNative(); } catch (cause) {
    throw new Error('PAL cannot acquire its broker lock. Rebuild or reinstall the native helper before starting the broker.', { cause });
  }
  for (let attempt = 0; attempt < 50; attempt++) {
    if (native.lock(join(paths().runtime, 'broker.lock')) >= 0) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const owner = (await readFile(join(paths().runtime, 'broker.pid'), 'utf8').catch(() => '')).trim();
  console.error(`Another PAL broker${/^\d+$/.test(owner) ? ` (pid ${owner})` : ''} owns this runtime directory; not starting a second one.`);
  process.exit(0);
})();
// A listening socket counts as a running broker only when its server is this user.
async function occupied(socket = path) {
  return new Promise<boolean>((resolve, reject) => {
    const client = net.createConnection(socket);
    client.once('connect', () => { const trusted = trustedServer(client); client.destroy(); trusted ? resolve(true) : reject(new Error('The PAL broker socket belongs to another user')); });
    client.once('error', () => resolve(false));
  });
}
if (await occupied()) process.exit(0);
try { const s = await lstat(path); if (!s.isSocket() || s.uid !== process.getuid?.()) throw new Error('Unsafe broker socket'); await unlink(path); } catch (e:any) { if (e.code !== 'ENOENT') throw e; }
activatePendingRecovery(paths().state);
type Client = FanoutClient<net.Socket> & { role?: string };
const pidPath = join(paths().runtime, 'broker.pid');
const sanitizeStartupError = (error: unknown) =>
  String(error instanceof Error ? error.message : error || 'Unknown error').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 240);

const core = new Core(), fanout = new Fanout<net.Socket>(), clients = fanout.clients as Set<Client>;
const mobile = new MobileGateway(core);
const send = (client: Client, data: unknown) => fanout.send(client, data);

let closing = false;
let ready = false;
let readyResolve!: () => void;
let readyReject!: (error: Error) => void;
const readyPromise = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
readyPromise.catch(() => {});

let ownedSocket: { dev: number; ino: number } | null = null;
let ownedPid = false;
let resolveBindSettled!: () => void;
const bindSettled = new Promise<void>(resolve => { resolveBindSettled = resolve; });
let shutdownTask: Promise<void> | null = null;
let shutdownExitCode = 0;

const server = net.createServer(socket => {
  if (closing || !sameUserPeer(socket)) { socket.destroy(); return; }
  const client: Client = fanout.add(socket); const lines = new JsonLines();
  socket.setEncoding('utf8'); socket.on('error', () => {}); socket.on('close', () => {
    fanout.remove(client);
    const role = client.role;
    if (role === 'ui' && ![...clients].some(c => c.role === role)) core.panel(role, false);
  });
  if (!ready) {
    socket.pause();
    readyPromise.then(() => { if (closing || socket.destroyed) { socket.destroy(); return; } socket.resume(); }, () => { socket.destroy(); });
  }
  socket.on('data', chunk => {
    if (closing || !ready) return;
    try { lines.push(String(chunk), m => {
      if (!m || typeof m.method !== 'string' || m.id === undefined) { send(client,{id:m?.id ?? null,error:{message:'Invalid request'}}); return; }
      // A subscriber that offers `resync` is asked to reread its transcript when its backlog is dropped.
      if (m.method === 'subscribe') { client.subscribed = true; client.role=m.params?.role; client.resync=m.params?.resync===true; send(client,{id:m.id,result:core.snapshot()}); return; }
      // Liveness: answered by this loop directly, so a reply means the broker itself is running.
      if (m.method === 'ping') { send(client,{id:m.id,result:{}}); return; }
      if (['ui.toggle','ui.expand'].includes(m.method)&&![...clients].some(c=>c.role==='ui')){send(client,{id:m.id,error:{message:'PAL interface is not running'}});return;}
      if (m.method.startsWith('memory.') && Buffer.byteLength(JSON.stringify(m)) > 1024*1024) { send(client,{id:m.id,error:{code:'INVALID_ARGUMENT',message:'Memory frame exceeds 1 MiB'}}); return; }
      const work = m.method.startsWith('remote.')
        ? core.withMutation(() => mobile.local(m.method, m.params))
        : core.rpc(m.method, m.params);
      void work.then((result: unknown) => send(client, { id: m.id, result }), (error: any) => send(client, { id: m.id, error: { code: error.code || 'INVALID_ARGUMENT', message: error.message } }));
    }); } catch { socket.destroy(); }
  });
});
for (const event of ['state', 'message', 'notice', 'ui', 'terminal']) core.on(event, params => fanout.broadcast(event, params));

/**
 * Bounded, ordered shutdown: no new local or phone change starts; the gateway refuses frames and lets
 * the ones running finish; then Core stops providers, workers, memory and speech and closes the store
 * last. A deadline or unfinished gateway work is recorded in last-shutdown.json, which Health shows
 * after the next start: termination that was not confirmed is never reported as clean.
 */
async function closeOwnedWork(){
  let deadline:NodeJS.Timeout|undefined;
  const problems:string[]=[];
  core.refuseMutations();
  try{
    await Promise.race([
      (async()=>{
        await mobile.close();
        if(mobile.unsettled)problems.push(`${mobile.unsettled} phone operation${mobile.unsettled===1?' was':'s were'} still running; ${mobile.unsettled===1?'its':'their'} outcome was not confirmed.`);
        await core.close();
      })(),
      new Promise((_,reject)=>{deadline=setTimeout(()=>reject(new Error('Shutdown deadline reached; memory/provider termination was not confirmed.')),10000);})
    ]);
  }catch(error){problems.push(error instanceof Error?error.message:String(error));}
  finally{if(deadline)clearTimeout(deadline);}
  for(const problem of problems)console.error(problem);
  await writeFile(join(paths().state,'last-shutdown.json'),JSON.stringify({at:Date.now(),confirmed:!problems.length,problems}),{mode:0o600}).catch(()=>{});
}

async function ownsSocketPath() {
  if (!ownedSocket) return false;
  const current = await lstat(path).catch(() => null);
  return !!current && current.isSocket() && current.dev === ownedSocket.dev && current.ino === ownedSocket.ino;
}

async function cleanupOwnedFiles() {
  if (await ownsSocketPath()) {
    await unlink(path).catch(() => {});
  }
  ownedSocket = null;
  if (ownedPid) {
    const currentPid = (await readFile(pidPath, 'utf8').catch(() => '')).trim();
    if (currentPid === String(process.pid)) {
      await unlink(pidPath).catch(() => {});
    }
    ownedPid = false;
  }
}

function shutdown(options: { exitCode?: number; restart?: boolean } = {}) {
  if (options.exitCode && shutdownExitCode === 0) shutdownExitCode = options.exitCode;
  if (shutdownTask) return shutdownTask;
  closing = true;
  if (!ready) readyReject(new Error('Broker shutting down'));
  shutdownTask = (async () => {
    let waitTimer: NodeJS.Timeout | undefined;
    await Promise.race([
      bindSettled,
      new Promise<void>(resolve => { waitTimer = setTimeout(resolve, 1500); waitTimer.unref(); }),
    ]);
    if (waitTimer) clearTimeout(waitTimer);
    for (const client of clients) client.socket.destroy();
    const stillOwnsSocket = await ownsSocketPath();
    if (stillOwnsSocket) {
      await new Promise<void>(resolve => {
        if (!server.listening) {
          try { server.close(); } catch {}
          resolve();
          return;
        }
        const timer = setTimeout(resolve, 1000);
        timer.unref();
        server.close(() => { clearTimeout(timer); resolve(); });
      });
    } else {
      // libuv unlinks the bound Unix socket path unconditionally inside uv_pipe_close();
      // if another process replaced the path (or bind never succeeded), unref and exit
      // so the kernel closes our fd without deleting the other process's socket.
      server.unref();
    }
    await closeOwnedWork();
    await cleanupOwnedFiles();
    if (options.restart) {
      // A service's own process restarts through systemd: a detached child would be stopped
      // with the service's control group as soon as this process exits.
      if (process.env.INVOCATION_ID && process.env.SYSTEMD_EXEC_PID === String(process.pid)) process.exit(restartStatus);
      const replacement = spawn(process.execPath, process.argv.slice(1), { env: process.env, stdio: 'ignore', detached: true });
      replacement.unref();
      process.exit(0);
    }
    process.exit(shutdownExitCode);
  })();
  return shutdownTask;
}

core.on('restart', () => { void shutdown({ restart: true }); });
process.on('SIGTERM', () => { void shutdown({ exitCode: 0 }); });
process.on('SIGINT', () => { void shutdown({ exitCode: 0 }); });

async function bindLocalListener() {
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => { server.off('listening', onListening); reject(error); };
    const onListening = () => { server.off('error', onError); resolve(); };
    server.once('error', onError);
    server.once('listening', onListening);
    try { server.listen(path); } catch (error) { onError(error as Error); }
  });
  const stat = await lstat(path);
  if (stat.isSocket()) ownedSocket = { dev: stat.dev, ino: stat.ino };
  server.on('error', error => {
    console.error(sanitizeStartupError(error));
    void shutdown({ exitCode: 1 });
  });
  if (closing) return;
  await chmod(path, 0o600);
  if (closing) return;
  await writeFile(pidPath, String(process.pid), { mode: 0o600 });
  ownedPid = true;
}

let startupError: unknown = null;
try {
  await bindLocalListener();
} catch (error) {
  startupError = error;
} finally {
  resolveBindSettled();
}
if (startupError) {
  console.error('PAL local broker startup failed: ' + sanitizeStartupError(startupError));
  await shutdown({ exitCode: 1 });
} else if (!closing) {
  ready = true;
  readyResolve();
  if (!closing) {
    // Pending continuations after a provider usage limit resume now; no client is needed.
    core.quota.start();
    // Start the opt-in PMC Mobile gateway if paired devices are enabled.
    void mobile.start().catch(() => {});
    // What the person chose to run with PAL; nothing unless they did.
    void core.services.autostart().catch(() => {});
    void core.detect().catch((error: unknown) => {
      if (closing) return;
      const message = sanitizeStartupError(error);
      console.error('PAL for Minecraft provider discovery failed: ' + message);
      core.emit('notice', { kind: 'error', text: 'Provider discovery failed: ' + message });
    });
  }
}
