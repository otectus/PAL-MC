import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Core } from '../broker/core.ts';
import { Store } from '../broker/store.ts';
import { activatePendingRecovery } from '../broker/recovery.ts';
import { ProviderCredentials } from '../broker/credentials.ts';

test('restore keeps this machine’s keys and preferences while the backup supplies content',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'pal-restore-setup-'));
  const core=new Core(new Store(dir),()=>({async send(){},async interrupt(){},async close(){}}));
  let previous='';
  t.after(async()=>{if(!core.closed)await core.close();await rm(dir,{recursive:true,force:true});if(previous)await rm(previous,{recursive:true,force:true});});
  await core.memory.ready;
  core.credentials.update('openai','sk-test-machine-key');
  core.store.set('transcriptEpoch','old-epoch');
  const style=await core.rpc('presets.save',{label:'Calm',text:'Be calm.',expectedRevision:'0'});
  const session=await core.create({provider:'codex',cwd:dir,trusted:true,title:'Restored conversation'});core.draft(session.id,'Draft from the backup');
  core.store.set('settings',{...core.store.get('settings',{}),personality:'Keep this personality',ollama:{host:'http://127.0.0.1:9',model:''},scale:1,
    grants:[{category:'files',cwd:dir,expires:Date.now()+100000}]});
  core.settings=core.store.settings();
  const backup=await core.rpc('recovery.backup',{includeContent:true});
  for(const name of ['profile.json','manifest.json'])assert.doesNotMatch(await readFile(join(backup.directory,name),'utf8'),/sk-test-machine-key|Keep this personality/);
  // Changes made after the backup are this machine's current setup and must survive.
  core.store.set('settings',{...core.store.get('settings',{}),personality:'Keep this personality',scale:1.5});
  await core.rpc('presets.save',{label:'Added later',text:'Be brief.',expectedRevision:core.presets.catalog().revision});
  const review=await core.rpc('recovery.preview',{directory:backup.directory,includeContent:true});
  assert.match(review.kept,/API keys/);assert.match(review.replaced,/Conversations, drafts, notes/);
  const activation=await core.rpc('recovery.activate',{id:review.id,digest:review.digest});previous=activation.previous;await core.close();
  assert.equal(activatePendingRecovery(dir),true);
  const restored=new Store(dir);
  try{
    const settings=restored.settings();
    assert.equal(restored.session(session.id).draft,'Draft from the backup');
    assert.equal(settings.personality,'Keep this personality');assert.equal(settings.ollama.host,'http://127.0.0.1:9');
    assert.equal(settings.scale,1,'display preferences come from the backup');
    assert.equal(settings.paused,true);assert.deepEqual(settings.grants,[]);
    // Saved styles are this machine's preferences: the current catalog survives, including later additions.
    assert.deepEqual(restored.get<any>('behaviorPresets',{items:[]}).items.map((item:any)=>[item.id===style.id?'kept':item.label,item.text]),[['kept','Be calm.'],['Added later','Be brief.']]);
    assert.notEqual(restored.get('transcriptEpoch','old-epoch'),'old-epoch');
  }finally{restored.close();}
  assert.equal(new ProviderCredentials(join(dir,'credentials')).key('openai'),'sk-test-machine-key');
  assert.equal((await stat(join(dir,'credentials','provider-credentials.json'))).mode&0o777,0o600);
});
