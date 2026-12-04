import test from 'node:test';
import assert from 'node:assert/strict';
import filePromises, * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { text } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import { inspect, isDeepStrictEqual } from 'node:util';
import { PluginHost } from '../../src/plugins/host.js';
import { verifyRelease } from '../../src/plugins/package.js';
import { StorageError } from '../../packages/plugin-sdk/storage/errors.js';
import { fixturePackage, pluginFixture } from './fixture.js';

const failureValue = cause => cause == null || typeof cause !== 'object' ? cause : ({
  ...Object.fromEntries(Object.entries(cause).filter(([key]) => !['name','stack','cause','errors'].includes(key))),
  message:cause.message,
  ...(cause.cause !== undefined ? {cause:failureValue(cause.cause)} : {}),
  ...(Array.isArray(cause.errors) ? {errors:cause.errors.map(failureValue)} : {}),
});
const filesystemFailure = (cause,filename,codes,syscalls) => {
  const details=cause?.info??cause;
  return codes.includes(details?.code)&&syscalls.includes(details?.syscall)&&typeof details?.path==='string'
    &&path.resolve(details.path)===path.resolve(filename);
};
const packageCleanupFailure = filename => cause => filesystemFailure(cause,filename,['EEXIST','ENOTDIR'],['mkdir','scandir']);
const journalCleanupFailure = filename => cause => filesystemFailure(cause,filename,['EISDIR'],['rm']);

function controlledDiagnostics(t) {
  const unexpected=[];let accepts=()=>false;
  return {
    record(cause) {
      if(!accepts(cause))unexpected.push(cause);
      t.diagnostic('plugin host diagnostic '+inspect(cause,{depth:null,maxArrayLength:null}));
    },
    async during(accept,operation) {
      const previous=accepts;accepts=accept;
      try{return await operation();}finally{accepts=previous;}
    },
    verify(){assert.deepEqual(unexpected,[],'Plugin success, background and close work must not report an unclassified failure.');},
  };
}

async function diagnosticFixture(t,{onError,...options}={}) {
  const diagnostics=controlledDiagnostics(t);
  const fixture=await pluginFixture(t,{...options,onError:cause=>{diagnostics.record(cause);onError?.(cause);}});
  t.after(async()=>{await fixture.host.close();diagnostics.verify();});
  return Object.assign(fixture,{diagnostics});
}

test('plugin state is private and tolerates a transient Windows replacement failure', async t => {
  const fixture = await pluginFixture(t), source = await fixturePackage(fixture.root);
  const filename = path.join(fixture.host.directory, 'state.json'), rename = fs.rename;
  const windows = process.platform === 'win32';
  let attempts = 0;
  const hook = t.mock.method(filePromises, 'rename', async (temporary, target) => {
    if (target === filename && ++attempts === 1 && windows)
      throw Object.assign(new Error('Controlled file sharing failure.'), { code: 'EBUSY' });
    await rename(temporary, target);
  });
  syncBuiltinESMExports();
  try { await fixture.host.install(source); }
  finally { hook.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(attempts, windows ? 2 : 1);
  if (!windows) assert.equal((await fs.stat(filename)).mode & 0o077, 0);
  assert.equal(JSON.parse(await fs.readFile(filename, 'utf8')).plugins.fixture.enabled, true);
});

test('a verified plugin image keeps its admitted release while uninstall proceeds', async t => {
  const fixture = await pluginFixture(t), source = await fixturePackage(fixture.root), icon = 'icon.png';
  const manifestFile = path.join(source, 'package.json'), manifest = JSON.parse(await fs.readFile(manifestFile));
  manifest.mediamanager.imagePath = icon;
  await fs.writeFile(manifestFile, JSON.stringify(manifest));
  const bytes = Buffer.from('Controlled plugin icon bytes.');
  await fs.writeFile(path.join(source, icon), bytes);
  await fixture.host.install(source);
  const state = JSON.parse(await fs.readFile(path.join(fixture.host.directory, 'state.json')));
  const installed = path.join(fixture.host.directory, 'packages', state.plugins.fixture.package.release, icon);
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const readFile = filePromises.readFile;
  let reads = 0;
  const hook = t.mock.method(filePromises, 'readFile', async (filename, ...args) => {
    if (filename === installed) { reads++; entered.resolve(); await resume.promise; }
    return readFile(filename, ...args);
  });
  syncBuiltinESMExports();
  const deadline = new AbortController();
  const expiry = delay(5000, undefined, { signal: deadline.signal }).then(() => assert.fail('The image held the plugin state queue.'));
  const images = Promise.all([fixture.host.image('fixture'), fixture.host.image('fixture')]);
  let removal;
  try {
    await Promise.race([entered.promise, expiry, images.then(() => assert.fail('The image read did not enter the fixture.'))]);
    removal = fixture.host.uninstall('fixture');
    await Promise.race([removal, expiry]);
    await fs.stat(installed);
    resume.resolve();
    const results = await images;
    assert.deepEqual(results, Array.from({ length: 2 }, () => ({ bytes, contentType: 'image/png' })));
    assert.equal(reads, 1);
    await fixture.host.beginClose();
    await assert.rejects(fs.stat(installed), { code: 'ENOENT' });
  } finally {
    deadline.abort(); resume.resolve();
    await Promise.allSettled([images, removal, expiry]);
    hook.mock.restore(); syncBuiltinESMExports();
  }
});

async function dependencyPackage(root,{id='fixture',label='initial',failure,allSdk=false}={}) {
  const source=await fixturePackage(root,{id,label,failure});
  const manifestFile=path.join(source,'package.json'),manifest=JSON.parse(await fs.readFile(manifestFile,'utf8'));
  manifest.dependencies={'@mediamanager/plugin-sdk':'0.1.0','fast-xml-parser':'5.0.0'};
  await fs.writeFile(manifestFile,JSON.stringify(manifest));
  const sdk=JSON.parse(await fs.readFile(new URL('../../packages/plugin-sdk/package.json',import.meta.url),'utf8'));
  const specifiers=Object.keys(sdk.exports).map(name=>sdk.name+name.slice(1));
  const imports=allSdk?specifiers.map((name,index)=>'import * as sdk'+index+' from '+JSON.stringify(name)+';').join('\n'):'';
  await fs.mkdir(path.join(source,'lib'));
  await fs.writeFile(path.join(source,'lib','dependencies.js'),`import { StorageError } from '@mediamanager/plugin-sdk/storage/errors';
import { XMLParser } from 'fast-xml-parser';
${imports}
export const dependencies=expected=>({
  code:new StorageError('not-found','Controlled dependency consumer').code,
  value:new XMLParser().parse('<Root><Name>retained</Name></Root>').Root.Name,
  ${allSdk?'sdkIdentity:StorageError===expected,imports:['+specifiers.map((name,index)=>'['+JSON.stringify(name)+',typeof sdk'+index+"==='object']").join(',')+'],':''}
});`);
  const entry=path.join(source,'index.js');
  await fs.writeFile(entry,"import { dependencies } from './lib/dependencies.js';\n"+
    (await fs.readFile(entry,'utf8')).replace("  await record('activate');",`  await record('activate');
  await context.register('route',{method:'GET',path:'/Fixture/Dependencies/'+context.id,handle:async()=>dependencies(context.options.StorageError)});`));
  return {source,sdk,specifiers};
}

async function dependencyFiles(hostRoot) {
  const sdk=JSON.parse(await fs.readFile(new URL('../../packages/plugin-sdk/package.json',import.meta.url),'utf8'));
  const filenames=['@mediamanager/plugin-sdk/package.json',...Object.values(sdk.exports).map(entry=>'@mediamanager/plugin-sdk/'+entry),
    'fast-xml-parser/package.json','fast-xml-parser/index.js'].map(relative=>path.join(hostRoot,'node_modules',relative));
  return Promise.all(filenames.map(async filename=>({filename,bytes:await fs.readFile(filename),
    mode:(await fs.stat(filename)).mode&0o777})));
}

async function dependencyFixture(t) {
  const fixture=await pluginFixture(t),{source}=await dependencyPackage(fixture.root);
  await fixture.host.install(source);
  const state=JSON.parse(await fs.readFile(path.join(fixture.host.directory,'state.json'),'utf8'));
  const descriptor=state.plugins.fixture.package,directory=path.join(fixture.host.directory,'packages',descriptor.release);
  const files=await dependencyFiles(fixture.host.directory);
  return {fixture,descriptor,directory,files};
}

const dependencyResult=(fixture,id='fixture')=>fixture.host.entries('route').find(entry=>entry.path==='/Fixture/Dependencies/'+id).handle({});

test('plugins use the complete shared SDK and XML across update, rollback, release collection and restart',async t=>{
  const fixture=await pluginFixture(t,{options:{first:{StorageError},second:{StorageError}}});
  let expected;
  for(const id of ['first','second']){
    const {source,sdk,specifiers}=await dependencyPackage(fixture.root,{id,allSdk:true});
    expected={code:'not-found',value:'retained',sdkIdentity:true,imports:specifiers.map(name=>[name,true])};
    // Source dependencies are not shipped or executed, including below an entry's helper.
    for(const relative of ['node_modules','lib/node_modules']){
      const directory=path.join(source,relative);await fs.mkdir(directory,{recursive:true});
      await fs.writeFile(path.join(directory,'untrusted.js'),"throw new Error('Source dependency must not execute.');\n");
    }
    await fixture.host.install(source);
    assert.deepEqual(await dependencyResult(fixture,id),expected);
    const state=JSON.parse(await fs.readFile(path.join(fixture.host.directory,'state.json'),'utf8'));
    const release=path.join(fixture.host.directory,'packages',state.plugins[id].package.release);
    for(const relative of ['node_modules','lib/node_modules'])await assert.rejects(fs.lstat(path.join(release,relative)),{code:'ENOENT'});
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(fixture.host.directory,'node_modules','@mediamanager','plugin-sdk','package.json'),'utf8')).exports,sdk.exports);
  }
  const files=await dependencyFiles(fixture.host.directory);
  for(const {filename}of files){const metadata=await fs.lstat(filename);assert.equal(metadata.isFile(),true);assert.equal(metadata.isSymbolicLink(),false);}
  await fixture.host.configure('first',{message:'retained configuration'});
  const state=JSON.parse(await fs.readFile(path.join(fixture.host.directory,'state.json'),'utf8'));
  const oldRelease=path.join(fixture.host.directory,'packages',state.plugins.first.package.release);
  const failed=await dependencyPackage(fixture.root,{id:'first',failure:'activate',allSdk:true});
  await assert.rejects(fixture.host.update('first',failed.source),/Controlled activation failure/);
  assert.equal(fixture.host.get('first').configuration.message,'retained configuration');
  for(const id of ['first','second'])assert.deepEqual(await dependencyResult(fixture,id),expected);
  const replacement=await dependencyPackage(fixture.root,{id:'first',label:'replacement',allSdk:true});
  await fixture.host.update('first',replacement.source);
  await assert.rejects(fs.stat(oldRelease),{code:'ENOENT'});
  for(const id of ['first','second'])assert.deepEqual(await dependencyResult(fixture,id),expected);
  await fixture.host.uninstall('first');await fixture.reopen();
  assert.equal(fixture.host.get('first').status,'uninstalled');assert.equal(fixture.host.get('second').status,'active');
  assert.equal(fixture.host.get('first').configuration.message,'retained configuration');
  assert.deepEqual(await dependencyResult(fixture,'second'),expected);
  for(const {filename,bytes}of files)assert.deepEqual(await fs.readFile(filename),bytes);
});

test('installed release and intermediate dependency shadows fail before activation and remain untouched',async t=>{
  const {fixture,descriptor,directory,files}=await dependencyFixture(t);
  await fixture.host.configure('fixture',{message:'retained configuration'});
  const marker=path.join(fixture.root,'shadow-executed'),events=path.join(fixture.host.directory,'data','fixture','events.txt');
  const shadows=[path.join(directory,'node_modules'),path.join(directory,'lib','node_modules'),path.join(directory,'NODE_MODULES'),
    path.join(fixture.host.directory,'packages','node_modules'),path.join(fixture.host.directory,'packages','Node_Modules')];
  for(const shadow of shadows){
    await fixture.host.close();const before=await fs.readFile(events);
    const sdk=path.join(shadow,'@mediamanager','plugin-sdk');await fs.mkdir(sdk,{recursive:true});
    const manifest=Buffer.from(JSON.stringify({name:'@mediamanager/plugin-sdk',type:'module',exports:{'./storage/errors':'./errors.js'}}));
    const code=Buffer.from('import fs from "node:fs/promises";await fs.writeFile('+JSON.stringify(marker)+',"executed");export class StorageError {}\n');
    await fs.writeFile(path.join(sdk,'package.json'),manifest);await fs.writeFile(path.join(sdk,'errors.js'),code);
    try{
      await assert.rejects(verifyRelease(fixture.host.directory,descriptor),/dependency shadow directories/);
      await fixture.reopen();assert.equal(fixture.host.get('fixture').status,'failed');
      assert.equal(fixture.host.get('fixture').configuration.message,'retained configuration');
      assert.deepEqual(await fs.readFile(events),before);await assert.rejects(fs.lstat(marker),{code:'ENOENT'});
      assert.deepEqual(await fs.readFile(path.join(sdk,'package.json')),manifest);assert.deepEqual(await fs.readFile(path.join(sdk,'errors.js')),code);
      for(const {filename,bytes}of files)assert.deepEqual(await fs.readFile(filename),bytes);
    }finally{await fs.rm(shadow,{recursive:true,force:true});}
    await fixture.reopen();assert.equal(fixture.host.get('fixture').status,'active');
    assert.deepEqual(await dependencyResult(fixture),{code:'not-found',value:'retained'});
  }
});

test('matching read-only generated dependencies remain usable across a real plugin restart',async t=>{
  const {fixture,files}=await dependencyFixture(t);
  await fixture.host.configure('fixture',{message:'retained configuration'});
  try{
    for(const {filename}of files)await fs.chmod(filename,0o444);
    await fixture.reopen();
    assert.equal(fixture.host.get('fixture').status,'active');
    assert.equal(fixture.host.get('fixture').configuration.message,'retained configuration');
    assert.deepEqual(await dependencyResult(fixture),{code:'not-found',value:'retained'});
    for(const {filename,bytes}of files)assert.deepEqual(await fs.readFile(filename),bytes);
  }finally{for(const {filename,mode}of files)await fs.chmod(filename,mode);}
});

test('changed and missing generated dependencies are rebuilt from the current SDK before plugin restart',async t=>{
  const {fixture,descriptor,directory,files}=await dependencyFixture(t);
  await fixture.host.close();
  for(const {filename,bytes}of files){
    const changed=Buffer.from(bytes);changed[0]^=1;
    await fs.writeFile(filename,changed);
    assert.equal((await fs.readFile(filename)).length,bytes.length,'The actual changed input retains its original length.');
  }
  assert.equal(await verifyRelease(fixture.host.directory,descriptor),directory);
  for(const {filename,bytes}of files)assert.deepEqual(await fs.readFile(filename),bytes);
  for(const {filename}of files)await fs.unlink(filename);
  assert.equal(await verifyRelease(fixture.host.directory,descriptor),directory);
  for(const {filename,bytes}of files)assert.deepEqual(await fs.readFile(filename),bytes);
  await fixture.reopen();assert.equal(fixture.host.get('fixture').status,'active');
  assert.deepEqual(await dependencyResult(fixture),{code:'not-found',value:'retained'});
});

test('generated dependencies reject linked parents and nonregular targets without modifying the linked bytes',async t=>{
  const {fixture,descriptor,files}=await dependencyFixture(t);
  await fixture.host.close();
  const sdk=path.join(fixture.host.directory,'node_modules','@mediamanager','plugin-sdk'),held=path.join(fixture.root,'held-sdk');
  await fs.rename(sdk,held);let linked=false;
  try{
    await fs.symlink(held,sdk,process.platform==='win32'?'junction':'dir');linked=true;
    await assert.rejects(verifyRelease(fixture.host.directory,descriptor),/Plugin directories must be physical directories/);
    for(const {filename,bytes}of files.filter(file=>file.filename.startsWith(sdk+path.sep)))
      assert.deepEqual(await fs.readFile(path.join(held,path.relative(sdk,filename))),bytes);
  }finally{if(linked)await fs.rm(sdk,{recursive:true});await fs.rename(held,sdk);}
  const target=files[0].filename;
  await fs.unlink(target);await fs.mkdir(target);
  try{
    await assert.rejects(verifyRelease(fixture.host.directory,descriptor),/Generated plugin dependencies must be ordinary files/);
    assert.equal((await fs.stat(target)).isDirectory(),true);
  }finally{await fs.rmdir(target);}
  await fixture.reopen();assert.equal(fixture.host.get('fixture').status,'active');
  for(const {filename,bytes}of files)assert.deepEqual(await fs.readFile(filename),bytes);
  assert.deepEqual(await dependencyResult(fixture),{code:'not-found',value:'retained'});
});

test('third-party packages install, configure, stop, resume, update bytes, retain data, uninstall and restart', async t=>{
  const fixture=await pluginFixture(t),source=await fixturePackage(fixture.root,{frozen:true});
  const initial=await fixture.host.install(source);assert.equal(initial.status,'active');assert.equal(initial.version,'0.1.0');
  assert.equal((await fixture.host.configure('fixture',{message:'configured'})).configuration.message,'configured');
  let provider=fixture.host.entries('metadata')[0].providers[0];
  assert.equal((await provider.getMetadata({Type:'Movie'})).Item.Name,'configured');
  await fixture.host.setEnabled('fixture',false);assert.deepEqual(fixture.host.entries('metadata'),[]);
  assert.throws(()=>provider.getMetadata({Type:'Movie'}),{status:503});
  await fixture.reopen();assert.equal(fixture.host.get('fixture').status,'disabled');
  await fixture.host.setEnabled('fixture',true);
  const replacement=await fixturePackage(fixture.root,{label:'replacement'});
  const updated=await fixture.host.update('fixture',replacement);assert.notEqual(updated.digest,initial.digest);
  assert.equal(updated.version,initial.version);assert.equal(updated.configuration.message,'configured');
  assert.equal((await fixture.host.entries('route')[0].handle({})).label,'replacement');
  const data=path.join(fixture.host.directory,'data','fixture','events.txt');
  const cacheMarker=path.join(fixture.host.directory,'cache','fixture','cache-removal-marker');
  await fs.writeFile(cacheMarker,'discard this cached value');
  const before=await fs.readFile(data,'utf8');await fixture.host.clearCache('fixture');
  await assert.rejects(fs.stat(cacheMarker),{code:'ENOENT'});
  assert.ok((await fs.readFile(data,'utf8')).startsWith(before));
  await fixture.host.uninstall('fixture');assert.equal(fixture.host.get('fixture').status,'uninstalled');
  await fixture.reopen();assert.equal(fixture.host.get('fixture').installed,false);
  assert.equal(fixture.host.get('fixture').configuration.message,'configured');
  await fixture.host.install(source);await fixture.host.setEnabled('fixture',true);
  assert.equal((await fixture.host.entries('metadata')[0].providers[0].getMetadata({Type:'Movie'})).Item.Name,'configured');
  assert.ok((await fs.readFile(data,'utf8')).includes('close replacement'));
});

test('configuration and update failures recover the active package and persisted configuration',async t=>{
  const fixture=await pluginFixture(t);await fixture.host.connect({});
  await fixture.host.install(await fixturePackage(fixture.root));await fixture.host.configure('fixture',{message:'retained'});
  const before=fixture.host.get('fixture');
  await assert.rejects(fixture.host.configure('fixture',{unknown:true}),/Invalid fixture/);
  for(const failure of ['activate','connect']){
    await assert.rejects(fixture.host.update('fixture',await fixturePackage(fixture.root,{label:failure,failure})),/Controlled/);
    assert.equal(fixture.host.get('fixture').digest,before.digest);
    assert.equal((await fixture.host.entries('metadata')[0].providers[0].getMetadata({Type:'Movie'})).Item.Name,'retained');
  }
  await fixture.reopen();assert.equal(fixture.host.get('fixture').digest,before.digest);
  const state=JSON.parse(await fs.readFile(path.join(fixture.host.directory,'state.json')));
  assert.deepEqual((await fs.readdir(path.join(fixture.host.directory,'packages'))),[state.plugins.fixture.package.release]);
  assert.match(await fs.readFile(path.join(fixture.host.directory,'data','fixture','events.txt'),'utf8'),/close activate[\s\S]*close connect/);
});

test('disable aborts admitted work, drains it, closes resources and excludes future work',async t=>{
  const fixture=await pluginFixture(t);await fixture.host.install(await fixturePackage(fixture.root));
  await fixture.host.configure('fixture',{wait:true});
  const work=fixture.host.entries('metadata')[0].providers[0].getMetadata({Type:'Movie'});
  const rejected=assert.rejects(work,{name:'AbortError'});
  await fixture.host.setEnabled('fixture',false);await rejected;
  assert.deepEqual(fixture.host.entries('metadata'),[]);
  assert.match(await fs.readFile(path.join(fixture.host.directory,'data','fixture','events.txt'),'utf8'),/close initial\n$/);
});

test('disable closes resources acquired by already admitted work after shutdown begins',async t=>{
  const ready=Promise.withResolvers(),closed=Promise.withResolvers();
  const fixture=await pluginFixture(t,{options:{fixture:{ready:ready.promise,closed}}}),source=await fixturePackage(fixture.root);
  const entry=path.join(source,'index.js');
  await fs.writeFile(entry,(await fs.readFile(entry,'utf8')).replace("  await record('activate');",
    `  context.run(async()=>{await context.options.ready;context.own(async()=>{await fs.writeFile(path.join(context.dataPath,'late-resource-closed'),'closed');context.options.closed.resolve();});await context.options.closed.promise;});\n  await record('activate');`));
  await fixture.host.install(source);
  let finished=false;const closing=fixture.host.setEnabled('fixture',false).then(()=>{finished=true;});
  await new Promise(resolve=>setImmediate(resolve));assert.equal(finished,false);
  ready.resolve();await closing;
  assert.equal(await fs.readFile(path.join(fixture.host.directory,'data','fixture','late-resource-closed'),'utf8'),'closed');
});

test('disable returns paused and unconsumed extension iterators and aborts pending iterations',async t=>{
  const fixture=await pluginFixture(t),source=await fixturePackage(fixture.root),entry=path.join(source,'index.js');
  await fs.writeFile(entry,(await fs.readFile(entry,'utf8')).replace("  await record('activate');",
    `  await record('activate');\n  await context.register('similar',{name:'Controlled references',itemTypes:['Movie'],async *getReferences(item,_query,signal){
      await record('iterator-start');try{
        if(item.wait)await new Promise((resolve,reject)=>{if(signal.aborted)reject(signal.reason);else signal.addEventListener('abort',()=>reject(signal.reason),{once:true});});
        yield {ProviderName:'Fixture',ProviderId:'first'};signal.throwIfAborted();yield {ProviderName:'Fixture',ProviderId:'second'};
      }finally{await record('iterator-close');}
    }});`));
  await fixture.host.install(source);
  const provider=fixture.host.entries('similar')[0],unused=provider.getReferences({},{}),paused=provider.getReferences({},{});
  assert.equal((await paused.next()).value.ProviderId,'first');
  const pending=provider.getReferences({wait:true},{}),iteration=pending.next(),rejected=assert.rejects(iteration,{name:'AbortError'});
  await new Promise(resolve=>setImmediate(resolve));
  await fixture.host.setEnabled('fixture',false);await rejected;
  await assert.rejects(unused.next(),{status:503});await assert.rejects(paused.next(),{status:503});
  const events=await fs.readFile(path.join(fixture.host.directory,'data','fixture','events.txt'),'utf8');
  assert.equal(events.match(/iterator-start/g)?.length,2);assert.equal(events.match(/iterator-close/g)?.length,2);
});

test('disable closes idle and late prepared saves once and rejects their subsequent application',async t=>{
  const ready=Promise.withResolvers(),fixture=await pluginFixture(t,{options:{fixture:{ready:ready.promise}}});
  const source=await fixturePackage(fixture.root),entry=path.join(source,'index.js');
  await fs.writeFile(entry,(await fs.readFile(entry,'utf8')).replace("  await context.register('metadata',",
    `  provider.prepareSave=async item=>{if(item.wait)await context.options.ready;return {apply:()=>record('prepared-apply'),close:()=>record('prepared-close')};};\n  await context.register('metadata',`));
  await fixture.host.install(source);
  const provider=fixture.host.entries('metadata')[0].providers[0],idle=await provider.prepareSave({}),late=provider.prepareSave({wait:true});
  const closing=fixture.host.setEnabled('fixture',false);
  await new Promise(resolve=>setImmediate(resolve));ready.resolve();
  const prepared=await late;await closing;
  assert.throws(()=>idle.apply(),{status:503});assert.throws(()=>prepared.apply(),{status:503});
  await idle.close();await prepared.close();
  const events=await fs.readFile(path.join(fixture.host.directory,'data','fixture','events.txt'),'utf8');
  assert.equal(events.match(/prepared-close/g)?.length,2);assert.doesNotMatch(events,/prepared-apply/);
});

test('a failed state commit restores the prior active release and survives restart',async t=>{
  const fixture=await pluginFixture(t);await fixture.host.install(await fixturePackage(fixture.root));
  await fixture.host.configure('fixture',{message:'retained'});
  const before=fixture.host.get('fixture'),source=await fixturePackage(fixture.root,{label:'replacement'});
  const state=path.join(fixture.host.directory,'state.json'),saved=path.join(fixture.host.directory,'saved-state.json');
  await fs.rename(state,saved);await fs.mkdir(state);
  try{
    await assert.rejects(fixture.host.update('fixture',source),cause=>['EPERM','EISDIR','EACCES','ENOTEMPTY'].includes(cause.code));
    assert.equal(fixture.host.get('fixture').status,'active');assert.equal(fixture.host.get('fixture').digest,before.digest);
    assert.equal((await fixture.host.entries('route')[0].handle({})).label,'initial');
    assert.equal(fixture.host.get('fixture').configuration.message,'retained');
  }finally{await fs.rmdir(state);await fs.rename(saved,state);}
  await fixture.reopen();assert.equal(fixture.host.get('fixture').digest,before.digest);
  assert.equal(fixture.host.get('fixture').configuration.message,'retained');
});

test('package cleanup failure preserves successful updates and startup and retries abandoned releases',async t=>{
  const options={},fixture=await diagnosticFixture(t,{options:{fixture:options}});
  await fixture.host.install(await fixturePackage(fixture.root));
  const before=fixture.host.get('fixture'),source=await fixturePackage(fixture.root,{label:'replacement'}),entry=path.join(source,'index.js');
  await fs.writeFile(entry,(await fs.readFile(entry,'utf8')).replace("  await fs.writeFile(path.join(context.cachePath,'entry'),label);",
    "  await fs.writeFile(path.join(context.cachePath,'entry'),label);await context.options.afterActivate?.();"));
  const packages=path.join(fixture.host.directory,'packages'),backup=path.join(fixture.host.directory,'held-packages');
  const block=async()=>{await fs.rename(packages,backup);await fs.writeFile(packages,'Controlled collection failure');};
  const restore=async()=>{await fs.unlink(packages);await fs.rename(backup,packages);};
  options.afterActivate=block;let updated;
  try{
    updated=await fixture.diagnostics.during(packageCleanupFailure(packages),()=>fixture.host.update('fixture',source));
    assert.equal(updated.status,'active');assert.notEqual(updated.digest,before.digest);
    assert.equal((await fixture.host.entries('route')[0].handle({})).label,'replacement');
    const state=JSON.parse(await fs.readFile(path.join(fixture.host.directory,'state.json')));
    assert.equal(state.plugins.fixture.package.digest,updated.digest);
  }finally{await restore();}
  assert.equal((await fs.readdir(packages)).length,2);
  try{
    await fixture.diagnostics.during(packageCleanupFailure(packages),()=>fixture.reopen());
    assert.equal(fixture.host.get('fixture').status,'active');assert.equal(fixture.host.get('fixture').digest,updated.digest);
  }finally{await restore();delete options.afterActivate;}
  await fixture.reopen();
  const state=JSON.parse(await fs.readFile(path.join(fixture.host.directory,'state.json')));
  assert.deepEqual(await fs.readdir(packages),[state.plugins.fixture.package.release]);
  assert.equal(fixture.host.get('fixture').digest,updated.digest);
});

test('package cleanup failure does not replace the original rejected update',async t=>{
  const fixture=await diagnosticFixture(t);
  await fixture.host.install(await fixturePackage(fixture.root));
  const before=fixture.host.get('fixture'),source=await fixturePackage(fixture.root,{label:'invalid'}),entry=path.join(source,'index.js');
  const packages=path.join(fixture.host.directory,'packages'),backup=path.join(fixture.host.directory,'held-packages');
  await fs.writeFile(entry,(await fs.readFile(entry,'utf8')).replace('export function validateConfiguration(configuration) {',
    `export async function validateConfiguration(configuration) {await fs.rename(${JSON.stringify(packages)},${JSON.stringify(backup)});await fs.writeFile(${JSON.stringify(packages)},'Controlled collection failure');throw new Error('Controlled validation failure.');`));
  try{
    await assert.rejects(fixture.diagnostics.during(packageCleanupFailure(packages),()=>fixture.host.update('fixture',source)),
      {message:'Controlled validation failure.'});
    assert.equal(fixture.host.get('fixture').status,'active');assert.equal(fixture.host.get('fixture').digest,before.digest);
  }finally{await fs.unlink(packages);await fs.rename(backup,packages);}
  await fixture.reopen();assert.equal(fixture.host.get('fixture').digest,before.digest);
  assert.equal((await fs.readdir(packages)).length,1);
});

test('journal cleanup failure preserves a committed update and restart without discarding the obstruction',async t=>{
  const options={},fixture=await diagnosticFixture(t,{options:{fixture:options},onError:()=>{throw new Error('Controlled diagnostic failure.');}});
  await fixture.host.install(await fixturePackage(fixture.root));
  const before=fixture.host.get('fixture'),source=await fixturePackage(fixture.root,{label:'replacement'}),entry=path.join(source,'index.js');
  await fs.writeFile(entry,(await fs.readFile(entry,'utf8')).replace("  await fs.writeFile(path.join(context.cachePath,'entry'),label);",
    "  await fs.writeFile(path.join(context.cachePath,'entry'),label);await context.options.afterActivate?.();"));
  const journal=path.join(fixture.host.directory,'transaction.json'),held=path.join(fixture.host.directory,'held-journal.json');
  let blocked=false,updated;
  options.afterActivate=async()=>{await fs.rename(journal,held);await fs.mkdir(journal);blocked=true;};
  try{
    updated=await fixture.diagnostics.during(journalCleanupFailure(journal),()=>fixture.host.update('fixture',source));delete options.afterActivate;
    assert.equal(updated.status,'active');assert.notEqual(updated.digest,before.digest);
    assert.equal((await fixture.host.entries('route')[0].handle({})).label,'replacement');
    assert.equal(JSON.parse(await fs.readFile(path.join(fixture.host.directory,'state.json'))).plugins.fixture.package.digest,updated.digest);
    await fixture.diagnostics.during(journalCleanupFailure(journal),()=>fixture.reopen());
    assert.equal(fixture.host.get('fixture').digest,updated.digest);assert.equal(fixture.host.get('fixture').status,'active');
    assert.equal((await fs.stat(journal)).isDirectory(),true);
    await assert.rejects(fixture.host.configure('fixture',{message:'blocked'}),cause=>['EPERM','EISDIR','EACCES','ENOTEMPTY'].includes(cause.code));
    assert.equal(fixture.host.get('fixture').status,'active');assert.deepEqual(fixture.host.get('fixture').configuration,{});
  }finally{delete options.afterActivate;if(blocked){await fs.rmdir(journal);await fs.rename(held,journal);}}
  await fixture.reopen();assert.equal(fixture.host.get('fixture').digest,updated.digest);
  await assert.rejects(fs.stat(journal),{code:'ENOENT'});
});

test('journal cleanup failure retains the original activation error and the recovered release',async t=>{
  const options={},fixture=await diagnosticFixture(t,{options:{fixture:options}});
  await fixture.host.install(await fixturePackage(fixture.root));const before=fixture.host.get('fixture');
  const source=await fixturePackage(fixture.root,{failure:'activate'}),entry=path.join(source,'index.js');
  await fs.writeFile(entry,(await fs.readFile(entry,'utf8')).replace('throw new Error("Controlled activation failure.");',
    'await context.options.beforeFailure();throw new Error("Controlled activation failure.");'));
  const journal=path.join(fixture.host.directory,'transaction.json'),held=path.join(fixture.host.directory,'held-journal.json');let blocked=false;
  options.beforeFailure=async()=>{await fs.rename(journal,held);await fs.mkdir(journal);blocked=true;};
  try{
    await assert.rejects(fixture.diagnostics.during(journalCleanupFailure(journal),()=>fixture.host.update('fixture',source)),
      {message:'Controlled activation failure.'});
    assert.equal(fixture.host.get('fixture').status,'active');assert.equal(fixture.host.get('fixture').digest,before.digest);
    assert.equal((await fixture.host.entries('route')[0].handle({})).label,'initial');
  }finally{if(blocked){await fs.rmdir(journal);await fs.rename(held,journal);}}
  await fixture.reopen();assert.equal(fixture.host.get('fixture').digest,before.digest);
});

test('an obstructed preparation journal cannot hide corrupt committed state',async t=>{
  const fixture=await diagnosticFixture(t),directory=fixture.host.directory;
  const state=path.join(directory,'state.json'),journal=path.join(directory,'transaction.json'),before=await fs.readFile(state);
  await fixture.host.close();await fs.writeFile(state,JSON.stringify({generation:'controlled',plugins:[]}));await fs.mkdir(journal);
  try{
    await assert.rejects(PluginHost.open({directory,preinstalled:false,onError:fixture.diagnostics.record}),/Invalid plugin state/);
    assert.equal((await fs.stat(journal)).isDirectory(),true);fixture.diagnostics.verify();
  }finally{await fs.rmdir(journal);await fs.writeFile(state,before);}
  await fixture.reopen();
});

test('old disposer failure rolls back an update and still closes other owned resources',async t=>{
  const options={failClose:false},fixture=await pluginFixture(t,{options:{fixture:options}}),source=await fixturePackage(fixture.root);
  const entry=path.join(source,'index.js');
  await fs.writeFile(entry,(await fs.readFile(entry,'utf8')).replace("  await record('activate');",
    `  context.own(()=>{if(context.options.failClose)throw new Error('Controlled disposer failure.');});\n  await record('activate');`));
  await fixture.host.install(source);const before=fixture.host.get('fixture');options.failClose=true;
  try{
    await assert.rejects(fixture.host.update('fixture',await fixturePackage(fixture.root,{label:'replacement'})),/Plugin shutdown failed/);
    assert.equal(fixture.host.get('fixture').status,'active');assert.equal(fixture.host.get('fixture').digest,before.digest);
    assert.match(await fs.readFile(path.join(fixture.host.directory,'data','fixture','events.txt'),'utf8'),/close initial/);
  }finally{options.failClose=false;}
  await fixture.reopen();assert.equal(fixture.host.get('fixture').digest,before.digest);
});

test('interrupted diagnostic records cannot block restart or bypass the active OS owner',async t=>{
  const fixture=await pluginFixture(t),directory=fixture.host.directory,lock=path.join(directory,'host.lock');
  for(const contents of ['', '{"pid":']){
    await fixture.host.close();await fs.writeFile(lock,contents);
    await fixture.reopen();
    const owner=JSON.parse(await fs.readFile(lock,'utf8'));assert.equal(owner.pid,process.pid);assert.equal(typeof owner.token,'string');
    assert.equal((await fs.readdir(directory)).some(name=>/^host\.lock\..*\.tmp$/u.test(name)),false);
    await fs.writeFile(lock,contents);
    await assert.rejects(PluginHost.open({directory,preinstalled:false}),{status:409});
    assert.equal(await fs.readFile(lock,'utf8'),contents);
  }
});

test('cache restart failure remains observable and recovers without losing plugin data',async t=>{
  const fixture=await pluginFixture(t),source=await fixturePackage(fixture.root);
  await fs.appendFile(path.join(source,'index.js'),`\nexport const cacheRestartFixture=true;\n`);
  const entry=path.join(source,'index.js');
  await fs.writeFile(entry,(await fs.readFile(entry,'utf8')).replace('  const label=',
    `  if(await fs.stat(path.join(context.dataPath,'fail-restart')).then(()=>true,()=>false))throw new Error('Controlled cache restart failure.');\n  const label=`));
  await fixture.host.install(source);const before=fixture.host.get('fixture');
  const marker=path.join(fixture.host.directory,'data','fixture','fail-restart');await fs.writeFile(marker,'retained');
  const observed=[];fixture.host.subscribe(value=>observed.push(value.status));
  await assert.rejects(fixture.host.clearCache('fixture'),/Controlled cache restart failure/);
  assert.equal(fixture.host.get('fixture').status,'failed');assert.equal(fixture.host.get('fixture').digest,before.digest);
  assert.equal(await fs.readFile(marker,'utf8'),'retained');assert.deepEqual(observed,['failed']);
  await fs.unlink(marker);await fixture.host.clearCache('fixture');
  assert.equal(fixture.host.get('fixture').status,'active');assert.deepEqual(observed,['failed','active']);
  await fixture.reopen();assert.equal(fixture.host.get('fixture').status,'active');
});

test('package identity, corruption, exclusive ownership and unknown persisted data fail without data loss',async t=>{
  const fixture=await pluginFixture(t);await fixture.host.install(await fixturePackage(fixture.root));
  await assert.rejects(PluginHost.open({directory:fixture.host.directory,preinstalled:false}),{status:409});
  await assert.rejects(fixture.host.update('fixture',await fixturePackage(fixture.root,{id:'different'})),{status:409});
  await fixture.host.configure('fixture',{message:'preserved'});
  const directory=fixture.host.directory;await fixture.host.close();
  const state=JSON.parse(await fs.readFile(path.join(directory,'state.json')));
  await fs.appendFile(path.join(directory,'packages',state.plugins.fixture.package.release,'index.js'),'\n// corrupt');
  await fixture.reopen();assert.equal(fixture.host.get('fixture').status,'failed');
  assert.equal(fixture.host.get('fixture').configuration.message,'preserved');
  await fixture.host.setEnabled('fixture',false);assert.equal(fixture.host.get('fixture').status,'disabled');
  await fixture.host.uninstall('fixture');
  assert.ok((await fs.readFile(path.join(directory,'data','fixture','events.txt'),'utf8')).length);
});

for(const failure of ['missing directory','damaged package'])test(`installed releases recover with a ${failure} in preinstalled sources`,async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'plugin-bundle-recovery-'));
  const directory=path.join(root,'host'),preinstalled=path.join(root,'bundled'),diagnostics=controlledDiagnostics(t);
  let host;
  t.after(async()=>{try{await host?.close();diagnostics.verify();}finally{await fs.rm(root,{recursive:true,force:true});}});
  await fs.mkdir(preinstalled);
  const source=await fixturePackage(preinstalled,{id:'fixture'});
  await fixturePackage(preinstalled,{id:'retained'});
  await fixturePackage(preinstalled,{id:'removed'});
  const open=()=>PluginHost.open({directory,preinstalled,onError:diagnostics.record});
  host=await open();
  await host.configure('fixture',{message:'persistent configuration'});
  await host.uninstall('removed');
  const before=host.get('fixture');
  await host.close();
  let accepts;
  if(failure==='missing directory') {
    await fs.rename(preinstalled,path.join(root,'unavailable-bundled'));
    accepts=cause=>filesystemFailure(cause,preinstalled,['ENOENT'],['scandir']);
  } else {
    const filename=path.join(source,'package.json'),corrupted=Buffer.from('{');
    await fs.writeFile(filename,corrupted);
    const bytes=await fs.readFile(filename);assert.deepEqual(bytes,corrupted);
    let rejected;
    try{JSON.parse(bytes.toString('utf8'));}catch(cause){rejected=cause;}
    assert.ok(rejected,'The actual corrupted manifest input must be rejected.');
    const expected=failureValue(rejected);
    accepts=cause=>isDeepStrictEqual(failureValue(cause),expected);
  }
  host=await diagnostics.during(accepts,open);
  assert.equal(host.get('fixture').status,'active');
  assert.equal(host.get('fixture').digest,before.digest);
  assert.equal(host.get('fixture').configuration.message,'persistent configuration');
  assert.equal((await host.entries('metadata').find(value=>value.id==='fixture').providers[0].getMetadata({Type:'Movie'})).Item.Name,'persistent configuration');
  assert.equal(host.get('retained').status,'active');
  assert.equal(host.get('removed').status,'uninstalled');
  await host.close();
  if(failure==='missing directory') {
    await fs.rename(path.join(root,'unavailable-bundled'),preinstalled);
    host=await open();
  } else {
    assert.deepEqual(await fs.readFile(path.join(source,'package.json')),Buffer.from('{'));
    host=await diagnostics.during(accepts,open);
  }
  assert.equal(host.get('removed').status,'uninstalled');
});

test('a real interrupted update restores the last committed package after process restart',async t=>{
  const fixture=await pluginFixture(t);await fixture.host.install(await fixturePackage(fixture.root));
  const directory=fixture.host.directory,before=fixture.host.get('fixture'),source=await fixturePackage(fixture.root,{label:'interrupted',wait:true});
  await fixture.host.close();
  const code=`import {PluginHost} from ${JSON.stringify(new URL('../../src/plugins/host.js',import.meta.url).href)};const h=await PluginHost.open({directory:${JSON.stringify(directory)},preinstalled:false});await h.update('fixture',${JSON.stringify(source)});`;
  const child=spawn(process.execPath,['--input-type=module','-e',code],{windowsHide:true,stdio:['ignore','ignore','pipe']});
  let stderr='';child.stderr.on('data',chunk=>stderr+=chunk);t.after(()=>{if(child.exitCode===null)child.kill();});
  const prepared=path.join(directory,'data','fixture','prepared');
  const limit=Date.now()+10000;let ready=false;
  while(Date.now()<limit){if(child.exitCode!==null)throw new Error('Interrupted-update child failed: '+stderr);
    try{ready=(await fs.readFile(prepared,'utf8'))==='interrupted';}catch(error){if(error.code!=='ENOENT')throw error;}
    if(ready)break;await new Promise(resolve=>setTimeout(resolve,20));}
  assert.equal(ready,true);const exited=once(child,'exit');child.kill();await exited;
  await fixture.reopen();assert.equal(fixture.host.get('fixture').status,'active');assert.equal(fixture.host.get('fixture').digest,before.digest);
  assert.equal((await fixture.host.entries('route')[0].handle({})).label,'initial');
  await assert.rejects(fs.stat(path.join(directory,'transaction.json')),{code:'ENOENT'});
});

test('multilingual package digests survive locale changes and migrate only verified old releases', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-locales-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = await fixturePackage(root), directory = path.join(root, 'host');
  await fs.mkdir(path.join(source, 'labels'));
  for (const file of ['ä.txt', 'z.txt', 'labels/ä.txt', 'labels/z.txt']) await fs.writeFile(path.join(source, file), file);
  const module = new URL('../../src/plugins/host.js', import.meta.url).href;
  const script = `import { PluginHost } from ${JSON.stringify(module)};
    const host = await PluginHost.open({ directory: process.argv[1], preinstalled: false });
    try {
      const result = process.argv[2] ? await host.install(process.argv[2]) : host.get('fixture');
      console.log(JSON.stringify({ locale: Intl.Collator().resolvedOptions().locale, status: result.status, digest: result.digest, error: result.error }));
    } finally { await host.close(); }`;
  const open = async (locale, install = false) => {
    const child = spawn(process.execPath, ['--input-type=module', '--eval', script, directory, ...(install ? [source] : [])],
      { env: { ...process.env, LANG: locale, LC_ALL: locale }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const [[code], stdout, stderr] = await Promise.all([once(child, 'close'), text(child.stdout), text(child.stderr)]);
    assert.equal(code, 0, stderr);
    return JSON.parse(stdout);
  };
  const installed = await open('en_US.UTF-8', true), cold = await open('sv_SE.UTF-8');
  assert.equal(installed.status, 'active'); assert.equal(cold.status, 'active'); assert.equal(cold.digest, installed.digest);
  if (process.platform === 'linux') {
    assert.match(installed.locale, /^en\b/u); assert.match(cold.locale, /^sv\b/u);
  }
  // Produce the unversioned inventory independently, using the original per-directory order.
  const hash = createHash('sha256');
  const visit = async relative => {
    const entries = await fs.readdir(path.join(source, relative), { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, 'en-US'))) {
      const name = path.posix.join(relative, entry.name);
      if (entry.isDirectory()) await visit(name);
      else hash.update(name).update('\0').update(await fs.readFile(path.join(source, name))).update('\0');
    }
  };
  await visit('');
  const stateFile = path.join(directory, 'state.json'), legacy = JSON.parse(await fs.readFile(stateFile));
  const descriptor = legacy.plugins.fixture.package;
  delete descriptor.digestVersion; descriptor.digest = hash.digest('hex');
  assert.notEqual(descriptor.digest, installed.digest);
  const disabledLegacy = structuredClone(legacy);
  disabledLegacy.plugins.fixture.enabled = false;
  await fs.writeFile(stateFile, JSON.stringify(disabledLegacy));
  const snapshotErrors = [];
  const snapshot = await PluginHost.open({ snapshotOf: directory, preinstalled: false, onError: error => snapshotErrors.push(error) });
  try {
    assert.equal(snapshot.get('fixture').status, 'disabled');
    assert.equal(snapshot.get('fixture').error, null);
    assert.deepEqual(snapshotErrors, []);
    assert.deepEqual(JSON.parse(await fs.readFile(stateFile)), disabledLegacy);
  } finally { await snapshot.close(); }
  await fs.writeFile(stateFile, JSON.stringify(legacy));
  const migrated = await open('sv_SE.UTF-8'), reopened = await open('en_US.UTF-8');
  for (const result of [migrated, reopened]) { assert.equal(result.status, 'active'); assert.equal(result.digest, installed.digest); }
  const saved = JSON.parse(await fs.readFile(stateFile)).plugins.fixture.package;
  assert.equal(saved.digestVersion, 2); assert.equal(saved.digest, installed.digest); assert.equal(saved.release, descriptor.release);
  await fs.writeFile(stateFile, JSON.stringify(legacy));
  await fs.writeFile(path.join(directory, 'packages', descriptor.release, 'labels', 'ä.txt'), 'changed bytes');
  const damaged = await open('sv_SE.UTF-8');
  assert.equal(damaged.status, 'failed'); assert.match(damaged.error, /integrity check failed/u);
  assert.deepEqual(JSON.parse(await fs.readFile(stateFile)).plugins.fixture.package, descriptor);
  t.diagnostic(JSON.stringify({ installed, cold, migrated, reopened, damaged }));
});
