import { fixtureValue } from '../helpers/required-fixture.ts';




import type { StorageWriteData } from '../../src/storage/contracts.js';
import { SubtitleBurnSource } from '../../src/playback/subtitle-burn-source.js';
import { stageSubtitleBurn } from '../../src/media-execution/subtitle-burn.js';
import { testFileSystem } from './plugin-files.ts';
import { openMetadataRelations, trackMetadataContexts, attachMetadataItemCreation, closeMetadataFixture, removeMetadataTestRoot } from '../metadata/relations-fixture.ts';
import { validationExecutable } from '../../tools/validation/paths.ts';
import test from 'node:test';
import { createTestMediaEncoder } from '../helpers/media-encoder.ts';
import { prepareFrozenVideo } from '../helpers/frozen-av.ts';
import flacInput from '../playback/fixtures/flac-copy-current/input.json' with { type: 'json' };
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SqliteDatabase } from '../../src/database/sqlite.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { DomainStore } from '../../src/database/domain-store.js';
import { tableDefinition } from '../../src/database/model.js';
import { LibraryService } from '../../src/library/library-service.js';
import { createMetadataContextLoader } from '../../src/library/metadata-context.js';
import { ProbeService } from '../../src/library/probe-service.js';
import { exportCurrentSqlite, transferDatabase, databaseDigest } from '../../src/migration/database-transfer.js';
import { StorageRegistry, VirtualFileSystem, IdentityAccessMap, ProbeReadBridge, probeRaw } from '../../src/storage/index.js';
import { MemoryStorageAdapter } from '../../src/storage/testing/memory-adapter.js';
import { externalCandidates } from '../../src/storage/external-streams.js';
import { normalizeProbeChapters } from '../../src/storage/probe-metadata.js';
import { defaultLibraryOptions } from '../../src/library/options.js';

const id = 'D1111111-1111-1111-1111-111111111111';
const empty = (table: string) => Object.fromEntries(tableDefinition(table).columns.filter(column => !column.generated).map(column => [column.name, column.nullable ? null : column.clrType === 'bool' ? false : column.type === 'TEXT' ? '' : 0] as const));
test('actual network probe metadata, external streams, locks and native SQLite return on PostgreSQL', {skip:!process.env.MEDIAMANAGER_TEST_POSTGRES}, async t => {
  const mode='postgres';
  const directory = await mkdtemp(path.join(os.tmpdir(),'mediamanager-probe-refresh-'));
  const registry = new StorageRegistry();
  let db: Awaited<ReturnType<typeof PostgresDatabase.open>>, service: InstanceType<typeof ProbeService>, store: DomainStore<PostgresDatabase>, library: InstanceType<typeof LibraryService>, linkedChildren: Awaited<ReturnType<typeof openMetadataRelations>>, itemCreation: ReturnType<typeof attachMetadataItemCreation>;
  const contextLoaders: Array<{ close(): unknown }> = [];
  t.after(async () => {
    await closeMetadataFixture({ library, itemCreation, linkedChildren, contexts: contextLoaders, before: [() => service?.close()],
      after: [() => registry.close(),
        () => db?.client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`),
        () => db?.client.query(`DROP SCHEMA IF EXISTS "${schema}__mm" CASCADE`),
        () => store ? store.close() : db?.close(), () => removeMetadataTestRoot(directory, 'mediamanager-probe-refresh-')] });
  });
  registry.registerType('fixture', ()=>new MemoryStorageAdapter());
  await registry.createInstance('fixture','fixture',{});
  const vfs=new VirtualFileSystem(registry);vfs.mount({path:'/media',instanceId:'fixture',root:'/',capabilities:{create:true,replace:true,delete:true}});
  const adapter={write:(name: string,bytes: StorageWriteData)=>vfs.write('/media'+name,bytes),delete:(name: string)=>vfs.delete('/media'+name)};
  const identityMap=new IdentityAccessMap();identityMap.addPrefix({identityRoot:'Z:\\ProbeFixture',accessRoot:'/media',style:'windows',returnAccess:'isolated synthetic media'});
  const schema=`probe_refresh_${Date.now()}_${Math.floor(Math.random()*10000)}`;
  const source=new SqliteDatabase(':memory:',{create:true});
  db=await PostgresDatabase.open({connectionString:process.env.MEDIAMANAGER_TEST_POSTGRES,schema,create:true});
  const chapterText=';FFMETADATA1\ntitle=Embedded title\nsynopsis=Embedded overview\ndate=2024\ngenre=Drama;Comedy\ncopyright=Studio A;Studio B\niTunEXTC=mpaa|PG|100|Guidance\nWM/MediaCredits=Actor A;Actor B\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=100\ntitle=00:00:00\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=100\nEND=200\ntitle=Second\n';
  await writeFile(path.join(directory,'tags.txt'),chapterText);
  const media=await prepareFrozenVideo(directory,{name:'movie',metadataFile:path.join(directory,'tags.txt'),signal:t.signal});
  const audio=await readFile(new URL('../playback/fixtures/flac-copy-current/assets/upstream/subset/60 - mono audio.flac',import.meta.url));
  assert.equal(audio.length,flacInput.asset.bytes);assert.equal(createHash('sha256').update(audio).digest('hex'),flacInput.asset.sha256);
  await adapter.write('/movie.mkv',media.bytes);
  await adapter.write('/movie.en.default.flac',audio);
  await adapter.write('/movie.en.forced.srt',Buffer.from('1\n00:00:00,000 --> 00:00:00,100\nSynthetic subtitle\n'));
  await adapter.write('/movie2.en.srt',Buffer.from('unrelated'));
  await source.insert('BaseItems',{...empty('BaseItems'),Id:id,Type:'MediaBrowser.Controller.Entities.Movies.Movie',Name:'Stored title',Path:'Z:\\ProbeFixture\\movie.mkv',MediaType:'Video',Overview:'Locked overview',Data:'{"VideoType":"VideoFile","Unknown":{"long":9007199254740993,"nullable":null}}'});
  await source.insert('BaseItemMetadataFields',{ItemId:id,Id:6});
  try {await transferDatabase(source,db,{instanceBinding:{serverId:id.replaceAll('-','').toLowerCase(),originIdentityDigest:createHash('sha256').update('Isolated synthetic probe refresh source').digest('hex')}});}finally{source.close();}
  const spoolRoot=path.join(directory,'metadata-spool'); linkedChildren=await openMetadataRelations(db,spoolRoot);
  store=new DomainStore<PostgresDatabase>(db); library=new LibraryService({fileSystem: testFileSystem, store,linkedChildren,serverId:'probe-test',programDataPath:path.join(directory,'state')});
  const baseLoad=trackMetadataContexts(createMetadataContextLoader({fileSystem: testFileSystem, store,library,linkedChildren,spoolRoot,vfs,identityMap,configuration:{DummyChapterDuration:0}}),contextLoaders);
  const loadContext=Object.assign(async (...args: Parameters<typeof baseLoad>)=>{
    const loaded=await baseLoad(...args);
    const libraryOptions={...defaultLibraryOptions(),EnableEmbeddedTitles:true};
    loaded.libraryOptions=libraryOptions;
    return loaded;
  },baseLoad);
  loadContext.withContext=async<Result>(reference: unknown,options: unknown,operation: (arg: Awaited<ReturnType<typeof loadContext>>) => Result): Promise<Awaited<Result>> =>{const loaded=await loadContext((reference as null | string | { Id: string; }),(options as undefined | import('../../src/library/metadata-context.js').LibraryContextOptions));try{return await operation(loaded);}finally{await loaded.dispose();}};
  itemCreation=attachMetadataItemCreation({store,library,linkedChildren,loadContext});
  service=new ProbeService({store,vfs,identityMap,loadContext,library,mediaEncoder:await createTestMediaEncoder(t)});
  const result=await service.refresh(id.replaceAll('-','').toLowerCase(),{force:true,replaceAllMetadata:true});
  assert.deepEqual(result.externalStreamFailures,[]);
  const loaded=await loadContext(id), streams=await db.rows('MediaStreamInfos',{where:{ItemId:id},orderBy:[{column:'StreamIndex',direction:'ASC'}]});
  assert.equal(loaded.item.Name,'Embedded title');assert.equal(loaded.item.Overview,'Locked overview');assert.equal(loaded.item.ProductionYear,2024);
  assert.equal(fixtureValue(loaded, "item", "OfficialRating"),'PG');assert.deepEqual(loaded.item.Genres,['Drama','Comedy']);assert.deepEqual(fixtureValue(loaded, "item", "Studios"),['Studio A','Studio B']);
  assert.deepEqual((loaded.context.people as ReadonlyArray<{ Name: unknown }>).map((person: { Name: unknown })=>person.Name),['Actor A','Actor B']);
  for (const name of ['Actor A','Actor B']) {
    const person=(await db.rows('BaseItems',{where:{Id:loaded.personIdentity(name).Id}}))[0];
    assert.equal(person.Type,'MediaBrowser.Controller.Entities.Person');
    assert.equal(person.Name,name);
    assert.notEqual(person.DateLastSaved,null);
  }
  assert.deepEqual(streams.map(stream=>[stream.StreamIndex,stream.StreamType,stream.IsExternal]),[[0,2,true],[1,0,true],[2,1,false]]);
  assert.equal(streams[0].IsForced,true);assert.equal(streams[0].Language,'eng');assert.equal(streams[1].IsDefault,true);
  assert.equal(streams[0].Path,'Z:\\ProbeFixture\\movie.en.forced.srt');
  const chapters=await db.rows('Chapters',{where:{ItemId:id},orderBy:[{column:'ChapterIndex',direction:'ASC'}]});
  assert.deepEqual(chapters.map(chapter=>[chapter.Name,chapter.StartPositionTicks]),[['Chapter 1',0n],['Second',1000000n]]);
  const saved=(await db.rows('BaseItems',{where:{Id:id}}))[0];
  const data=JSON.parse(saved.Data!);assert.equal(Object.hasOwn(data,'Unknown'),false,'typed native JSON drops undeclared extension data');assert.equal(data.DefaultVideoStreamIndex,2);assert.deepEqual(data.AudioFiles,['Z:\\ProbeFixture\\movie.en.default.flac']);assert.equal(data.SubtitleFiles.length,1);
  assert.equal(result.sourceConsistency,'versioned');
  assert.equal((await service.refresh(id,{replaceAllMetadata:true})).reason,'unchanged-version');
  const target=path.join(directory,'return.db');await exportCurrentSqlite(db,target,{testOnlyAllowSyntheticEnvelope:true});
  const back=new SqliteDatabase(target,{readOnly:true});try {assert.deepEqual(await databaseDigest(back),await databaseDigest(db));}finally{back.close();}
  if(process.env.MEDIAMANAGER_PROBE_EVIDENCE){const evidence=path.join(process.env.MEDIAMANAGER_PROBE_EVIDENCE,mode);await mkdir(evidence,{recursive:true});await exportCurrentSqlite(db,path.join(evidence,'return.db'),{testOnlyAllowSyntheticEnvelope:true});await writeFile(path.join(evidence,'expected.json'),JSON.stringify({item:{Name:loaded.item.Name,Overview:loaded.item.Overview,ProductionYear:loaded.item.ProductionYear,OfficialRating:fixtureValue(loaded, "item", "OfficialRating"),Genres:loaded.item.Genres,Studios:fixtureValue(loaded, "item", "Studios"),DefaultVideoStreamIndex:data.DefaultVideoStreamIndex,SubtitleFiles:data.SubtitleFiles,AudioFiles:data.AudioFiles},streams,chapters},(_,v)=>typeof v==='bigint'?String(v):v,2));}
  await adapter.delete('/movie.en.forced.srt');
  assert.equal((await service.refresh(id)).changed,true);assert.equal((await db.rows('MediaStreamInfos',{where:{ItemId:id}})).some(stream=>stream.StreamType===2),false);
  const creationTime = '2024-04-15T10:10:00Z';
  const remux = await prepareFrozenVideo(directory, { name: 'remux', metadata: { creation_time: creationTime }, signal: t.signal });
  const recordedCreation = remux.probe.format.tags?.creation_time;
  assert.ok(typeof recordedCreation === 'string');
  assert.equal(new Date(recordedCreation).toISOString(), new Date(creationTime).toISOString());
  await adapter.write('/movie.mkv', remux.bytes);
  await db.update('BaseItems', { Id: id }, { ProductionYear: 1999, PremiereDate: null });
  await service.refresh(id, { force: true, replaceAllMetadata: true });
  const [refreshedMovie] = await db.rows('BaseItems', { where: { Id: id }, columns: ['ProductionYear', 'PremiereDate'] });
  assert.equal(Number(refreshedMovie.ProductionYear), 1999);
  assert.equal(refreshedMovie.PremiereDate, null);
  await db.update('BaseItems',{Id:id},{IsLocked:true,Name:'Locked name',OfficialRating:'Locked rating'});
  await service.refresh(id,{force:true,replaceAllMetadata:true});
  assert.equal((await db.rows('BaseItems',{where:{Id:id}}))[0].Name,'Locked name');
  assert.equal((await db.rows('BaseItems',{where:{Id:id}}))[0].OfficialRating,'Locked rating');
});

test('external VobSub pairing is exact and bridge access stays within explicitly leased siblings',async t=>{
  const registry=new StorageRegistry();registry.registerType('memory',()=>new MemoryStorageAdapter());const adapter=await registry.createInstance('fixture','memory',{});
  const vfs=new VirtualFileSystem(registry);vfs.mount({path:'/media',instanceId:'fixture',capabilities:{}});const bridge=new ProbeReadBridge(vfs);t.after(async()=>{await bridge.close();await registry.close();});
  for(const filename of ['movie.mkv','movie.en.idx','movie.en.sub','movie.fr.idx','movie.jp.sub','movie.Case.idx','movie.case.sub','secret.txt'])await adapter.write!('/'+filename,Buffer.from(filename));
  const candidates=await externalCandidates(vfs,'/media/movie.mkv','Z:\\Fixture\\movie.mkv');
  assert.deepEqual(candidates.map(file=>file.name),['movie.en.idx','movie.jp.sub','movie.case.sub']);
  const lease=await bridge.lease('/media/movie.en.idx',{relatedPaths:['/media/movie.en.sub']});
  assert.equal(await(await fetch(lease.url)).text(),'movie.en.idx');assert.equal(await(await fetch(lease.url.replace('.idx','.sub'))).text(),'movie.en.sub');
  assert.equal((await fetch(new URL('secret.txt',lease.url))).status,404);assert.equal((await fetch(new URL('../secret.txt',lease.url))).status,404);
  await adapter.write!('/movie.en.sub',Buffer.from('changed'));assert.equal((await fetch(lease.url.replace('.idx','.sub'))).status,412);
  await adapter.write!('/pair.IdX',Buffer.from('# VobSub index file, v7 (do not modify this line!)\nsize: 720x480\npalette: 000000, ffffff, 808080, c0c0c0, 000000, 000000, 000000, 000000, 000000, 000000, 000000, 000000, 000000, 000000, 000000, 000000\nid: en, index: 0\ntimestamp: 00:00:01:000, filepos: 000000000\nid: fr, index: 1\ntimestamp: 00:00:02:000, filepos: 000000000\n'));
  await adapter.write!('/pair.sUb',Buffer.alloc(2048));
  const probed=await probeRaw(bridge,'/media/pair.IdX',{executable:validationExecutable('ffprobe'),relatedPaths:['/media/pair.sUb']});
  assert.deepEqual((probed!.raw.streams as Array<Record<string, unknown>>).map((stream: Record<string, unknown>)=>[stream.codec_name,fixtureValue(stream.tags, "language")]),[['dvd_subtitle','en'],['dvd_subtitle','fr']]);
  const data = '/media/pair.sUb';
  const version = (await vfs.stat(data)).version;
  const pair = await bridge.lease('/media/pair.IdX', { vobSub: { path: data, version } });
  try {
    assert.match(pair.url, /\/[a-f0-9]{64}\/subtitle\.idx$/u);
    assert.match(await (await fetch(pair.url)).text(), /id: fr, index: 1/u);
    assert.equal((await fetch(new URL('pair.sUb', pair.url))).status, 404);
    assert.deepEqual(Buffer.from(await (await fetch(new URL('subtitle.sub', pair.url))).arrayBuffer()), Buffer.alloc(2048));
  } finally { await pair.release(); }
  await assert.rejects(bridge.lease('/media/pair.IdX', { vobSub: { path: '/media/movie.en.sub' } }), { code: 'invalid-path' });
  await assert.rejects(bridge.lease('/media/pair.IdX', { vobSub: { path: data, version: 'obsolete' } }), { code: 'version-changed' });
  const burnSource = new SubtitleBurnSource({ vfs, identityMap: { resolve: ({ identityPath }) => identityPath! } });
  for (const file of ['/media/pair.IdX', '/media/pair.sUb']) {
    const staged = await stageSubtitleBurn(burnSource, {}, { Path: file, Codec: 'dvdsub', IsExternal: true }, undefined, t.signal);
    try {
      assert.match(await readFile(path.join(staged!.cwd, 'subtitle.idx'), 'utf8'), /VobSub index file/u);
      assert.deepEqual(await readFile(path.join(staged!.cwd, 'subtitle.sub')), Buffer.alloc(2048));
    } finally { await staged!.release(); }
  }
  await adapter.write!('/pair.SuB', Buffer.from('second spelling'));
  await assert.rejects(stageSubtitleBurn(burnSource, {}, { Path: '/media/pair.IdX', Codec: 'dvdsub', IsExternal: true }, undefined, t.signal), { code: 'not-found' });
});

test('dummy chapters and disabled chapter refresh follow native duration gates',()=>{
  assert.deepEqual(normalizeProbeChapters([],{runtime:250000000n,dummyChapterDuration:10,hasVideo:true})!.map(chapter=>chapter.StartPositionTicks),[0n,100000000n]);
  assert.deepEqual(normalizeProbeChapters([],{runtime:1n,dummyChapterDuration:10,hasVideo:true})!.map(chapter=>chapter.StartPositionTicks),[0n]);
  assert.equal(normalizeProbeChapters([],{mode:'ValidationOnly'}),null);
  assert.throws(()=>normalizeProbeChapters([],{runtime:432000000001n,dummyChapterDuration:10,hasVideo:true}),RangeError);
});
