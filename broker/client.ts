import net from 'node:net';
import { socketPath } from './paths.ts';
import { brokerFrameLimit } from './fanout.ts';
import { JsonLines } from './wire.ts';
import { trustedServer } from './peercred.ts';
export function request(method: string, params: any = {}, timeout = 10000, expectedUid = process.getuid?.(), signal?: AbortSignal): Promise<any> {
  return new Promise((resolve,reject) => {
    // The same-user broker may send a bounded 16 MiB fanout/RPC frame. This is
    // separate from provider JSON framing, which intentionally stays at 8 MiB.
    const socket = net.createConnection(socketPath()); const lines=new JsonLines(brokerFrameLimit);
    const timer=setTimeout(() => { socket.destroy(); reject(Object.assign(new Error('PAL did not respond'), { code: 'TIMEOUT' })); },timeout);
    const done=(error?: Error,value?: any) => { clearTimeout(timer); socket.destroy(); error ? reject(error) : resolve(value); };
    if (signal?.aborted) { done(signal.reason); return; }
    signal?.addEventListener('abort',() => done(signal.reason),{once:true});
    socket.setEncoding('utf8'); socket.on('error',error => done(error));
    // A broker that exits or drops the connection first: the outcome is unknown, reported at once.
    socket.on('close',() => done(new Error('PAL closed the connection before answering; the outcome was not confirmed')));
    // The server's credentials are verified before any request data is written.
    socket.on('connect',() => {
      try { if (!trustedServer(socket, expectedUid)) { done(new Error('The PAL broker socket belongs to another user; refusing to connect')); return; } }
      catch (error: any) { done(error); return; }
      socket.write(JSON.stringify({id:1,method,params})+'\n');
    });
    socket.on('data',chunk => { try { lines.push(String(chunk),m => { if(m.id===1) done(m.error ? Object.assign(new Error(m.error.message), m.error.code ? { code: m.error.code } : {}) : undefined,m.result); }); } catch(e:any){done(e);} });
  });
}
