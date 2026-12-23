import { limitedControlled } from './authority.ts';
import type { Session } from './types.ts';
import { buildIdentity } from './build-info.ts';
import { RpcProcess } from './wire.ts';
import { providerExecutable } from './providers.ts';
/** A genuine provider-owned history fork. Never falls back to copying selected text. */
export async function forkCodex(session:Session){
  if(session.provider!=='codex'||!session.nativeId||session.temporary||limitedControlled(session)||['working','starting','waiting','stopping'].includes(session.status))throw new Error('A native fork needs an idle, saved, local Codex conversation with provider history');
  const process=new RpcProcess(providerExecutable('codex'),['app-server'],session.cwd);process.on('fault',()=>{});
  try{
    await process.request('initialize',{clientInfo:{name:'pal-fork',version:buildIdentity().version},capabilities:{experimentalApi:true}});process.write({method:'initialized',params:{}});
    const result=await process.request('thread/fork',{threadId:session.nativeId,excludeTurns:true,cwd:session.cwd,approvalPolicy:'on-request',approvalsReviewer:'user',sandbox:'read-only'});
    const nativeId=result?.thread?.id;if(typeof nativeId!=='string'||!nativeId||nativeId===session.nativeId)throw new Error('The provider did not confirm a new native session');return nativeId;
  }finally{await process.close();}
}
/** Native AntiGravity ACP conversation fork. */
export async function forkAntigravity(session:Session){
  if(session.provider!=='antigravity'||!session.nativeId||session.temporary||limitedControlled(session)||['working','starting','waiting','stopping'].includes(session.status))throw new Error('A native fork needs an idle, saved, local AntiGravity conversation with provider history');
  const proc=new RpcProcess(providerExecutable('antigravity'),['acp'],session.cwd,process.env,{jsonrpc:true});proc.on('fault',()=>{});
  try{
    await proc.request('initialize',{protocolVersion:1,clientCapabilities:{},clientInfo:{name:'pal-fork',title:'PAL',version:buildIdentity().version}},20000);
    const result=await proc.request('session/fork',{sessionId:session.nativeId,cwd:session.cwd},30000);
    const nativeId=result?.sessionId;if(typeof nativeId!=='string'||!nativeId||nativeId===session.nativeId)throw new Error('The provider did not confirm a new native session');
    await proc.request('session/close',{sessionId:nativeId},2000).catch(()=>{});
    return nativeId;
  }finally{await proc.close();}
}
