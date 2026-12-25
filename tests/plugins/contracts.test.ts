import { fixtureValue } from '../helpers/required-fixture.ts';

import type { ObservationVariants } from '../helpers/observation-variants.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import {parse} from 'acorn';
import {StorageRegistry} from '../../src/storage/registry.js';
import {createConfiguredStorage, validateStorageConfiguration} from '../../src/storage-bootstrap.js';
import {PluginHost} from '../../src/plugins/host.js';
import {pluginFixture} from './fixture.ts';

const sourceFiles=async (directory: string)=>{
 const files: Array<string>=[];for(const entry of await fs.readdir(directory,{withFileTypes:true})){
  const name=path.join(directory,entry.name);if(entry.isDirectory())files.push(...await sourceFiles(name));else if(name.endsWith('.js'))files.push(name);
 }return files;
};
test('core imports no concrete official plugin and managed content has no native filesystem fallback',async()=>{
 const packages=new Set((await fs.readdir('plugins',{withFileTypes:true})).filter(entry=>entry.isDirectory()).map(entry=>entry.name));
 assert.ok(packages.size);
 for(const name of packages)assert.doesNotMatch(name,/-official$/u);
 const resources=new Set(['src/library/external-urls.js','src/library/media-streams.js','src/library/user-view-labels.js',
  'src/library/live-tv-timers-service.js','src/images/jpeg-codec/worker.js']);
 for(const filename of await sourceFiles('src')){
  const name=filename.replaceAll('\\','/'),source=await fs.readFile(filename,'utf8');
  const tree=parse(source,{ecmaVersion:'latest',sourceType:'module'});
  for(const node of tree.body){
   if(!(node as ObservationVariants<typeof node>).source)continue;
   const specifier=(node as ObservationVariants<typeof node>).source!.value as string;
   const segments=specifier.split('/');
   if(segments[0]==='@mediamanager')assert.equal(packages.has(segments[1]),false,name+' imports '+specifier);
   if(specifier.startsWith('.')){
    const resolved=path.relative('plugins',path.resolve(path.dirname(name),specifier)).split(path.sep);
    assert.equal(packages.has(resolved[0]),false,name+' imports '+specifier);
   }
   // Shipped resources, instance timer state and OS font configuration are
   // infrastructure inputs. Managed media and metadata still use storage.
   if(/^src\/(?:metadata|images|library)\//u.test(name)&&!resources.has(name)&&!name.startsWith('src/images/system-fonts/'))assert.doesNotMatch(((node as ObservationVariants<typeof node>).source!.value as string),/^(?:node:)?fs(?:\/|$)/u,name);
  }
 }
});

const capabilities={randomRead:false,reliableLength:true,reliableVersion:false,directorySnapshot:true,
 create:false,replace:false,mkdir:false,delete:false,rename:false,atomicReplace:false,conditionalWrite:false,directLease:false,watch:false};
test('storage shutdown and type removal drain a factory and close its late adapter',async()=>{
 for(const operation of (['close','unregisterType'] as const)){
  const registry=new StorageRegistry(),ready=Promise.withResolvers<void>();let closed=0;
  registry.registerType('pending',async()=>{await ready.promise;return {capabilities:Object.freeze(capabilities),stat(){},listPage(){},openRead(){},health(){},close(){closed++;}};});
  const creating=registry.createInstance('instance','pending',{});
  const rejected=assert.rejects(creating,error=>['closed','not-supported'].includes((failureProperty(error, 'code') as string)));
  let drained=false;const closing=registry[operation]('pending').then(()=>{drained=true;});
  await new Promise<void>(resolve=>setImmediate(resolve));assert.equal(drained,false);
  ready.resolve();await rejected;await closing;assert.equal(closed,1);assert.equal(registry.hasInstance('instance'),false);await registry.close();
 }
});

test('third-party storage uses the same instance lifecycle and rolls back an unusable update',async t=>{
 const options = {} as { afterRegister?: () => Promise<void> }, fixture=await pluginFixture(t,{options:{'storage-fixture':options}});let storage: Awaited<ReturnType<typeof createConfiguredStorage>> | undefined;
 t.after(()=>storage?.close());
 const source=path.join(fixture.root,'storage-package');await fs.mkdir(source);
 await fs.writeFile(path.join(source,'package.json'),JSON.stringify({name:'@test/storage',version:'0.1.0',type:'module',mediamanager:{id:'storage-fixture',name:'Controlled storage',entry:'index.js'}}));
 const packageCode=(broken: boolean)=>`import fs from 'node:fs/promises';import path from 'node:path';
 export async function activate(context){await context.register('storage',{type:'controlled',async create(){
 ${broken?'throw new Error("Controlled storage initialization failure");':''}
 const log=()=>fs.appendFile(path.join(context.dataPath,'closed'),'closed\\n');
 return {capabilities:Object.freeze(${JSON.stringify(capabilities)}),
 async stat(){return {kind:'file',size:4n,modified:'2026-01-01T00:00:00Z',version:null};},
 async listPage(){return {entries:[],complete:true,nextCursor:null,snapshot:'fixture',consistency:'snapshot',deletionSafe:true};},
 async openRead(){return {stream:[Buffer.from('test')],size:4n,close:async()=>{}};},async health(){return {available:true};},close:log};
 }});await context.options.afterRegister?.();}`;
 await fs.writeFile(path.join(source,'index.js'),packageCode(false));await fixture.host.install(source);
 storage=await createConfiguredStorage(undefined,{plugins:fixture.host});
 await storage.configure({instances:[{id:'external',type:'controlled',config:{}}],mounts:[{path:'/external',instanceId:'external',capabilities:{}}],prefixes:[]});
 assert.equal(fixtureValue((await storage.vfs.stat('/external/file')), "size"),4n);
 const candidate=storage.configuration();
 candidate.mounts[0] = { ...candidate.mounts[0], capabilities: { ...candidate.mounts[0].capabilities, create: true } };
 const publishedState=await fs.readFile(path.join(fixture.host.directory,'state.json'));
 const inspect=()=>validateStorageConfiguration(candidate,undefined,{
   openPlugins:()=>PluginHost.open({snapshotOf:fixture.host.directory,preinstalled:false}),
 });
 await assert.rejects(inspect(),/capability create cannot exceed/iu);
 assert.deepEqual(await fs.readFile(path.join(fixture.host.directory,'state.json')),publishedState);
 await assert.rejects(fs.stat(path.join(fixture.host.directory,'data','storage-fixture','closed')),{code:'ENOENT'});
 const before=fixture.host.get('storage-fixture');await fs.writeFile(path.join(source,'index.js'),packageCode(true));
 await assert.rejects(fixture.host.update('storage-fixture',source),/Controlled storage/);
 assert.equal(fixture.host.get('storage-fixture').digest,before.digest);
 assert.equal(fixtureValue((await storage.vfs.stat('/external/file')), "size"),4n);
 const handle=await storage.vfs.openRead('/external/file');const chunks: Array<Uint8Array<ArrayBuffer | SharedArrayBuffer>>=[];for await(const value of handle.stream)chunks.push((value as Uint8Array<ArrayBuffer | SharedArrayBuffer>));await handle.close();assert.equal(Buffer.concat(chunks).toString(),'test');
 await fixture.host.setEnabled('storage-fixture',false);await assert.rejects(storage.vfs.stat('/external/file'),{code:'not-supported'});
 await assert.rejects(inspect(),/writable mount.*unavailable/iu);
 candidate.mounts[0] = { ...candidate.mounts[0], capabilities: { ...candidate.mounts[0].capabilities, create: false } };
 await assert.rejects(inspect(),/read-only mount.*unavailable/iu);
 assert.equal(storage.configuration().instances.length,1);
 const entered = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>();
 options.afterRegister = async () => { entered.resolve(); await proceed.promise; };
 const enabling = fixture.host.setEnabled('storage-fixture',true);
 try {
   await Promise.race([entered.promise, enabling]);
   assert.equal(fixture.host.get('storage-fixture').status, 'disabled');
   assert.deepEqual(fixture.host.get('storage-fixture').extensions, []);
   assert.deepEqual(storage.types(), []);
   assert.equal(storage.status()[0].available, false);
   await assert.rejects(storage.vfs.stat('/external/file'), { code: 'not-supported' });
 } finally { proceed.resolve(); await enabling; delete options.afterRegister; }
 assert.deepEqual(storage.types(), ['controlled']);
 assert.equal(storage.status()[0].available,true);
 await inspect();
 await fixture.host.uninstall('storage-fixture');assert.match(await fs.readFile(path.join(fixture.host.directory,'data','storage-fixture','closed'),'utf8'),/closed/);
 assert.equal(storage.configuration().instances.length,1);
});
