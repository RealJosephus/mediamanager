import { saveMetadataItem } from './save-item.js';
import { metadataSortName } from './sort-cache.js';
import { tableDefinition } from '../database/model.js';
import { EMPTY_ID, MIN_DATE, cleanValue, guid, mapRecord } from '../library/records.js';
import { createMetadataChildren } from '../library/metadata-children.js';
import { persistItemRelations } from '../library/item-relations.js';
import { createPresentationUniqueKey } from '../library/presentation-key.js';
import { formatComposite } from '../core/composite-format.js';
import type { PostgresRow } from '../database/postgres-contracts.js';
import type { NativeItemEntity } from '../library/native-item-entity.js';
import type { PostgresLinkedChildrenStore } from '../library/postgres-linked-children.js';
import type { MetadataChildrenLibrary } from '../library/metadata-children.js';
import type { StorageTimestamp } from '../storage/contracts.js';
import type { MetadataLogger } from './contracts.js';
import type { MetadataContextLoader, MetadataLoaded, MetadataLoadOptions } from './loaded-context.js';
import type { MetadataStore } from './persistence.js';
import type { MetadataChildSequence } from '../library/metadata-child-sequence.js';
import type { MetadataRefreshOptions } from './refresh-contracts.js';
import type { SeriesItemSequence, SeriesLifecycleState, SeriesNamingContext } from './series-lifecycle.js';
import type { MetadataUpdateHost } from './update-host.js';

type Awaitable<Value> = Value | PromiseLike<Value>;
type SeriesLibraryOptions = NonNullable<MetadataLoaded['libraryOptions']> & SeriesLifecycleState['libraryOptions'] & {
  SeasonZeroDisplayName?: string | null;
};
export type LoadedSeriesMetadata = MetadataLoaded & Pick<SeriesNamingContext, 'parents' | 'resolveSeries' | 'resolveSeason'> & {
  libraryOptions: SeriesLibraryOptions;
  localizedText(key: 'NameSeasonUnknown' | 'NameSeasonNumber'): string;
  getNewItemId(path: string, type: string): string;
  libraryRuntimeOptions?: Parameters<typeof metadataSortName>[1];
  globalOptions?: NonNullable<MetadataLoaded['globalOptions']> & { DisplaySpecialsWithinSeasons?: boolean | null };
  metadataConfiguration?: object | null;
};
type SeriesReference = Parameters<MetadataContextLoader>[0];
export interface SeriesContextLoader extends MetadataContextLoader {
  (id: SeriesReference, options?: MetadataLoadOptions): Awaitable<LoadedSeriesMetadata>;
  withContext<Result>(id: SeriesReference, options: MetadataLoadOptions,
    operation: (loaded: LoadedSeriesMetadata) => Awaitable<Result>): Awaitable<Result>;
  library: MetadataChildrenLibrary & { deleteItem(item: NativeItemEntity, options: { DeleteFileLocation: false }, user: undefined, report: false): unknown };
  linkedChildren?: PostgresLinkedChildrenStore;
}
interface SeriesLifecycleHostOptions {
  store: MetadataStore;
  loadContext: SeriesContextLoader;
  updates: MetadataUpdateHost;
  externalData?: unknown;
  refresh(id: string, options: MetadataRefreshOptions): unknown;
  itemCreation?: {
    registerItem(item: NativeItemEntity): unknown;
    getItemById(id: string): Awaitable<NativeItemEntity | null | undefined>;
  };
  logger?: MetadataLogger;
  now(): StorageTimestamp;
}

const emptyRow = () => Object.fromEntries(tableDefinition('BaseItems').columns.filter(column => !column.generated).map(column => [column.name,
  column.nullable ? null : column.clrType === 'bool' ? false : column.type === 'TEXT' ? '' : column.clrType === 'long' ? 0n : 0]));

export class SeriesMetadataLifecycleHost {
  declare readonly store: MetadataStore;
  declare readonly loadContext: SeriesContextLoader;
  declare readonly updates: MetadataUpdateHost;
  declare readonly externalData: unknown;
  declare readonly refresh: SeriesLifecycleHostOptions['refresh'];
  declare readonly itemCreation: SeriesLifecycleHostOptions['itemCreation'];
  declare readonly logger: MetadataLogger | undefined;
  declare readonly now: SeriesLifecycleHostOptions['now'];
  constructor({ store, loadContext, updates, externalData, refresh, itemCreation, logger, now }: SeriesLifecycleHostOptions) {
    Object.assign(this, { store, loadContext, updates, externalData, refresh, itemCreation, logger, now });
  }

  async load(series: NativeItemEntity): Promise<LoadedSeriesMetadata & Omit<SeriesLifecycleState, 'recursive'> & { recursive(): Promise<MetadataChildSequence> }> {
    const loaded=await this.loadContext(series.Id,{draft:series,includeChildren:false});
    const factory=createMetadataChildren({store:this.store,library:this.loadContext.library,linkedChildren:this.loadContext.linkedChildren,get configuration(){return loaded.globalOptions;},libraryOptions:loaded.libraryOptions});
    const sequences = new Set<SeriesItemSequence>(); let closed=false;
    const own = async <Sequence extends SeriesItemSequence>(promise: Awaitable<Sequence>) => { const sequence=await promise; sequences.add(sequence); return sequence; };
    const contextFor = (item: NativeItemEntity) => this.loadContext.withContext(item.Id,{draft:item,includeChildren:false},context=>({parent:context.parent,parents:context.parents,resolveSeries:context.resolveSeries,resolveSeason:context.resolveSeason}));
    return {...loaded,get globalOptions(){return loaded.globalOptions;},get metadataConfiguration(){return loaded.metadataConfiguration;},contextFor,async findSeason(item: NativeItemEntity){const context=await contextFor(item),parent=context.parents.find(value=>value.Type==='Season');if(parent)return parent;
        const series=context.resolveSeries(item);if(!series||item.ParentIndexNumber==null)return null;
        const children=await own(factory.physical(series));for await(const page of children.pages())for(const child of page)if(child.Type==='Season'&&child.IndexNumber===item.ParentIndexNumber)return child;return null;},
      presentationUniqueKey:series.PresentationUniqueKey??createPresentationUniqueKey(series,loaded),
      children:()=>own(factory.physical(series)),recursive:()=>own(factory.recursive(series)),seriesEpisodes:()=>own(factory.seriesEpisodes(series)),seasonEpisodes:(season: NativeItemEntity)=>own(factory.seasonEpisodes(season,{series})),
      async close(){if(closed)return;closed=true;const failures=[];for(const sequence of sequences)try{await sequence.close();}catch(error){failures.push(error);}try{await loaded.dispose();}catch(error){failures.push(error);}if(failures.length)throw new AggregateError(failures,'Series lifecycle state release failed.');}
    };
  }

  async update(item: NativeItemEntity, reason: number, signal?: AbortSignal){return this.loadContext.withContext(item.Id,{draft:item,includeChildren:false},loaded=>saveMetadataItem(this.updates,loaded,{Item:item,People:null},reason,{signal}));}

  async remove(item: NativeItemEntity){
    if(!['Episode','Season'].includes(item.Type))throw new TypeError('Obsolete TV cleanup requires an Episode or Season.');
    // SeriesMetadataService uses ordinary LibraryManager.DeleteItem. That
    // lifecycle owns version promotion, reference rerouting and cache/events
    // as well as the metadata files and SQL deletion.
    return this.loadContext.library.deleteItem(item,{DeleteFileLocation:false},undefined,false);
  }

  async createSeason(series: NativeItemEntity, number: number | null, loaded: LoadedSeriesMetadata & SeriesLifecycleState, signal?: AbortSignal) {
    const name = number == null ? loaded.localizedText('NameSeasonUnknown') : number === 0 ? loaded.libraryOptions.SeasonZeroDisplayName
      : formatComposite(loaded.localizedText('NameSeasonNumber'), [number]);
    const nativeType = 'MediaBrowser.Controller.Entities.TV.Season';
    const Id = guid(loaded.getNewItemId(guid(series.Id) + String(number ?? -1) + (name ?? ''), nativeType));
    const date = this.now();
    const parents = [series, ...loaded.parents], collectionFolders = loaded.collectionFolders;
    const top=parents.find((item,index)=>['BasePluginFolder','Channel'].includes(item.Type)||item.CollectionType==='livetv'||parents[index+1]?.Type==='AggregateFolder');
    const row: PostgresRow = { ...emptyRow(), Id, Type: nativeType, Name: name, IndexNumber: number, IsFolder: true, IsVirtualItem: false,
      ParentId: series.Id, SeriesId: series.Id, SeriesName: series.Name, SeriesPresentationUniqueKey: loaded.presentationUniqueKey,
      TopParentId: top?.Id ?? null, MediaType: 'Unknown', UnratedType: 'Series', DateCreated: date, DateModified: date,
      ChannelId: EMPTY_ID, Genres: '', Studios: '', Tags: '', ProductionLocations: '', Data: null };
    const season = mapRecord(row);
    if (!season) throw new TypeError('The season record could not be mapped.');
    season.ProviderIds = {}; season.LockedFields = [];
    season.DateLastRefreshed = season.DateLastSaved = MIN_DATE;
    // Native CreateItem maps the new entity immediately; it does not run the
    // metadata save host or stamp DateLastSaved until the subsequent refresh.
    row.CleanName = cleanValue(name);
    row.SortName = metadataSortName(season, loaded.libraryRuntimeOptions);
    await this.store.transaction(async db => {
      if ((await db.rows('BaseItems', { where: { Id } })).length) throw Object.assign(new Error('The new season identity is already in use.'), { status: 409 });
      await db.insert('BaseItems', row);
      await persistItemRelations(db, season, { parents, collectionFolders });
    });
    this.updates.reportItemAdded(season, series);
    this.itemCreation?.registerItem(season);
    await this.refresh(Id, { MetadataRefreshMode: 'Default', ImageRefreshMode: 'Default', IsAutomated: true, signal });
    return (await this.itemCreation?.getItemById(Id)) ?? season;
  }
}
