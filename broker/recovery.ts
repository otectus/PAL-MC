import { providerIds } from './provider-catalog.ts';
import { createHash,randomUUID } from 'node:crypto';
import { existsSync,readFileSync,writeFileSync,renameSync,unlinkSync,chmodSync,rmSync,constants } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { readFile,writeFile,copyFile,rm,readdir } from 'node:fs/promises';
import { join,dirname,basename,resolve } from 'node:path';
import { Store } from './store.ts';
import { privateDir } from './paths.ts';
import type { Settings } from './types.ts';
import { backupLimits,backupRows,fileDigest,openBackup,privateFile,tooLarge,writeChunks,writePrivate } from './backup-format.ts';
import { retainFiles,retainRecords,retentionSummary } from './recovery-retention.ts';
import type { Core } from './core.ts';
const digest=(data:string|Buffer)=>createHash('sha256').update(data).digest('hex');
const registry=(directory:string)=>readFileSync(join(directory,'graph-memory','erasure-registry.jsonl'));
const journalPath=(directory:string)=>join(dirname(directory),'.'+basename(directory)+'-recovery.json');
/**
 * Artifacts travel with the conversations that own them (and their project shares). Workspace folder
 * access, change sets, durable runs and budget reservations are machine authority and never restored.
 */
const artifactTables={artifacts:'id,session_id,project,updated,data',artifact_versions:'id,artifact_id,sha256,created,data',artifact_refs:'id,artifact_id,version_id,owner_kind,owner_id,created,data',artifact_derivations:'id,source_version_id,derived_version_id,kind,created,data'} as const;
type ArtifactTable=keyof typeof artifactTables;
const uuidPattern=/^[0-9a-f-]{36}$/,hashPattern=/^[0-9a-f]{64}$/;
async function backupArtifacts(store:Store,db:DatabaseSync,directory:string,sessionIds:Set<string>,withBytes:boolean,signal:AbortSignal){
  const all=(table:ArtifactTable)=>db.prepare(`SELECT ${artifactTables[table]} FROM ${table}`).all() as any[];
  const refs=all('artifact_refs').filter(r=>r.owner_kind==='session'?sessionIds.has(String(r.owner_id)):r.owner_kind==='project');
  const ids=new Set(refs.map(r=>String(r.artifact_id)));
  const versions=all('artifact_versions').filter(r=>ids.has(String(r.artifact_id))),versionIds=new Set(versions.map(r=>String(r.id)));
  const rows={artifacts:all('artifacts').filter(r=>ids.has(String(r.id))),artifact_versions:versions,artifact_refs:refs,
    artifact_derivations:all('artifact_derivations').filter(r=>versionIds.has(String(r.source_version_id))&&(r.derived_version_id===null||versionIds.has(String(r.derived_version_id))))};
  const objects:string[]=[];let missing=0;
  if(withBytes){
    privateDir(join(directory,'artifacts'));
    for(const hash of new Set(versions.map(r=>String(r.sha256)))){
      signal.throwIfAborted();
      // Absent or altered bytes are recorded as missing; the restore review reports them.
      const bytes=hashPattern.test(hash)?await readFile(join(store.directory,'artifacts','objects',hash.slice(0,2),hash)).catch(()=>null):null;
      if(!bytes||digest(bytes)!==hash){missing++;continue;}
      await writeFile(join(directory,'artifacts',hash),bytes,{mode:0o600,flag:'wx'});objects.push(hash);
    }
  }
  return{withBytes,rows,objects,missingAtBackup:missing};
}
/** The backed-up objects whose bytes still match their names; anything else counts as missing. */
async function verifiedArtifactObjects(directory:string,backup:any){
  const verified=new Set<string>();
  if(!backup)return verified;
  if(typeof backup!=='object'||!backup.rows||typeof backup.rows!=='object'||!Array.isArray(backup.objects)||backup.objects.length>1000000||!(Object.keys(artifactTables) as ArtifactTable[]).every(t=>Array.isArray(backup.rows[t])&&backup.rows[t].length<=1000000))throw new Error('Invalid artifact backup');
  for(const hash of backup.objects){
    if(typeof hash!=='string'||!hashPattern.test(hash))throw new Error('Invalid artifact backup');
    const path=join(directory,'artifacts',hash);try{privateFile(path);}catch{continue;}
    if(digest(await readFile(path))===hash)verified.add(hash);
  }
  return verified;
}
function artifactSummary(backup:any,verified:Set<string>){
  const versions:any[]=backup?.rows?.artifact_versions||[];
  return{artifacts:(backup?.rows?.artifacts||[]).length,versions:versions.length,missingBytes:versions.filter(v=>!verified.has(String(v.sha256))).length,bytesIncluded:backup?.withBytes===true};
}
/** Validates every row before inserting it, then installs only bytes whose hash still matches. */
async function restoreArtifacts(target:Store,stage:string,directory:string,backup:any,sessionIds:Set<string>,verified:Set<string>){
  if(!backup)return;
  const json=(value:unknown)=>{if(typeof value!=='string'||value.length>4*1024*1024)throw new Error('Invalid artifact backup');const parsed=JSON.parse(value);if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw new Error('Invalid artifact backup');return parsed;};
  const rows=backup.rows,ids=new Set<string>(),versionIds=new Set<string>();
  for(const r of rows.artifacts){if(typeof r.id!=='string'||!uuidPattern.test(r.id)||typeof r.session_id!=='string'||typeof r.project!=='string'||!Number.isFinite(r.updated)||json(r.data).id!==r.id)throw new Error('Invalid artifact backup');ids.add(r.id);}
  for(const r of rows.artifact_refs)if(typeof r.id!=='string'||!uuidPattern.test(r.id)||!ids.has(r.artifact_id)||!(r.owner_kind==='session'?sessionIds.has(r.owner_id):r.owner_kind==='project'&&typeof r.owner_id==='string')||(r.version_id!==null&&typeof r.version_id!=='string')||!Number.isFinite(r.created))throw new Error('Invalid artifact backup');
  for(const r of rows.artifact_versions){const data=json(r.data);if(typeof r.id!=='string'||!uuidPattern.test(r.id)||!ids.has(r.artifact_id)||typeof r.sha256!=='string'||!hashPattern.test(r.sha256)||data.sha256!==r.sha256||data.versionId!==r.id||data.artifactId!==r.artifact_id||!Number.isFinite(r.created))throw new Error('Invalid artifact backup');versionIds.add(r.id);}
  for(const r of rows.artifact_derivations)if(typeof r.id!=='string'||!uuidPattern.test(r.id)||!versionIds.has(r.source_version_id)||(r.derived_version_id!==null&&!versionIds.has(r.derived_version_id))||typeof r.kind!=='string'||r.kind.length>40||!Number.isFinite(r.created))throw new Error('Invalid artifact backup');
  for(const ref of rows.artifact_refs)ids.delete(ref.artifact_id);
  if(ids.size)throw new Error('Invalid artifact backup: an artifact has no owner');
  target.transaction(()=>{for(const table of Object.keys(artifactTables) as ArtifactTable[]){
    const columns=artifactTables[table].split(','),insert=target.db.prepare(`INSERT INTO ${table}(${artifactTables[table]}) VALUES (${columns.map(()=>'?').join(',')})`);
    for(const row of rows[table])insert.run(...columns.map(column=>row[column]??null));
  }});
  for(const hash of new Set<string>(rows.artifact_versions.map((v:any)=>v.sha256))){
    if(!verified.has(hash))continue;
    const folder=privateDir(join(stage,'artifacts','objects',hash.slice(0,2))),path=join(folder,hash);
    await copyFile(join(directory,'artifacts',hash),path,constants.COPYFILE_EXCL);chmodSync(path,0o600);
    // The copy is checked too: what the restored profile serves is exactly what the review verified.
    if(digest(await readFile(path))!==hash){await rm(path,{force:true});verified.delete(hash);}
  }
}
/** Run only after verifying no broker owns the socket, before opening any database. */
export function activatePendingRecovery(directory:string){
  directory=resolve(directory);const journal=journalPath(directory);if(!existsSync(journal))return false;
  privateFile(journal);const intent=JSON.parse(readFileSync(journal,'utf8'));
  const valid=(path:unknown,prefix:string)=>typeof path==='string'&&dirname(path)===dirname(directory)&&basename(path).startsWith(basename(directory)+prefix)&&/^[a-f0-9-]{36}$/.test(basename(path).slice((basename(directory)+prefix).length));
  if(!valid(intent.stage,'-restore-')||!valid(intent.previous,'-previous-'))throw new Error('Invalid recovery activation paths');
  if(existsSync(intent.stage)){
    privateDir(intent.stage);
    if(existsSync(directory)){
      if(existsSync(intent.previous))throw new Error('Recovery requires manual inspection: both serving and previous profiles exist');
      if(digest(registry(directory))!==intent.registryDigest){
        // Keep the serving profile authoritative and allow the broker to start.
        renameSync(journal,journal+'.rejected-'+randomUUID());
        rmSync(intent.stage,{recursive:true,force:true});
        writeFileSync(join(directory,'recovery-warning.json'),JSON.stringify({message:'Restore was cancelled because forgetting records changed. The current profile is intact; review the backup again.'}),{mode:0o600});
        return false;
      }
      renameSync(directory,intent.previous);
    }
    renameSync(intent.stage,directory);
  }else if(!existsSync(directory)||!existsSync(intent.previous))throw new Error('Recovery staging is missing');
  unlinkSync(journal);return true;
}

type Review={id:string;directory:string;manifest:any;digest:string;registryDigest:string;expires:number;includeContent:boolean;contentAllowed:boolean};
export class Recovery {
  core:Core;reviews=new Map<string,Review>();pending=false;staging=false;warning='';restartTimer?:NodeJS.Timeout;
  /** The one backup that may be running, for its progress and its cancel button. */
  private backup:{controller:AbortController;phase:string;done:number;total:number}|null=null;
  constructor(core:Core){this.core=core;try{this.warning=JSON.parse(readFileSync(join(core.store.directory,'recovery-warning.json'),'utf8')).message||'';}catch{}}
  private async lastBackupTime() {
    const recorded = this.core.store.get<number>('recovery.lastBackupAt', 0);
    if (recorded) return recorded;
    // Existing installations predate the last-backup marker. Read only completed local manifests.
    const root = join(this.core.store.directory, 'backups');
    let latest = 0;
    for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory() || !uuidPattern.test(entry.name)) continue;
      try {
        const path = join(root, entry.name, 'manifest.json');
        privateFile(path);
        const manifest = JSON.parse(await readFile(path, 'utf8'));
        if ([1, 2].includes(manifest.version) && Number.isSafeInteger(manifest.created)) latest = Math.max(latest, manifest.created);
      } catch { /* An incomplete or unreadable directory is not a completed backup. */ }
    }
    return latest || null;
  }
  stopBackup(){this.backup?.controller.abort(new Error('PAL is closing; the unfinished backup was removed.'));}
  backupState(){const running=this.backup;return running?{phase:running.phase,done:running.done,total:running.total}:null;}
  /** Reads from one snapshot of the database, so changes made meanwhile are either all in a backup or not at all. */
  private async createBackup(p:any){
    if(this.backup)throw new Error('A backup is already being made');
    const controller=new AbortController(),{signal}=controller,state=this.backup={controller,phase:'Preparing',done:0,total:0};let announced=0;
    const step=(phase:string,done=0,total=0)=>{signal.throwIfAborted();state.phase=phase;state.done=done;state.total=total;if(Date.now()-announced>250){announced=Date.now();this.core.changed();}};
    let directory='',snapshot:DatabaseSync|undefined;
    try{
      await this.core.memory.ready;signal.throwIfAborted();
      const {store}=this.core,includeContent=p.includeContent===true,forgetting=registry(store.directory),registryDigest=digest(forgetting);
      const db=snapshot=new DatabaseSync(store.db.location()!,{readOnly:true});db.exec('BEGIN');
      const tally=(table:string)=>includeContent?Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n||0):0,sessions=tally('sessions'),messages=tally('messages');
      // Known before anything is written: a backup nobody could restore is refused now, not after minutes of work.
      if(sessions>backupLimits.sessions||messages>backupLimits.messages)throw tooLarge(`This profile has ${sessions.toLocaleString('en-US')} conversations and ${messages.toLocaleString('en-US')} messages; a backup holds up to ${backupLimits.sessions.toLocaleString('en-US')} and ${backupLimits.messages.toLocaleString('en-US')}. Delete old conversations, or back up without conversation content.`);
      directory=join(store.directory,'backups',randomUUID());privateDir(directory);
      const meta=(key:string,fallback:unknown)=>{const row=db.prepare('SELECT value FROM meta WHERE key=?').get(key);return row?JSON.parse(String(row.value)):fallback;};
      const data={version:2,created:Date.now(),includeContent,folders:store.folders(),notes:includeContent?meta('utilityEntries',[]):[],capsules:includeContent?db.prepare("SELECT key,value FROM meta WHERE key LIKE 'capsule:%'").all().map(r=>({key:r.key,value:JSON.parse(String(r.value))})):[],
        settings:{interfaceScale:this.core.settings.interfaceScale,scale:this.core.settings.scale,reducedMotion:this.core.settings.reducedMotion,homePositions:this.core.settings.homePositions},attachments:[] as any[],artifacts:undefined as Awaited<ReturnType<typeof backupArtifacts>>|undefined};
      const chunks:Awaited<ReturnType<typeof writeChunks>>=[],total={bytes:0},ids=new Set<string>();let memoryDigest='';
      if(includeContent){
        const drafts:any[]=[];
        const sessionRows=function*(){for(const row of db.prepare('SELECT data FROM sessions ORDER BY rowid').iterate()){const text=String(row.data),session=JSON.parse(text);ids.add(String(session.id));for(const asset of session.draftAttachments||[])drafts.push({...asset,sessionId:session.id});yield text;}};
        const messageRows=function*(){for(const row of db.prepare('SELECT data FROM messages ORDER BY rowid').iterate()){const text=String(row.data);if(text.length>backupLimits.messageChars&&String(JSON.parse(text).text).length>backupLimits.messageChars)throw tooLarge('One message is longer than a restore accepts (32 million characters). Delete it, then back up again.');yield text;}};
        step('Conversations',0,sessions);chunks.push(...await writeChunks(directory,'sessions',sessionRows(),{signal,limit:backupLimits.sessions,total,progress:done=>step('Conversations',done,sessions)}));
        step('Messages',0,messages);chunks.push(...await writeChunks(directory,'messages',messageRows(),{signal,limit:backupLimits.messages,total,progress:done=>step('Messages',done,messages)}));
        step('Attachments',0,drafts.length);privateDir(join(directory,'attachments'));
        for(const asset of drafts){signal.throwIfAborted();const bytes=await readFile(asset.path);if(digest(bytes)!==asset.sha256)throw new Error('A draft attachment changed; repair it before backup');await writeFile(join(directory,'attachments',asset.id),bytes,{mode:0o600,flag:'wx'});data.attachments.push({...asset,path:undefined});}
        step('Memory');await this.core.memory.graph(undefined,'backup',{output:join(directory,'memory.sqlite')});memoryDigest=await fileDigest(join(directory,'memory.sqlite'),signal);
        // Files the conversations made or imported; their bytes are optional so a backup can stay small.
        step('Conversation files');data.artifacts=await backupArtifacts(store,db,directory,ids,p.includeArtifactBytes!==false,signal);
      }
      // The registry is required even when memory payloads are excluded.
      await writePrivate(join(directory,'erasure-registry.jsonl'),forgetting);
      const text=Buffer.from(JSON.stringify(data));if(text.length>backupLimits.profileBytes)throw tooLarge('The notes, project capsules and file records are too large for one backup.');
      await writePrivate(join(directory,'profile.json'),text);
      const manifest={version:2,created:data.created,includeContent,profileDigest:digest(text),registryDigest,...(includeContent?{memoryDigest}:{}),chunks,sessions,messages,attachments:data.attachments.length,...(data.artifacts?{artifacts:data.artifacts.rows.artifact_versions.length,artifactBytes:data.artifacts.withBytes,artifactBytesMissing:data.artifacts.missingAtBackup}:{})};
      await writePrivate(join(directory,'manifest.json'),JSON.stringify(manifest));
      if(digest(registry(store.directory))!==registryDigest)throw new Error('Forgetting records changed during backup. No backup was retained; retry.');
      // The same reader a restore uses decides whether this is a backup.
      step('Checking');await openBackup(directory,signal);if(data.artifacts)await verifiedArtifactObjects(directory,data.artifacts);signal.throwIfAborted();
      store.set('recovery.lastBackupAt', Math.max(manifest.created, store.get<number>('recovery.lastBackupAt', 0)));
      const {chunks:_chunks,...summary}=manifest;return{directory,manifest:summary,exclusions:(await this.dispatch('recovery.status',{})).defaultExclusions};
    }catch(error){if(directory)await rm(directory,{recursive:true,force:true});throw signal.aborted?signal.reason:error;}
    finally{try{snapshot?.close();}catch{}this.backup=null;if(!this.core.closed)this.core.changed();}
  }
  async dispatch(method:string,p:any):Promise<any>{
    if(method==='recovery.status')return{lastBackupAt:await this.lastBackupTime(),pending:this.pending,backup:this.backupState(),limits:{messages:backupLimits.messages,sessions:backupLimits.sessions},activationWarning:this.warning,defaultExclusions:['provider credentials','device keys and pairing','Minecraft links and profile','active grants and power sessions','saved executable actions','temporary conversations','workspace folder access, pending file changes and image or analysis runs'],warning:'Conversation and memory content may contain secrets you typed. Backups are private files, not encrypted archives.'};
    if(method==='recovery.dismissWarning'){this.warning='';if(existsSync(join(this.core.store.directory,'recovery-warning.json')))unlinkSync(join(this.core.store.directory,'recovery-warning.json'));this.core.changed();return true;}
    if(method==='recovery.backupCancel'){const running=this.backup;running?.controller.abort(Object.assign(new Error('The backup was cancelled. Nothing was kept.'),{code:'CANCELLED'}));return{cancelled:!!running};}
    if(method==='recovery.backup')return await this.createBackup(p);
    if(method==='recovery.preview'){
      const directory=resolve(String(p.directory||''));
      const {manifest,data,sessions,messages}=await openBackup(directory);
      await this.core.memory.ready;const registryDigest=digest(registry(this.core.store.directory));
      const contentAllowed=registryDigest===manifest.registryDigest;
      const review:Review={id:randomUUID(),directory,manifest,digest:digest(JSON.stringify(manifest)),registryDigest,expires:Date.now()+300000,includeContent:p.includeContent===true&&manifest.includeContent,contentAllowed};
      const content=review.includeContent&&contentAllowed;
      // Artifact bytes are hashed now, so the review states exactly which files would come back without them.
      const artifacts=content&&data.artifacts?artifactSummary(data.artifacts,await verifiedArtifactObjects(directory,data.artifacts)):null;
      this.reviews.clear();this.reviews.set(review.id,review);
      const {keeps,resets}=retentionSummary(this.core.store,!review.includeContent),counted=keeps.map(item=>item.label+(item.count!==undefined?` (${item.count})`:''));
      return{id:review.id,digest:review.digest,folders:data.folders.length,artifacts,sessions:content?sessions:0,messages:content?messages:0,memory:review.includeContent,contentAllowed,keeps,resets,
        warning:contentAllowed?'Restored sessions stay interrupted and tools stay paused.':'Forgetting records differ: conversation text, drafts, attachments, files and notes will be omitted. Memory restore applies the current forgetting registry.',
        kept:`This computer keeps: ${counted.join('; ')}. Tools stay paused and project grants are cleared until you resume them.`,
        replaced:(content?'Conversations, drafts, notes, project capsules, conversation files and memory come from the backup.':review.includeContent?'Memory comes from the backup with current forgetting applied; conversations, drafts, files and notes are omitted.':'This restore includes no conversations, drafts or notes, so the restored profile starts without them. Current memory is kept.')+` Reset: ${resets.join('; ')}.`,restartRequired:true};
    }
    if(method==='recovery.cancel'){
      if(this.restartTimer)clearTimeout(this.restartTimer);this.restartTimer=undefined;
      if(this.staging)throw new Error('Recovery is still staging. Wait for it to finish before cancelling.');
      const file=journalPath(this.core.store.directory);if(existsSync(file)){privateFile(file);const intent=JSON.parse(readFileSync(file,'utf8'));if(typeof intent.stage==='string'&&dirname(intent.stage)===dirname(this.core.store.directory)&&basename(intent.stage).startsWith(basename(this.core.store.directory)+'-restore-'))await rm(intent.stage,{recursive:true,force:true});unlinkSync(file);}this.pending=false;await this.core.memory.service.resumeAfterRecovery();this.core.changed();return true;
    }
    if(method==='recovery.activate'){
      if(this.pending)throw new Error('Recovery is already in progress');
      const review=this.reviews.get(p.id);if(!review||review.digest!==p.digest||review.expires<Date.now())throw new Error('Review the backup again');
      if(this.core.activeMutations||this.core.memoryCaptures.size||this.core.sending.size||this.core.checkingTimers)throw new Error('Wait for current changes to finish before restoring');
      if(this.core.store.sessions().some(s=>['working','starting','waiting','stopping'].includes(s.status))||this.core.approvals.size||this.core.actionControllers.size)throw new Error('Stop provider work and active desktop actions before restoring');
      if(this.core.memory.service.busy)throw new Error('Wait for memory maintenance to finish before restoring');
      if(this.core.power.snapshot().some((l:any)=>l.state!=='ended'))throw new Error('End power sessions before restoring');
      if(digest(registry(this.core.store.directory))!==review.registryDigest)throw new Error('Forgetting records changed. Review again.');
      this.pending=true;this.staging=true;this.core.changed();
      const directory=this.core.store.directory,stage=directory+'-restore-'+randomUUID();
      try{
        await this.core.memory.service.freezeForRecovery();
        const opened=await openBackup(review.directory),{data}=opened;if(digest(JSON.stringify(opened.manifest))!==review.digest)throw new Error('Backup changed after review');
        privateDir(stage);
        if(review.includeContent){const source=join(review.directory,'memory.sqlite');if(await fileDigest(source)!==review.manifest.memoryDigest)throw new Error('Memory backup changed');await this.core.memory.graph(undefined,'restore',{input:source,staging:join(stage,'graph-memory')});}
        else {privateDir(join(stage,'graph-memory'));await this.core.memory.graph(undefined,'backup',{output:join(stage,'graph-memory','memory.sqlite')});await copyFile(join(directory,'graph-memory','erasure-registry.jsonl'),join(stage,'graph-memory','erasure-registry.jsonl'));chmodSync(join(stage,'graph-memory','erasure-registry.jsonl'),0o600);}
        const store=new Store(stage);let restoredArtifacts:ReturnType<typeof artifactSummary>|null=null;
        try{
          for(const folder of data.folders){if(typeof folder.id!=='string'||typeof folder.name!=='string'||folder.name.length>80)throw new Error('Invalid folder backup');store.saveFolder(folder);}
          if(review.includeContent&&review.contentAllowed){
            const ids=new Set<string>();for await(const rows of backupRows(review.directory,opened,'sessions'))store.transaction(()=>{for(const s of rows){if(typeof s.id!=='string'||typeof s.cwd!=='string'||!(providerIds as readonly string[]).includes(s.provider)||s.temporary)throw new Error('Invalid session backup');delete s.remote;delete s.effectivePolicy;delete s.quotaWait;delete s.nativeId;s.nativeId=null;s.mode='managed';s.status='interrupted';s.error='Restored from backup. Review the draft before starting a new provider conversation.';s.draftAttachments=[];delete s.activity;delete s.agents;store.saveSession(s);ids.add(s.id);}});
            for await(const rows of backupRows(review.directory,opened,'messages'))store.transaction(()=>{for(const m of rows){if(!ids.has(m.sessionId)||typeof m.id!=='string'||typeof m.text!=='string'||m.text.length>backupLimits.messageChars)throw new Error('Invalid transcript backup');store.message(m);}});
            for(const a of data.attachments){if(!ids.has(a.sessionId)||!/^[a-f0-9-]{36}$/.test(a.id))throw new Error('Invalid attachment backup');const bytes=await readFile(join(review.directory,'attachments',a.id));if(digest(bytes)!==a.sha256)throw new Error('Attachment backup changed');privateDir(join(stage,'draft-attachments'));const path=join(directory,'draft-attachments',a.id);await writeFile(join(stage,'draft-attachments',a.id),bytes,{mode:0o600,flag:'wx'});const asset={...a,path};delete asset.sessionId;store.set('attachment:'+a.id,{sessionId:a.sessionId,asset});const s=store.session(a.sessionId);s.draftAttachments=[...s.draftAttachments||[],asset];store.saveSession(s);}
            store.set('utilityEntries',data.notes||[]);for(const capsule of data.capsules||[]){if(typeof capsule.key!=='string'||!capsule.key.startsWith('capsule:'))throw new Error('Invalid capsule backup');store.set(capsule.key,capsule.value);}
            if(data.artifacts){const verified=await verifiedArtifactObjects(review.directory,data.artifacts);await restoreArtifacts(store,stage,review.directory,data.artifacts,ids,verified);restoredArtifacts=artifactSummary(data.artifacts,verified);}
          }
          // A backup supplies only display preferences. Everything else is this machine's saved
          // configuration, so connections and preferences survive; tools stay paused and grants end.
          const settings:Partial<Settings>={...structuredClone(this.core.store.get<Partial<Settings>>('settings',{})),paused:true,grants:[]};
          if(Number.isFinite(data.settings?.interfaceScale)&&data.settings.interfaceScale>=.8&&data.settings.interfaceScale<=1.5)settings.interfaceScale=data.settings.interfaceScale;
          if(Number.isFinite(data.settings?.scale)&&data.settings.scale>=.5&&data.settings.scale<=3)settings.scale=data.settings.scale;
          if(typeof data.settings?.reducedMotion==='boolean')settings.reducedMotion=data.settings.reducedMotion;
          const homes=data.settings?.homePositions;if(homes&&typeof homes==='object'&&!Array.isArray(homes)&&Object.keys(homes).length<=32&&Object.entries(homes).every(([key,value]:[string,any])=>key.length<=200&&value&&[value.x,value.y].every(n=>Number.isFinite(n)&&n>=0&&n<=1)))settings.homePositions=homes;
          store.set('settings',settings);store.set('settingsRevision',String(BigInt(this.core.store.get('settingsRevision','0'))+1n));
          retainRecords(this.core.store,store,!review.includeContent);
          // Phones replace their cached transcripts: the conversations now come from the backup.
          store.set('transcriptEpoch',randomUUID());
          store.set('recoverySource',{created:review.manifest.created,restored:Date.now(),historyOmitted:!review.contentAllowed,...(restoredArtifacts?{artifacts:restoredArtifacts}:{})});
        }finally{store.close();}
        await retainFiles(directory,stage,!review.includeContent);
        if(digest(registry(directory))!==review.registryDigest)throw new Error('Forgetting records changed while staging; review again');
        const intent={stage,previous:directory+'-previous-'+randomUUID(),registryDigest:review.registryDigest};writeFileSync(journalPath(directory),JSON.stringify(intent),{mode:0o600,flag:'wx'});
        this.reviews.delete(review.id);this.staging=false;
        this.restartTimer=setTimeout(()=>{if(this.pending)this.core.emit('restart');},100);this.restartTimer.unref();return{restarting:true,previous:intent.previous};
      }catch(error){this.pending=false;this.staging=false;await rm(stage,{recursive:true,force:true});await this.core.memory.service.resumeAfterRecovery();this.core.changed();throw error;}
    }
    throw new Error('Unknown recovery operation');
  }
}
