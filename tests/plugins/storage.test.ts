import { fixtureValue } from '../helpers/required-fixture.ts';
import { observationVariants } from '../helpers/observation-variants.ts';

import { testDouble } from '../helpers/test-double.ts';

import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setImmediate as immediate } from 'node:timers/promises';
import { openConfiguredPluginHost } from './configuration-host.ts';
import {createConfiguredStorage} from '../../src/storage-bootstrap.js';
import {MetadataImageAssets} from '../../src/metadata/image-assets.js';
import {prepareItemSourceDeletion} from '../../src/library/item-source-deletion.js';
import {validationOutputRoot} from '../../tools/validation/paths.ts';

const capabilities={create:true,replace:true,mkdir:true,delete:true,rename:true,atomicReplace:true};
const read=async (handle: import('../../src/storage/contracts.js').StorageReadHandle<AsyncIterable<Uint8Array<ArrayBufferLike>> | Iterable<Uint8Array<ArrayBufferLike>>>)=>{try{const chunks: Array<Uint8Array<ArrayBuffer | SharedArrayBuffer>>=[];for await(const chunk of handle.stream)chunks.push(chunk);return Buffer.concat(chunks);}finally{await handle.close();}};

test('local storage package enforces bounds, ranges, write outcomes, links and disable recovery',async t=>{
 const output=path.resolve(validationOutputRoot());await fs.mkdir(output,{recursive:true});
 const evidence=await fs.mkdtemp(path.join(output,'storage-plugin-drain-')),root=path.join(evidence,'work');await fs.mkdir(root);
 const releaseRead=Promise.withResolvers<void>();let host: Awaited<ReturnType<typeof openConfiguredPluginHost>>,storage: Awaited<ReturnType<typeof createConfiguredStorage>>,sourceOwner: Awaited<ReturnType<typeof fs.open>>,sourceRead: Awaited<ReturnType<typeof fs.open>> | undefined,upload: ReturnType<typeof vfs.write>,stopping: ReturnType<NonNullable<typeof host>["setEnabled"]>;
 t.after(async()=>{releaseRead.resolve();await storage?.close!();await Promise.allSettled([upload,stopping]);await sourceRead?.close();await sourceOwner?.close();await host?.close();await fs.rm(root,{recursive:true,force:true});});
 host=await openConfiguredPluginHost({directory:path.join(root,'host')});storage=await createConfiguredStorage(undefined,{plugins:host});
 const definition=(storage.configuration());definition.instances.push({id:'media',type:'local',config:{root:path.join(root,'media'),writable:true,createRoot:true}});
 definition.mounts.push({path:'/media',instanceId:'media',capabilities},{path:'/read-only',instanceId:'media',capabilities:{}});
 definition.prefixes.push({identityRoot:'Z:\\Library',accessRoot:'/media',style:'windows',caseSensitive:false,returnAccess:'Retain source identity and reattach the storage root.',purpose:'library'});
 await storage.configure(definition);const vfs=storage.vfs;
 const name='/media/中文 %2F #.mkv',bytes=Buffer.from('abcdefghijk');
 await vfs.write(name,bytes,{overwrite:false});assert.deepEqual(await read((await vfs.openRead(name) as Parameters<typeof read>[0])),bytes);
 for(const [range,expected]of [[{start:2n,end:5n},'cdef'],[{suffix:3n},'ijk'],[{start:8n},'ijk']] satisfies [unknown, unknown][])assert.equal((await read((await vfs.openRead(name,{range}) as Parameters<typeof read>[0]))).toString(),expected);
 const version=fixtureValue((await vfs.stat(name)), "version");await assert.rejects(vfs.openRead(name,{ifMatch:'changed'}),{code:'version-changed'});
 assert.deepEqual(await read((await vfs.openRead(name,{ifMatch:(version as string)}) as Parameters<typeof read>[0])),bytes);
 await assert.rejects(vfs.write('/read-only/blocked',bytes),{code:'not-supported'});
 await assert.rejects(vfs.write(name,bytes,{overwrite:false}),{code:'already-exists'});
 async function* broken(){yield Buffer.from('prefix');throw new Error('Controlled failed upload');}
 await assert.rejects(vfs.write(name,broken(),{atomic:true}),/Controlled failed upload/);
 assert.deepEqual(await read((await vfs.openRead(name) as Parameters<typeof read>[0])),bytes);
 await assert.rejects(vfs.write(name,broken()),/Controlled failed upload/);
 assert.equal((await read((await vfs.openRead(name) as Parameters<typeof read>[0]))).toString(),'prefix');
 assert.equal(((await vfs.list('/media'))).deletionSafe,true);
 await fs.mkdir(path.join(root,'outside'));await fs.writeFile(path.join(root,'outside','retained'),'retain');
 await fs.symlink(path.join(root,'outside'),path.join(root,'media','link'),process.platform==='win32'?'junction':'dir');
 await assert.rejects(vfs.stat('/media/link/retained'),{code:'permission-denied'});
 await assert.rejects(vfs.list('/media'),{code:'permission-denied'});
 await vfs.delete('/media/link',{recursive:true});assert.equal(await fs.readFile(path.join(root,'outside','retained'),'utf8'),'retain');
 const handle=await vfs.openRead(name);
 const sourcePath=path.join(root,'source.bin'),prefix=Buffer.from('real upload prefix'),tail=Buffer.from('drained source tail');
 await fs.writeFile(sourcePath,Buffer.concat([prefix,tail]));sourceOwner=await fs.open(sourcePath,'r');
 const ready=Promise.withResolvers<void>(),returned=Promise.withResolvers<void>();let calls=0,returns=0,readCompleted=false,uploadSettled=false,disableSettled=false;
 const waiting: AsyncIterableIterator<Buffer, undefined> = {
  [Symbol.asyncIterator](){return this;},
  async next(){
   if(++calls===1){const chunk=Buffer.alloc(prefix.length);const {bytesRead}=await sourceOwner.read(chunk,0,chunk.length,0);assert.equal(bytesRead,prefix.length);return {done:false,value:chunk};}
   assert.equal(calls,2);sourceRead=await fs.open(sourcePath,'r');ready.resolve();
   try{await releaseRead.promise;const chunk=Buffer.alloc(tail.length);const {bytesRead}=await sourceRead.read(chunk,0,chunk.length,prefix.length);assert.equal(bytesRead,tail.length);assert.deepEqual(chunk,tail);readCompleted=true;return {done:false,value:chunk};}
   finally{await sourceRead.close();}
  },
  async return(){returns++;await sourceOwner.close();returned.resolve();return {done:true,value:undefined};},
 };
 upload=vfs.write('/media/cancelled-upload',waiting,{atomic:true});void observationVariants(upload).then!(()=>{uploadSettled=true;},()=>{uploadSettled=true;});await Promise.race([ready.promise,upload]);
 const temporary=(await fs.readdir(path.join(root,'media'))).filter(name=>name.startsWith('.storage-')&&name.endsWith('.tmp'));assert.equal(temporary.length,1);
 const temporaryPath=path.join(root,'media',temporary[0]),stagedPrefix=await fs.readFile(temporaryPath);assert.deepEqual(stagedPrefix,prefix);
 stopping=host!.setEnabled('local',false);void stopping.then(()=>{disableSettled=true;},()=>{disableSettled=true;});await Promise.race([returned.promise,stopping]);await immediate();
 const beforeDrain={uploadSettled,disableSettled,sourceFd:sourceOwner.fd,nextFd:sourceRead!.fd,readCompleted};
 assert.equal(uploadSettled,false);assert.equal(disableSettled,false);assert.equal(sourceOwner.fd,-1);assert.notEqual(sourceRead!.fd,-1);assert.equal(readCompleted,false);
 releaseRead.resolve();await stopping;await assert.rejects(upload,{code:'cancelled'});
 assert.equal(readCompleted,true);assert.equal(sourceRead!.fd,-1);assert.equal(calls,2);assert.equal(returns,1);
 await assert.rejects(fs.stat(path.join(root,'media','cancelled-upload')),{code:'ENOENT'});
 await assert.rejects(fs.stat(temporaryPath),{code:'ENOENT'});
 await assert.rejects(read((handle as Parameters<typeof read>[0])));await assert.rejects(vfs.stat(name),{code:'not-supported'});
 assert.deepEqual(storage.configuration(),definition);
 await host!.setEnabled('local',true);assert.equal((await read((await vfs.openRead(name) as Parameters<typeof read>[0]))).toString(),'prefix');
 const prior=storage.configuration(),invalid=(structuredClone(prior));(fixtureValue(invalid.instances.find(value=>fixtureValue(value, "id")==='media')!, "config") as { unknown: boolean }).unknown=true;
 await assert.rejects(storage.configure(invalid),TypeError);assert.deepEqual(storage.configuration(),prior);
 await vfs.delete(name);await assert.rejects(vfs.stat(name),{code:'not-found'});
 await fs.writeFile(path.join(evidence,'drain.json'),JSON.stringify({beforeDrain,afterDrain:{uploadSettled,disableSettled,sourceFd:sourceOwner.fd,nextFd:sourceRead!.fd,readCompleted},calls,returns,stagedPrefix:stagedPrefix.toString(),atomicTargetAbsent:true,temporaryRemoved:true,disabledHandleRejected:true,recoveredBytes:'prefix'},null,2)+'\n');
});

test('media and metadata select independent plugins for each nested identity prefix',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'plugin-paths-'));let host: Awaited<ReturnType<typeof openConfiguredPluginHost>>,storage: Awaited<ReturnType<typeof createConfiguredStorage>>;
 t.after(async()=>{await storage?.close!();await host?.close();await fs.rm(root,{recursive:true,force:true});});
 host=await openConfiguredPluginHost({directory:path.join(root,'host')});storage=await createConfiguredStorage(undefined,{plugins:host});
 const definition=storage.configuration();
 for(const id of ['media','nested','metadata'])definition.instances.push({id,type:'local',config:{root:path.join(root,id),createRoot:true,writable:true}});
 await storage.configure(definition);
 for(const [identityRoot,instanceId,purpose]of [['Z:\\Movies','media','library'],['Z:\\Movies\\Kids','nested','library'],['Z:\\Movies','metadata','metadata']] as const){
  await storage.bindPath({identityRoot,instanceId,purpose,style:'windows',caseSensitive:false,returnAccess:'Stable path retained.',capabilities});
 }
 const parent=storage.identityMap.resolve({identityPath:'Z:\\Movies\\movie.mkv',style:'windows'});
 const child=storage.identityMap.resolve({identityPath:'Z:\\Movies\\Kids\\movie.mkv',style:'windows'});
 await storage.vfs.write(parent,Buffer.from('parent'));await storage.vfs.write(child,Buffer.from('child'));
 assert.equal(child,parent.replace('/movie.mkv','/Kids/movie.mkv'));
 const listing=await storage.vfs.list(parent.slice(0,parent.lastIndexOf('/')));
 assert.ok(listing.entries.some(entry=>(entry).name==='Kids'&&(entry).kind==='directory'));
 assert.equal(listing.deletionSafe,false,'an overlaid child cannot authorize missing-item deletion');
 // A metadata override at the library root applies to nested media bindings.
 const nfo=parent.replace('.mkv','.nfo');await storage.metadataVfs.write(nfo,Buffer.from('<movie/>'));
 await storage.fileSystem.mkdir('Z:\\Movies\\Kids',{recursive:true});
 await storage.metadataVfs.write(child.replace('.mkv','.nfo'),Buffer.from('<movie><title>Child</title></movie>'));
 assert.equal(await fs.readFile(path.join(root,'media','movie.mkv'),'utf8'),'parent');
 assert.equal(await fs.readFile(path.join(root,'nested','movie.mkv'),'utf8'),'child');
 assert.equal(await fs.readFile(path.join(root,'metadata','movie.nfo'),'utf8'),'<movie/>');
 assert.match(await fs.readFile(path.join(root,'metadata','Kids','movie.nfo'),'utf8'),/<title>Child/);
 await assert.rejects(fs.stat(path.join(root,'media','movie.nfo')),{code:'ENOENT'});
 const photo={Type:'Photo',Path:'Z:\\Movies\\photo.jpg',IsFolder:false};
 const photoPath=storage.identityMap.resolve({identityPath:photo.Path,style:'windows'});
 await storage.vfs.write(photoPath,Buffer.from('photo source'));
 await storage.fileSystem.writeFile(photo.Path,Buffer.from('different metadata object'));
 const assets=new MetadataImageAssets({fileSystem:storage.fileSystem,vfs:storage.vfs,identityMap:storage.metadataIdentityMap});
 assert.equal((await assets.forItem(photo,photoPath).read(photo.Path)).toString(),'photo source');
 await storage.vfs.write(parent.replace('.mkv','.en.mkv'),Buffer.from('neighbor'));
 await storage.metadataVfs.write(parent.replace('.mkv','.en.srt'),Buffer.from('neighbor subtitle'));
 const remove=prepareItemSourceDeletion({item:testDouble<NonNullable<NonNullable<Parameters<typeof prepareItemSourceDeletion>[0]>["item"]>>({Path:'Z:\\Movies\\movie.mkv'}),accessPath:parent,vfs:storage.vfs,metadataVfs:storage.metadataVfs,fileLeaf:true,mixed:true});
 await remove();
 await assert.rejects(fs.stat(path.join(root,'media','movie.mkv')),{code:'ENOENT'});
 await assert.rejects(fs.stat(path.join(root,'metadata','movie.nfo')),{code:'ENOENT'});
 assert.equal(await fs.readFile(path.join(root,'media','movie.en.mkv'),'utf8'),'neighbor');
 assert.equal(await fs.readFile(path.join(root,'metadata','movie.en.srt'),'utf8'),'neighbor subtitle');
 assert.equal(await fs.readFile(path.join(root,'nested','movie.mkv'),'utf8'),'child');
 assert.match(await fs.readFile(path.join(root,'metadata','Kids','movie.nfo'),'utf8'),/<title>Child<\/title>/);
});

test('persisted portable media identities allow finer storage choices and independent metadata across restart',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'plugin-portable-'));let host: Awaited<ReturnType<typeof openConfiguredPluginHost>>,storage: Awaited<ReturnType<typeof createConfiguredStorage>>;
 t.after(async()=>{await storage?.close();await host?.close();await fs.rm(root,{recursive:true,force:true});});
 const directory=path.join(root,'host'),filename=path.join(root,'storage.json');
 const portableMountContract={mounts:[{mountId:'movies',identityRoot:'Z:\\Movies',accessRoot:'/movies',pathStyle:'windows',caseSensitive:false,returnPolicy:'required'}]};
 const definition={instances:['media','nested','metadata'].map(id=>({id,type:'local',config:{root:path.join(root,id),createRoot:true,writable:true}})),
  mounts:[{path:'/movies',instanceId:'media',root:'/',capabilities}],
  prefixes:[{identityRoot:'Z:\\Movies',accessRoot:'/movies',style:'windows',caseSensitive:false,returnAccess:'Retain original identity paths.'}]};
 await fs.writeFile(filename,JSON.stringify(definition));
 host=await openConfiguredPluginHost({directory});storage=await createConfiguredStorage(filename,{plugins:host,portableMountContract});
 await storage.bindPath({identityRoot:'Z:\\Movies\\Kids',instanceId:'nested',purpose:'library',style:'windows',caseSensitive:false,returnAccess:'Retain original identity paths.',capabilities});
 await storage.bindPath({identityRoot:'Z:\\Movies',instanceId:'metadata',purpose:'metadata',style:'windows',caseSensitive:false,returnAccess:'Retain original identity paths.',capabilities});
 assert.equal(storage.identityMap.resolve({identityPath:'Z:\\Movies\\Kids\\movie.mkv',style:'windows'}),'/movies/Kids/movie.mkv');
 await storage.vfs.write('/movies/Kids/movie.mkv',Buffer.from('nested media'));
 await storage.fileSystem.mkdir('Z:\\Movies\\Kids',{recursive:true});
 await storage.metadataVfs.write('/movies/Kids/movie.nfo',Buffer.from('<movie/>'));
 assert.equal(await fs.readFile(path.join(root,'nested','movie.mkv'),'utf8'),'nested media');
 assert.equal(await fs.readFile(path.join(root,'metadata','Kids','movie.nfo'),'utf8'),'<movie/>');
 const saved=storage.configuration();await storage.close();await host!.close();
 host=await openConfiguredPluginHost({directory});storage=await createConfiguredStorage(filename,{plugins:host,portableMountContract});
 assert.deepEqual(storage.configuration(),saved);assert.deepEqual(storage.portableMountContract,portableMountContract);
 assert.equal((await read((await storage.vfs.openRead('/movies/Kids/movie.mkv') as Parameters<typeof read>[0]))).toString(),'nested media');
 assert.equal((await read((await storage.metadataVfs.openRead('/movies/Kids/movie.nfo') as Parameters<typeof read>[0]))).toString(),'<movie/>');
});

test('parent bindings retain earlier child storage selections and enumerate them after restart',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'plugin-parent-paths-'));let host: Awaited<ReturnType<typeof openConfiguredPluginHost>>,storage: Awaited<ReturnType<typeof createConfiguredStorage>>;
 t.after(async()=>{await storage?.close();await host?.close();await fs.rm(root,{recursive:true,force:true});});
 const directory=path.join(root,'host');host=await openConfiguredPluginHost({directory});storage=await createConfiguredStorage(undefined,{plugins:host});
 const definition=storage.configuration();
 for(const id of ['parent','child','metadata','child-metadata'])definition.instances.push({id,type:'local',config:{root:path.join(root,id),createRoot:true,writable:true}});
 await storage.configure(definition);
 for(const [identityRoot,instanceId,purpose]of [['Z:\\Movies\\Kids','child','library'],['Z:\\Movies\\Kids','child-metadata','metadata'],['Z:\\Movies','parent','library'],['Z:\\Movies','metadata','metadata']] as const){
  await storage.bindPath({identityRoot,instanceId,purpose,style:'windows',caseSensitive:false,returnAccess:'Retain original identities.',capabilities});
 }
 const parent=storage.identityMap.resolve({identityPath:'Z:\\Movies',style:'windows'});
 const child=storage.identityMap.resolve({identityPath:'Z:\\Movies\\Kids\\movie.mkv',style:'windows'});
 assert.equal(child,parent+'/Kids/movie.mkv');
 await storage.vfs.write(child,Buffer.from('media'));
 await storage.metadataVfs.write(child.replace('.mkv','.nfo'),Buffer.from('<movie/>'));
 assert.ok((await storage.vfs.list(parent)).entries.some(entry=>(entry).name==='Kids'));
 assert.ok((await storage.metadataVfs.list(parent)).entries.some(entry=>(entry).name==='Kids'));
 assert.equal(await fs.readFile(path.join(root,'child','movie.mkv'),'utf8'),'media');
 assert.equal(await fs.readFile(path.join(root,'child-metadata','movie.nfo'),'utf8'),'<movie/>');
 const saved=storage.configuration();await storage.close();await host!.close();
 host=await openConfiguredPluginHost({directory});storage=await createConfiguredStorage(undefined,{plugins:host});
 assert.deepEqual(storage.configuration(),saved);
 assert.equal((await read((await storage.vfs.openRead(child) as Parameters<typeof read>[0]))).toString(),'media');
 assert.equal((await read((await storage.metadataVfs.openRead(child.replace('.mkv','.nfo')) as Parameters<typeof read>[0]))).toString(),'<movie/>');
});

test('raw nested portable prefixes keep their namespaces and enumerate three storage levels independently from metadata',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'plugin-raw-prefixes-'));let host: Awaited<ReturnType<typeof openConfiguredPluginHost>>,storage: Awaited<ReturnType<typeof createConfiguredStorage>>;
 t.after(async()=>{await storage?.close();await host?.close();await fs.rm(root,{recursive:true,force:true});});
 const directory=path.join(root,'host'),filename=path.join(root,'storage.json');
 const names=['media-parent','media-child','media-grand','metadata-parent','metadata-child','metadata-grand'];
 const identities=['Z:\\Movies','Z:\\Movies\\Kids','Z:\\Movies\\Kids\\Grand'];
 const definition={instances:names.map(id=>({id,type:'local',config:{root:path.join(root,id),createRoot:true,writable:true}})),
  mounts:names.map(id=>({path:'/'+id,instanceId:id,root:'/',capabilities})),prefixes:[] as Array<{ identityRoot: string; accessRoot: string; style: string; caseSensitive: boolean; returnAccess: string; purpose: string; }>};
 for(const purpose of ['library','metadata']) for(const [index,level]of ['parent','child','grand'].entries()) {
  const name=(purpose==='library'?'media':'metadata')+'-'+level;
  definition.prefixes.push({identityRoot:identities[index],accessRoot:'/'+name+(level==='child'?'/Library':''),
   style:'windows',caseSensitive:false,returnAccess:'Keep each declared portable namespace.',purpose});
 }
 for(const kind of ['media','metadata'])await fs.mkdir(path.join(root,kind+'-child','Library'),{recursive:true});
 const portableMountContract={mounts:definition.prefixes.filter(prefix=>prefix.purpose==='library').map((prefix,index)=>({
  mountId:'movies-'+index,identityRoot:prefix.identityRoot,accessRoot:prefix.accessRoot,pathStyle:prefix.style,
  caseSensitive:prefix.caseSensitive,returnPolicy:'required'}))};
 await fs.writeFile(filename,JSON.stringify(definition));
 host=await openConfiguredPluginHost({directory});storage=await createConfiguredStorage(filename,{plugins:host,portableMountContract});
 const saved=storage.configuration();
 assert.deepEqual(saved.prefixes.filter(prefix=>prefix.purpose!=='application'),definition.prefixes);
 for(const [index,level]of ['parent','child','grand'].entries()) {
  const identity=identities[index]+'\\movie.mkv';
  const access=storage.identityMap.resolve({identityPath:identity,style:'windows'});
  assert.equal(access,'/media-'+level+(level==='child'?'/Library':'')+'/movie.mkv');
  await storage.vfs.write(access,Buffer.from(level+' media'));
  await storage.metadataVfs.write(access.replace('.mkv','.nfo'),Buffer.from(level+' metadata'));
 }
 const verify=async()=>{
  for(const base of ['/media-parent','/metadata-parent'])assert.ok(((await storage.vfs.list(base)).entries as ReadonlyArray<{ name: string }>).some((entry: { name: string })=>entry.name==='Kids'));
  for(const base of ['/media-parent/Kids','/media-child/Library','/metadata-parent/Kids','/metadata-child/Library']) {
   const listing=await storage.vfs.list(base);assert.ok((listing.entries as ReadonlyArray<{ name: string }>).some((entry: { name: string })=>entry.name==='Grand'));assert.equal(listing.deletionSafe,false);
  }
  for(const access of ['/media-parent/Kids/Grand/movie.mkv','/media-child/Library/Grand/movie.mkv','/media-grand/movie.mkv']) {
   assert.equal((await read((await storage.vfs.openRead(access) as Parameters<typeof read>[0]))).toString(),'grand media');
   assert.equal((await read((await storage.metadataVfs.openRead(access.replace('.mkv','.nfo')) as Parameters<typeof read>[0]))).toString(),'grand metadata');
  }
  assert.equal((await read((await storage.vfs.openRead('/media-parent/Kids/movie.mkv') as Parameters<typeof read>[0]))).toString(),'child media');
  await assert.rejects(storage.vfs.openRead('/media-parent/Kids/movie.nfo'),{code:'not-found'});
  await assert.rejects(storage.vfs.openRead('/metadata-parent/Kids/movie.mkv'),{code:'not-found'});
 };
 await verify();
 const conflict=storage.configuration();conflict.mounts.push({path:'/media-parent/Kids',instanceId:'media-parent',root:'/',capabilities});
 await assert.rejects(storage.configure(conflict),/Nested storage identity prefixes produce conflicting mounts/u);
 assert.deepEqual(storage.configuration(),saved);await verify();
 const equivalent=storage.configuration();equivalent.mounts.push({path:'/media-parent/Kids',instanceId:'media-child',root:'/Library',capabilities:{...capabilities,conditionalWrite:false}});
 await storage.configure(equivalent);await verify();
 await storage.close();await host!.close();
 host=await openConfiguredPluginHost({directory});storage=await createConfiguredStorage(filename,{plugins:host,portableMountContract});
 assert.deepEqual(storage.configuration(),equivalent);assert.deepEqual(storage.portableMountContract,portableMountContract);await verify();
 assert.equal(await fs.readFile(path.join(root,'media-grand','movie.mkv'),'utf8'),'grand media');
 assert.equal(await fs.readFile(path.join(root,'metadata-grand','movie.nfo'),'utf8'),'grand metadata');
});

test('binding a parent library retains nested application defaults across restart',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'plugin-application-prefixes-'));let host: Awaited<ReturnType<typeof openConfiguredPluginHost>>,storage: Awaited<ReturnType<typeof createConfiguredStorage>>;
 t.after(async()=>{await storage?.close();await host?.close();await fs.rm(root,{recursive:true,force:true});});
 const options={programDataPath:path.join(root,'state'),dataPath:path.join(root,'state','data'),metadataPath:path.join(root,'state','metadata')};
 host=await openConfiguredPluginHost(options);storage=await createConfiguredStorage(undefined,{plugins:host});
 const defaults=storage.configuration().prefixes.filter(prefix=>prefix.purpose==='application');
 const definition=storage.configuration();definition.instances.push({id:'library',type:'local',config:{root:path.join(root,'library'),createRoot:true,writable:true}});
 await storage.configure(definition);
 await storage.bindPath({identityRoot:root,instanceId:'library',purpose:'library',style:process.platform==='win32'?'windows':'posix',
  caseSensitive:process.platform!=='win32',returnAccess:'Retain original application and library paths.',capabilities});
 assert.deepEqual(storage.configuration().prefixes.filter(prefix=>prefix.purpose==='application'),defaults);
 await storage.fileSystem.writeFile(path.join(options.dataPath,'retained.txt'),Buffer.from('retained application data'));
 const saved=storage.configuration();await storage.close();await host!.close();
 host=await openConfiguredPluginHost(options);storage=await createConfiguredStorage(undefined,{plugins:host});
 assert.deepEqual(storage.configuration(),saved);
 assert.equal(await storage.fileSystem.readFile(path.join(options.dataPath,'retained.txt'),'utf8'),'retained application data');
});

test('nested storage views finish admitted listings on the old volume and resolve later calls on the replacement', { timeout: 30000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nested-storage-'));
  const before = path.join(root, 'before'), after = path.join(root, 'after');
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  let host: Awaited<ReturnType<typeof openConfiguredPluginHost>>, storage: Awaited<ReturnType<typeof createConfiguredStorage>>;
  t.after(async () => {
    resume.resolve();
    await storage?.close();
    await host?.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  await Promise.all([fs.mkdir(before), fs.mkdir(after)]);
  await fs.writeFile(path.join(before, 'original.txt'), 'before');
  await fs.writeFile(path.join(after, 'replacement.txt'), 'after');
  host = await openConfiguredPluginHost({ directory: path.join(root, 'host') });
  storage = await createConfiguredStorage(undefined, { plugins: host });
  const initial = storage.configuration();
  initial.instances.push({ id: 'media', type: 'local', config: { root: before, writable: true } });
  initial.mounts.push({ path: '/media', instanceId: 'media', capabilities });
  const identityPath = 'Z:\\Media';
  initial.prefixes.push({ identityRoot: identityPath, accessRoot: '/media', style: 'windows',
    caseSensitive: false, returnAccess: 'Keep both drive paths mounted.', purpose: 'library' });
  await storage.configure(initial);
  const { vfs, identityMap } = storage.fileSystem;
  const media = storage.mediaFileSystem.vfs;
  const checkCapabilities = () => {
    for (const files of [storage.fileSystem, storage.mediaFileSystem]) {
      assert.ok('vfs' in files && 'identityMap' in files);
      assert.ok('exportState' in files.identityMap && typeof files.identityMap.exportState === 'function');
      assert.ok('list' in files.vfs && 'openReadSnapshot' in files.vfs);
      assert.equal('unknownOperation' in files.vfs, false);
    }
    assert.ok('resolve' in storage.metadataVfs);
  };
  checkCapabilities();
  const { adapter } = vfs.resolve('/media');
  // Plugin adapter proxies dispatch through their own lifecycle. Intercept
  // the admitted VFS call before it invokes the actual plugin on the old volume.
  const generation = storage.retainGeneration();
  const original = generation.fileSystem.vfs;
  generation.close();
  const list = original.list.bind(original);
  t.mock.method(original, 'list', async (...args: Parameters<typeof list>) => {
    entered.resolve();
    await resume.promise;
    return list(...args);
  });
  const prior = vfs.list(identityMap.resolve({ identityPath }), { signal: t.signal });
  await Promise.race([entered.promise, prior.then(() => assert.fail('The listing bypassed the active VFS.'))]);
  const swapped = storage.configuration();
  swapped.instances = swapped.instances.map(row => row.id === 'media' ? { ...row, config: { root: after, writable: true } } : row);
  swapped.mounts.push({ path: '/addition', instanceId: 'media', capabilities });
  swapped.prefixes.push({ identityRoot: 'Z:\\Addition', accessRoot: '/addition', style: 'windows',
    caseSensitive: false, returnAccess: 'Keep both drive paths mounted.', purpose: 'library' });
  try {
    await storage.configure(swapped);
    checkCapabilities();
    assert.equal(generation.isCurrent(), false);
    assert.notEqual(media.resolve('/media').adapter, adapter);
    assert.equal(identityMap.resolve({ identityPath: 'Z:\\Addition' }), '/addition');
    for (const view of [vfs, media]) {
      assert.deepEqual((await view.list('/media')).entries.map(entry => entry.name), ['replacement.txt']);
    }
  } finally { resume.resolve(); }
  assert.deepEqual((await prior).entries.map(entry => entry.name), ['original.txt']);
  await storage.close();
  await assert.rejects(vfs.list('/media'), { code: 'closed' });
});

test('D-7: open local handles, spool handles, and directory leases finish cleanly across storage hot-swap without blocking configure', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'storage-d7-hotswap-'));
  const oldDir = path.join(root, 'old'), newDir = path.join(root, 'new'), spoolDir = path.join(root, 'spool');
  await Promise.all([fs.mkdir(oldDir), fs.mkdir(newDir), fs.mkdir(spoolDir)]);
  let host: Awaited<ReturnType<typeof openConfiguredPluginHost>>, storage: Awaited<ReturnType<typeof createConfiguredStorage>>;
  t.after(async () => { await storage?.close(); await host?.close(); await fs.rm(root, { recursive: true, force: true }); });
  host = await openConfiguredPluginHost({ directory: path.join(root, 'host') });
  storage = await createConfiguredStorage(undefined, { plugins: host });
  const initial = storage.configuration();
  initial.instances.push(
    { id: 'target', type: 'local', config: { root: oldDir, writable: true } },
    { id: 'spool', type: 'local', config: { root: spoolDir, writable: true } },
  );
  initial.mounts.push(
    { path: '/target', instanceId: 'target', capabilities },
    { path: '/spool', instanceId: 'spool', capabilities },
  );
  initial.prefixes.push(
    { identityRoot: 'Z:\\Target', accessRoot: '/target', style: 'windows', caseSensitive: false, returnAccess: 'hot-swap test', purpose: 'library' },
    { identityRoot: 'Z:\\Spool', accessRoot: '/spool', style: 'windows', caseSensitive: false, returnAccess: 'spool test', purpose: 'application' },
  );
  await storage.configure(initial);
  storage.fileSystem.spoolRoot = 'Z:\\Spool';

  const retained = storage.retainGeneration();
  const localHandle = await retained.fileSystem.open('Z:\\Target\\local.txt', 'w');
  await localHandle.writeFile(Buffer.from('part1-'));
  const dirLease = retained.fileSystem.retainDirectory('Z:\\Target');

  // Hot-swap target to newDir while a retained generation holds localHandle and dirLease; configure must NOT block.
  const swapped = storage.configuration();
  swapped.instances = swapped.instances.map(inst => inst.id === 'target' ? { ...inst, config: { root: newDir, writable: true } } : inst);
  await storage.configure(swapped);

  // New writes go to newDir.
  await storage.fileSystem.writeFile('Z:\\Target\\fresh.txt', Buffer.from('fresh-new'));
  assert.equal(await fs.readFile(path.join(newDir, 'fresh.txt'), 'utf8'), 'fresh-new');

  // Active localHandle and dirLease finish on oldDir cleanly without premature close errors.
  await localHandle.writeFile(Buffer.from('part2'));
  await localHandle.close();
  await dirLease.fileSystem.writeFile('Z:\\Target\\leased.txt', Buffer.from('leased-old'));
  await dirLease.close();
  retained.close();

  assert.equal(await fs.readFile(path.join(oldDir, 'local.txt'), 'utf8'), 'part1-part2');
  assert.equal(await fs.readFile(path.join(oldDir, 'leased.txt'), 'utf8'), 'leased-old');
});
