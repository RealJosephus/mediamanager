import type { LosslessJsonValue } from '../../src/core/json.js';
import type { InternalRefreshOptions } from '../../src/metadata/refresh-host.js';

import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { readFile } from 'node:fs/promises';
import { createTestApplication } from '../helpers/application.ts';
import { projectProblemTrace } from '../helpers/http-body-projection.ts';
import { parseLosslessJson } from '../../src/core/json.js';
import inputs from './fixtures/refresh-http/input.json' with {type:'json'};
const expected = parseLosslessJson(await readFile(new URL('./fixtures/refresh-http/reference.json', import.meta.url), 'utf8')) as typeof import('./fixtures/refresh-http/reference.json');

const itemId = '22222222222222222222222222222222';
const failureFields = (error: unknown): unknown => error == null || typeof error !== 'object' ? error
  : Array.isArray(error) ? error.map(failureFields)
  : Object.fromEntries([...new Set([...Object.getOwnPropertyNames(error), ...(error instanceof Error
    ? ['message', 'code', 'status', 'statusCode', 'cause', 'errors'].filter(key => key in error) : [])])]
    .filter(key => !(error instanceof Error && ['name', 'stack'].includes(key)))
    .map(key => [key, failureFields((error as Record<string, unknown>)[key])] as const));
async function fixture<Value>(metadata?: Value) {
  const errors: unknown[] = [];
  const application = await createTestApplication({configuration:{UICulture:'en-US',IsStartupWizardCompleted:true},
    authentication:{authenticate:async()=>({IsAuthenticated:true,IsAdministrator:true}),authorize(_auth,{policy}){assert.equal(policy,'RequiresElevation');}},
    library:{async getItemRecord(id: string){if(id!==itemId)throw Object.assign(new Error('Missing'),{status:404});return {Id:id,Type:'Movie'};}},
    metadata: metadata as NonNullable<Parameters<typeof createTestApplication>[0]>["metadata"],onError:error=>errors.push(error)});
  await new Promise<void>(resolve=>application.server.listen(0,'127.0.0.1',resolve));
  return {errors,origin:`http://127.0.0.1:${listeningPort(application.server)}`,close:()=>new Promise<Error | undefined>(resolve=>application.server.close(resolve))};
}

test('metadata refresh query binding matches 13 isolated native HTTP responses',async()=>{
  const queued: Array<[id: string, options: InternalRefreshOptions, priority: number]>=[];
  const app=await fixture({validateRefresh(){},async queue(...args: (typeof queued)[number]){queued.push(args);}});
  try {
    const records: Array<{ name: string; status: number; body: LosslessJsonValue }> = [];
    for(const input of inputs){
      const response=await fetch(`${app.origin}/Items/${input.id}/Refresh${input.query}`,{method:'POST'});
      const text=await response.text();let body: LosslessJsonValue=text;try{body=parseLosslessJson(text);}catch{}
      records.push({name:input.name,status:response.status,body});
    }
    const normalize=(rows: Array<{ name: string; status: number; body: LosslessJsonValue; }> | typeof expected)=>rows!.map((row)=>({...row,body:projectProblemTrace(row.body,row.status)}));
    assert.deepEqual(normalize(records),normalize(expected));
    assert.equal(queued.length,3);
    for(const [id,options,priority] of queued){assert.equal(id,itemId);assert.equal(options.MetadataRefreshMode,'None');assert.equal(options.ForceSave,false);assert.equal(priority,0);}
  }finally{await app.close();}
});

test('metadata refresh queues work, passes replacement flags, and reports background failures',async t=>{
  let finish, queued: { id: unknown; options: unknown } | undefined;
  const pending=new Promise<never>((_,reject)=>{finish=reject;});
  const app=await fixture({validateRefresh(){},queue(id: unknown,options: unknown){queued={id,options};return pending;}});
  t.after(() => t.diagnostic(inspect({ background: app.errors }, { depth: null })));
  try {
    const response=await fetch(`${app.origin}/Items/${itemId}/Refresh?metadataRefreshMode=FullRefresh&replaceAllMetadata=true`,{method:'POST'});
    assert.equal(response.status,204);
    assert.deepEqual(queued,{id:itemId,options:{MetadataRefreshMode:'FullRefresh',ImageRefreshMode:'None',ReplaceAllMetadata:true,ReplaceAllImages:false,RegenerateTrickplay:false,IsAutomated:false,ForceSave:true,RemoveOldMetadata:true}});
    const failure=new Error('Synthetic provider failure');finish!(failure);await new Promise<void>(resolve=>setImmediate(resolve));
    for (const error of app.errors) assert.deepEqual(failureFields(error), failureFields(failure));
  }finally{await app.close();}
});

test('metadata refresh queues full image replacement and only rejects generated media or missing storage',async()=>{
  const queued: Array<[id: string, options: InternalRefreshOptions, priority: number]>=[];
  const app=await fixture({validateRefresh(item: { Type: string; }){if(item.Type!=='Movie')throw new Error('Unexpected');},async queue(...args: (typeof queued)[number]){queued.push(args);}});
  try {
    for(const query of ['imageRefreshMode=FullRefresh','replaceAllImages=true'])assert.equal((await fetch(`${app.origin}/Items/${itemId}/Refresh?${query}`,{method:'POST'})).status,204);
    assert.equal((await fetch(`${app.origin}/Items/${itemId}/Refresh?regenerateTrickplay=true`,{method:'POST'})).status,501);
    assert.deepEqual(queued.map(([,options])=>({ImageRefreshMode:options.ImageRefreshMode,ReplaceAllImages:options.ReplaceAllImages,ForceSave:options.ForceSave,RemoveOldMetadata:options.RemoveOldMetadata})),[
      {ImageRefreshMode:'FullRefresh',ReplaceAllImages:false,ForceSave:true,RemoveOldMetadata:false},
      {ImageRefreshMode:'None',ReplaceAllImages:true,ForceSave:true,RemoveOldMetadata:false},
    ]);
  }finally{await app.close();}
  const noStorage=await fixture();
  try{assert.equal((await fetch(`${noStorage.origin}/Items/${itemId}/Refresh`,{method:'POST'})).status,501);}finally{await noStorage.close();}
});

test('only Emby refresh requests translate the preview thumbnail switch', async () => {
  const queued: InternalRefreshOptions[] = [];
  const app = await fixture({ trickplay: {}, validateRefresh() {},
    async queue(id: string, options: InternalRefreshOptions) {
      assert.equal(id, itemId);
      queued.push(options);
    } });
  try {
    const request = async (prefix: string, extra = '') => fetch(app.origin + prefix + '/Items/' + itemId
      + '/Refresh?MetadataRefreshMode=FullRefresh&ReplaceThumbnailImages=true' + extra, { method: 'POST' });
    assert.equal((await request('')).status, 204);
    assert.equal((await request('/emby')).status, 204);
    assert.equal((await request('/emby', '&RegenerateTrickplay=false')).status, 204);
    assert.deepEqual(queued.map(entry => entry.RegenerateTrickplay), [false, true, false]);
    assert.deepEqual(app.errors, []);
  } finally { await app.close(); }
});

test('folder refresh uses the shared metadata queue with native high priority and refresh options',async()=>{
  const queued: Array<{ id: string; options: unknown; priority: number }>=[];
  const application=await createTestApplication({configuration:{UICulture:'en-US',IsStartupWizardCompleted:true},
    authentication:{authenticate:async()=>({IsAuthenticated:true,IsAdministrator:true}),authorize(_auth,{policy}){assert.equal(policy,'RequiresElevation');}},
    library:{async getItemRecord(id: Parameters<NonNullable<NonNullable<NonNullable<Parameters<typeof createTestApplication>[0]>["library"]>["getItemRecord"]>>[0]){return {Id:id,Type:'Folder',IsFolder:true,Path:'Z:\\Library'};}},
    metadata:{validateRefresh(item){assert.equal(item.Type,'Folder');},async queue(id: string,options: unknown,priority: number){queued.push({id: id as string,options,priority: priority as number});}}});
  await new Promise<void>(resolve=>application.server.listen(0,'127.0.0.1',resolve));
  const origin=`http://127.0.0.1:${listeningPort(application.server)}`;
  try{
    assert.equal((await fetch(`${origin}/Items/${itemId}/Refresh`,{method:'POST'})).status,204);
    await new Promise<void>(resolve=>setImmediate(resolve));
    assert.deepEqual(queued,[{id:itemId,priority:0,options:{MetadataRefreshMode:'None',ImageRefreshMode:'None',ReplaceAllMetadata:false,
      ReplaceAllImages:false,RegenerateTrickplay:false,IsAutomated:false,ForceSave:false,RemoveOldMetadata:false}}]);
    assert.equal((await fetch(`${origin}/Items/${itemId}/Refresh?metadataRefreshMode=ValidationOnly`,{method:'POST'})).status,204);
    assert.equal((await fetch(`${origin}/Items/${itemId}/Refresh?metadataRefreshMode=FullRefresh`,{method:'POST'})).status,204);
    assert.equal((await fetch(`${origin}/Items/${itemId}/Refresh?imageRefreshMode=ValidationOnly`,{method:'POST'})).status,204);
    assert.deepEqual(queued.map(entry=>[entry.priority,entry.options.MetadataRefreshMode,entry.options.ImageRefreshMode,entry.options.ForceSave]),
      [[0,'None','None',false],[0,'ValidationOnly','None',false],[0,'FullRefresh','None',true],[0,'None','ValidationOnly',false]]);
  }finally{await new Promise<Error | undefined>(resolve=>application.server.close(resolve));}
});

test('library refresh queues one background generation, returns immediately and reports failures',async t=>{
  const errors: unknown[]=[];
  t.after(() => t.diagnostic(inspect({ background: errors }, { depth: null })));
  let rejectScan, queued=0;
  const pending=new Promise<never>((_,reject)=>{rejectScan=reject;});
  const application=await createTestApplication({configuration:{UICulture:'en-US',IsStartupWizardCompleted:true},
    authentication:{authenticate:async()=>({IsAuthenticated:true,IsAdministrator:true}),authorize(_auth,{policy}){assert.equal(policy,'RequiresElevation');}},
    libraryScanner:{capabilities:{completeLibraryScan:true}},tasks:{cancelIfRunningAndQueue(){queued++;return pending;}},onError:error=>errors.push(error)});
  await new Promise<void>(resolve=>application.server.listen(0,'127.0.0.1',resolve));
  const origin=`http://127.0.0.1:${listeningPort(application.server)}`;
  try{
    const response=await Promise.race([
      fetch(`${origin}/Library/Refresh`,{method:'POST'}),
      new Promise<never>((_,reject)=>setTimeout(()=>reject(new Error('Library refresh waited for background work.')),1000))
    ]);
    assert.equal(response.status,204);
    assert.equal(queued,1);
    const failure=new Error('Synthetic library scan failure');
    rejectScan!(failure);
    await new Promise<void>(resolve=>setImmediate(resolve));
    for (const error of errors) assert.deepEqual(failureFields(error), failureFields(failure));
  }finally{await new Promise<Error | undefined>(resolve=>application.server.close(resolve));}

  const unavailable=await createTestApplication({configuration:{UICulture:'en-US',IsStartupWizardCompleted:true},
    authentication:{authenticate:async()=>({IsAuthenticated:true,IsAdministrator:true}),authorize(_auth,{policy}){assert.equal(policy,'RequiresElevation');}}});
  await new Promise<void>(resolve=>unavailable.server.listen(0,'127.0.0.1',resolve));
  try{
    const origin=`http://127.0.0.1:${listeningPort(unavailable.server)}`;
    assert.equal((await fetch(`${origin}/Library/Refresh`,{method:'POST'})).status,501);
  }finally{await new Promise<Error | undefined>(resolve=>unavailable.server.close(resolve));}

  const missingTaskManager=await createTestApplication({configuration:{UICulture:'en-US',IsStartupWizardCompleted:true},
    authentication:{authenticate:async()=>({IsAuthenticated:true,IsAdministrator:true}),authorize(){ }},
    libraryScanner:{capabilities:{completeLibraryScan:true}}});
  await new Promise<void>(resolve=>missingTaskManager.server.listen(0,'127.0.0.1',resolve));
  try{
    const origin=`http://127.0.0.1:${listeningPort(missingTaskManager.server)}`;
    assert.equal((await fetch(`${origin}/Library/Refresh`,{method:'POST'})).status,501);
  }finally{await new Promise<Error | undefined>(resolve=>missingTaskManager.server.close(resolve));}

  let partialQueued=0;
  const partial=await createTestApplication({configuration:{UICulture:'en-US',IsStartupWizardCompleted:true},
    authentication:{authenticate:async()=>({IsAuthenticated:true,IsAdministrator:true}),authorize(){ }},
    libraryScanner:{capabilities:{completeLibraryScan:false},queue(){partialQueued++;}}});
  await new Promise<void>(resolve=>partial.server.listen(0,'127.0.0.1',resolve));
  try{
    const origin=`http://127.0.0.1:${listeningPort(partial.server)}`;
    assert.equal((await fetch(`${origin}/Library/Refresh`,{method:'POST'})).status,501);
    assert.equal(partialQueued,0);
  }finally{await new Promise<Error | undefined>(resolve=>partial.server.close(resolve));}
});

test('library refresh contains an asynchronously rejecting error reporter',async()=>{
  const application=await createTestApplication({configuration:{UICulture:'en-US',IsStartupWizardCompleted:true},
    authentication:{authenticate:async()=>({IsAuthenticated:true,IsAdministrator:true}),authorize(){}},
    libraryScanner:{capabilities:{completeLibraryScan:true}},tasks:{cancelIfRunningAndQueue(){return Promise.reject(new Error('background failure'));}},
    onError:async()=>{throw new Error('reporter failure');}});
  await new Promise<void>(resolve=>application.server.listen(0,'127.0.0.1',resolve));
  try{
    const origin=`http://127.0.0.1:${listeningPort(application.server)}`;
    assert.equal((await fetch(`${origin}/Library/Refresh`,{method:'POST'})).status,204);
    await new Promise<void>(resolve=>setImmediate(resolve));
  }finally{await new Promise<Error | undefined>(resolve=>application.server.close(resolve));}
});

for (const folder of [false, true]) for (const synchronous of [false, true]) test(`${folder ? 'folder' : 'metadata'} refresh contains ${synchronous ? 'synchronous' : 'asynchronous'} queue and reporter failures`,async t=>{
  const failure = new Error('Controlled background refresh failure'), errors: unknown[] = [];
  let queueEntered = false;
  t.after(() => t.diagnostic(inspect({ background: errors }, { depth: null })));
  const application = await createTestApplication({configuration:{UICulture:'en-US',IsStartupWizardCompleted:true},
    authentication:{authenticate:async()=>({IsAuthenticated:true,IsAdministrator:true}),authorize(){}},
    library:{async getItemRecord(id: Parameters<NonNullable<NonNullable<NonNullable<Parameters<typeof createTestApplication>[0]>["library"]>["getItemRecord"]>>[0]){return {Id:id,Type:folder?'Folder':'Movie'};}},
    metadata:{validateRefresh(){},queue(){queueEntered=true;if(synchronous)throw failure;return Promise.reject(failure);}},
    onError:async error=>{errors.push(error);throw new Error('Controlled reporter failure');}});
  await new Promise<void>(resolve=>application.server.listen(0,'127.0.0.1',resolve));
  try {
    const origin=`http://127.0.0.1:${listeningPort(application.server)}`;
    assert.equal((await fetch(`${origin}/Items/${itemId}/Refresh`,{method:'POST'})).status,204);
    await new Promise<void>(resolve=>setImmediate(resolve));
    assert.equal(queueEntered, true);
    for (const error of errors) assert.deepEqual(failureFields(error), failureFields(failure));
  }finally{await new Promise<Error | undefined>(resolve=>application.server.close(resolve));}
});
