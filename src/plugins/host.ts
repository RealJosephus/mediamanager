import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { failureProperty, withCleanup } from '../core/operation-failure.js';
import { lowerInvariant, md5Guid } from '../core/identity.js';
import { captureOutboundScope } from '../network/outbound-dispatcher.js';
import { validateMetadataExtension } from '../metadata/registry.js';
import { pluginSettingsDocument, pluginSettingOverrides } from './settings.js';
import { acquireOperationLease } from '../migration/operation-lease.js';
import { isLiveTvExtensionKind, liveTvDeviceProfiles, liveTvSignalPositions, validateLiveTvExtension, validateLiveTvResult, validateLiveTvStreamRequest,
  validateOwnedLiveTvStream } from './live-tv-contract.js';
import { inspectPackage, stagePackage, stageInstalledPackage, stageInspectedPackage, verifyRelease, installedImage, imageType, maxPluginPackageBytes, physicalDirectory, officialPackagesPath, validPluginId, nativePluginVersion } from './package.js';
import { builtinUrl, compatiblePluginAbi, directoryInstallation, PluginCatalog, pluginGuid, pluginManifest,
  repositoryIdentity, updateAddress, updateRepository, type PluginRepositories, type InstallationInfo,
  type InstalledSelection } from './repository.js';
import { createConfigurationBinding } from '../core/plugin-configuration.js';
import { metadataLifecycleAccess } from './metadata-lifecycle.js';
import { fileAccess } from './file-access.js';
import { buildPluginCapabilities, type PluginCapabilities, type PluginConfigurationPage } from './plugin-context.js';
import type { PluginFrameSource, PluginMediaFramesCapability } from './media-frames.js';
import { scopedArchives } from './archives.js';
import { scopedMemberLinks } from './member-links.js';
import { activeSegmentServices, activeTunerAccess, libraryAccess, userDataAccess } from './domain-capabilities.js';
import { segmentProvider, SegmentProviderRegistry, type SegmentProviderActivation } from './segment-providers.js';
import { hostedPlaybackObserver, type HostedPlaybackObserver } from './playback-observer.js';
import { hostedLibraryObserver, type HostedLibraryObserver } from './library-observer.js';
import { PluginPageRegistry } from './configuration-pages.js';
import { hostedSimilarProvider } from './similar-provider.js';
import { hostedSearchProvider, type HostedSearchProvider } from './search-provider.js';
import { hostedRecordingNfoProvider, type HostedRecordingNfoProvider } from './recording-nfo.js';
import { hostedLocalImageProvider, type HostedLocalImageProvider } from '../metadata/local-images.js';
import { hostedItemResolver, type HostedItemResolver } from './item-resolver.js';
import { hostedAuthenticationProvider, hostedPasswordResetProvider,
  type HostedAuthenticationProvider, type HostedPasswordResetProvider } from './account-provider.js';
import { copyIntroReferences, pluginIntroInput, pluginTaskInput } from './extension-inputs.js';
import { pluginRouteMethods, type PluginExtensionMap } from './extension-contracts.js';
import type { PluginMetadataContextProvider, PluginMetadataContribution, PluginImageRequest } from './metadata-context.js';
import { activationStateStore } from './plugin-state-store.js';
import { lyricSignalPositions, validateLyricExtension, copyLyricProviderResult } from '../lyrics/contract.js';
import { subtitleSignalPositions, validateSubtitleExtension, copySubtitleProviderResult } from '../playback/remote-subtitles.js';
import { storageOwnership } from '../storage/ownership.js';
import { instanceSettings } from '../storage/instance-settings.js';
import type { Dirent } from 'node:fs';
import type { OperationLease } from '../migration/operation-lease.js';
import type { RouteExtension } from '../http/application.js';
import type { IntroProvider } from '../library/intro-providers.js';
import type { LyricExtension } from '../lyrics/contract.js';
import type { MetadataExtension } from '../metadata/registry.js';
import type { SubtitleExtension } from '../playback/remote-subtitles.js';
import type { StorageExtension } from '../storage-bootstrap.js';
import type { ScheduledTaskManager } from '../tasks/scheduled-task-manager.js';
import type { SegmentProvider } from '../tasks/provider-tasks.js';
import type { ChannelProvider, LiveTvExtensionKind, OwnedLiveTvStream } from './live-tv-contract.js';
import type { LiveTvListingsProvider } from './listings-provider-types.js';
import type { LiveTvTunerLease, LiveTvTunerProvider } from './tuner-provider-types.js';
import type { InspectedPluginPackage, PluginPackageDescriptor, StoredPluginPackageDescriptor } from './package.js';

type PluginFields = Record<PropertyKey, unknown>;
type Disposer = () => unknown;
type Awaitable<T> = T | PromiseLike<T>;
type SignalPositions = Readonly<Partial<Record<PropertyKey, number>>>;
type WrapKind = PluginExtensionKind | 'adapter' | 'resource';
type PluginExtensionKind = keyof PluginExtensionMap;
type LiveSharing = NonNullable<OwnedLiveTvStream['sharing']>;
const kinds: ReadonlySet<unknown> = new Set(Object.keys({
  authentication: true, passwordReset: true, recordingNfo: true, itemResolver: true, playbackObserver: true,
  libraryObserver: true, localImage: true,
  metadata: true, similar: true, search: true, intro: true, mediaSegment: true, storage: true, task: true, route: true,
  configurationPage: true, context: true, tuner: true, listings: true, channel: true, lyric: true, subtitle: true,
} satisfies Record<PluginExtensionKind, true>));
const error = (status: number, message: string) => Object.assign(new Error(message),{status,statusCode:status});
const object = (value: unknown): value is PluginFields => value !== null && typeof value==='object' && !Array.isArray(value);
const fields = (value: unknown): PluginFields => Object(value);
const clone = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
const detachedProviders: Readonly<Partial<Record<WrapKind, {
  positions: SignalPositions;
  copy(method: PropertyKey, result: unknown): unknown;
}>>> = {
  lyric: { positions: lyricSignalPositions, copy: copyLyricProviderResult },
  subtitle: { positions: subtitleSignalPositions, copy: copySubtitleProviderResult },
};
const signals: SignalPositions = { getMetadata:1, search:1, fetch:1, hasChanged:1, save:1, writeManagedFile:2, prepareSave:1, validateSave:1, preflight:1,
  getImages:1, getImage:1, getImageResponse:1, getIntros:1, run:0, extractMissing:0, enrich:1, handle:0, create:1 };
const cursorSignals: SignalPositions = { getItems: 2, getReferences: 2, search: 1 };
const accountSignals: SignalPositions = { authenticate: 2, changePassword: 2, start: 1, deliver: 2 };
const storageSignals: SignalPositions = {stat:1,getSpace:1,listPage:1,openRead:1,openReadSnapshot:1,openResponse:1,write:2,mkdir:1,delete:1,rename:2,health:0,fileStat:1,openFile:2,watch:1};

const callFunction = (() => {}).call;
const callable = (value: unknown): value is (...args: unknown[]) => unknown => typeof value === 'function';
function callMember(receiver: unknown, key: PropertyKey, args: readonly unknown[] | (() => readonly unknown[]), optional = false): unknown {
  if (receiver == null && !optional) throw new TypeError(`Cannot read properties of ${receiver} (reading '${String(key)}')`);
  const member = fields(receiver)[key];
  if (member == null && optional) return;
  const parameters = typeof args === 'function' ? args() : args;
  if (!callable(member)) throw new TypeError(`Plugin member ${String(key)} is not callable.`);
  return callFunction.call(member, receiver, ...parameters);
}

function pluginObject(value: unknown): object {
  if (value !== null && (typeof value === 'object' || typeof value === 'function')) return value;
  if (value == null) throw new TypeError('Cannot convert undefined or null to object');
  return Object(value);
}

function scopedSignal(signal: unknown, scope: AbortSignal): AbortSignal {
  if (!signal) return scope;
  if (!(signal instanceof AbortSignal)) throw Object.assign(new TypeError('A plugin signal must be an AbortSignal.'), { code: 'ERR_INVALID_ARG_TYPE' });
  return AbortSignal.any([signal, scope]);
}

function failureMessage(value: unknown): unknown {
  if (value == null) throw new TypeError(`Cannot read properties of ${value} (reading 'message')`);
  return fields(value).message;
}

function resourceFailure(failures: readonly unknown[], message: string) {
  const primary=failures[0];
  const details=fields(primary), description=details.message ?? message;
  return Object.assign(new AggregateError(failures,String(description),{cause:primary}),
    Object.fromEntries(['code','status','statusCode'].filter(key=>details[key]!==undefined).map(key=>[key,details[key]])));
}

async function closeAfterFailure(primary: unknown, close: Disposer, message: string): Promise<never> {
  try{await close();}catch(cleanup){throw resourceFailure([primary,cleanup],message);}
  throw primary;
}

async function atomicJson(filename: string, value: unknown) {
  const temporary = filename + '.' + randomUUID() + '.tmp';
  const file = await fs.open(temporary, 'wx', 0o600);
  let published = false;
  return withCleanup(async () => {
    await withCleanup(async () => {
      await file.writeFile(JSON.stringify(value, null, 2) + '\n');
      await file.sync();
    }, [() => file.close()], 'Plugin state writing and closing failed.');
    for (let attempt = 0; ; attempt++) {
      try { await fs.rename(temporary, filename); published = true; return; }
      catch (error) {
        if (process.platform !== 'win32' || attempt >= 4) throw error;
        const code = failureProperty(error, 'code');
        if (code !== 'EACCES' && code !== 'EBUSY' && code !== 'EPERM') throw error;
        await delay(25 * (attempt + 1));
      }
    }
  }, [() => published ? undefined : fs.rm(temporary, { force: true })], 'Plugin state publication and cleanup failed.');
}

const retainedLiveFailureLimit = 64;

class PluginScope {
  #outbound = captureOutboundScope();
  readonly segmentProviders: SegmentProviderActivation;
  constructor(registry = new SegmentProviderRegistry()) {
    this.segmentProviders = registry.activation();
  }
  #admission = Promise.withResolvers<boolean>();
  controller = new AbortController();
  pending = new Set<Promise<unknown>>();
  disposers: Disposer[] = [];
  closeFailures: unknown[] = [];
  liveCloseFailures: unknown[] = [];
  omittedLiveFailures = 0;
  resources = new Set<Disposer>();
  directories = new Set<() => Promise<void>>();
  liveSharing = new WeakMap<LiveSharing, { sourceId: string; tunerHostId: string | null; facade: LiveSharing }>();
  active = true;
  admitted = false;
  admission = Object.freeze({ isAdmitted: () => this.admitted, whenAdmitted: () => this.#admission.promise });
  admit() {
    this.admitted = true;
    this.#admission.resolve(true);
  }
  beginClose() {
    this.active = false;
    this.admitted = false;
    this.controller.abort();
    this.#admission.resolve(false);
  }
  own(dispose: Disposer) {
    if(this.active)this.disposers.push(dispose);
    else this.track(Promise.resolve().then(dispose).catch(cause=>this.closeFailures.push(cause)));
  }
  track<T>(value: PromiseLike<T>): Promise<Awaited<T>>;
  track(value: unknown): unknown;
  track(value: unknown): unknown {
    if (!value || typeof fields(value).then !== 'function') return value;
    const promise=Promise.resolve(value); this.pending.add(promise);
    void promise.then(()=>this.pending.delete(promise),()=>this.pending.delete(promise)); return promise;
  }
  call(target: object, key: PropertyKey, args: unknown[], signalPositions: SignalPositions = signals, iterate = true): unknown {
    if(!this.active || !this.admitted && key !== 'create')throw error(503,'The plugin is unavailable.');
    args=[...args]; const position=Object.hasOwn(signalPositions,key) ? signalPositions[key] : undefined;
    if(position!==undefined && signalPositions===cursorSignals) {
      const caller = args[position];
      const signal = scopedSignal(caller,this.controller.signal);
      signal.throwIfAborted();
      args[position]=signal;
      const result=this.#outbound(()=>callMember(target,key,args));
      const admit = (batch: unknown) => this.#iterator(batch,signal,caller instanceof AbortSignal ? caller : undefined);
      // Similarity and search providers may acquire their cursor asynchronously.
      // Hold the activation until a late cursor is either admitted or returned.
      return typeof fields(result).then==='function' ? this.track(Promise.resolve(result).then(admit)) : admit(result);
    }
    if(position!==undefined) {
      const options=fields(args[position]); args[position]={...options,signal:scopedSignal(options.signal,this.controller.signal)};
    }
    const result=this.#outbound(()=>callMember(target,key,args));
    if(iterate&&fields(result)[Symbol.asyncIterator])return this.#iterator(result,this.controller.signal);
    return this.track(result);
  }
  #iterator(result: unknown, signal: AbortSignal, caller?: AbortSignal) {
      const asynchronous = typeof fields(result)[Symbol.asyncIterator] === 'function';
      if (typeof result === 'string' || !asynchronous && typeof fields(result)[Symbol.iterator] !== 'function') {
        throw new TypeError('A plugin provider must return an iterable result.');
      }
      const scope=this,iterator=callMember(result,asynchronous ? Symbol.asyncIterator : Symbol.iterator,[]);
      let closing: Promise<unknown> | undefined,done=false;
      const release=()=>{
        done=true;scope.resources.delete(close);
        caller?.removeEventListener('abort',cancel);
      };
      const close=(value?: unknown): Promise<unknown>=>closing??=(async()=>{
        release();
        return await callMember(iterator,'return',[value],true)??{done:true,value};
      })();
      const cancel=()=>{
        scope.track(close().catch(cause=>scope.closeFailures.push(cause)));
      };
      if(signal.aborted || !scope.active || !scope.admitted) {
        return closeAfterFailure(signal.reason ?? error(503,'The plugin is unavailable.'),close,
          'A plugin iterator could not be admitted and cleanup failed.');
      }
      scope.resources.add(close);
      caller?.addEventListener('abort',cancel,{once:true});
      const advance=(method: 'next' | 'throw', args: unknown[])=>{
        if(!scope.active||!scope.admitted)return Promise.reject(error(503,'The plugin is unavailable.'));
        if(signal.aborted)return Promise.reject(signal.reason);
        if(done)return Promise.resolve({done:true});
        return scope.track(Promise.resolve().then(()=>{
          signal.throwIfAborted();
          return scope.#outbound(()=>callMember(iterator,method,args));
        }).then(async value=>{
          signal.throwIfAborted();
          if(value == null) throw new TypeError(`Cannot read properties of ${value} (reading 'done')`);
          if(fields(value).done)release();
          if (asynchronous) return value;
          const entry = await fields(value).value;
          signal.throwIfAborted();
          return {done:Boolean(fields(value).done),value:entry};
        }).catch(cause=>closeAfterFailure(cause,close,'A plugin iterator and its cleanup failed.')));
      };
      return {[Symbol.asyncIterator](){return this;},next:(...args: unknown[])=>advance('next',args),
        return:(value?: unknown)=>scope.track(close(value)),throw:(cause: unknown)=>typeof fields(iterator).throw==='function'
          ?advance('throw',[cause]):scope.track(closeAfterFailure(cause,close,'A plugin iterator rejection and its cleanup failed.'))};
  }
  sharingCapability(resource: LiveSharing, sourceId: string, tunerHostId: string | null, deviceProfiles?: readonly string[]): LiveSharing {
    const existing=this.liveSharing.get(resource);
    if(existing){if(existing.sourceId!==sourceId||existing.tunerHostId!==tunerHostId)throw new TypeError('A shared input cannot change source or tuner host identity.');return existing.facade;}
    const scope=this,facade=Object.freeze({
      get enabled(){return scope.active&&scope.admitted&&resource.enabled===true;},
      retain(options: { signal?: AbortSignal }={}) {
        if(!scope.active||!scope.admitted)throw error(503,'The plugin is unavailable.');
        const signal=options.signal?AbortSignal.any([options.signal,scope.controller.signal]):scope.controller.signal;
        signal.throwIfAborted();
        return scope.track(Promise.resolve().then(()=>{
          if(!scope.active||!scope.admitted||resource.enabled!==true)throw error(503,'The shared live input is unavailable.');
          signal.throwIfAborted();return resource.retain({...options,signal});
        }).then(child=>scope.liveStream(child,signal,sourceId,resource,tunerHostId,deviceProfiles)));
      },
    });
    this.liveSharing.set(resource,{sourceId,tunerHostId,facade});return facade;
  }
  async liveStream(resource: unknown, signal: AbortSignal, sourceId: string | undefined, sharing?: LiveSharing, tunerHostId?: string | null, deviceProfiles?: readonly string[]) {
    const scope=this;
    let closing: Promise<void> | undefined, iterator: unknown;
    const aborted=()=>{void close().catch(()=>{});};
    const closeLease=(retainFailure: boolean): Promise<void>=>{
      if(closing)return closing;
      scope.resources.delete(close);signal.removeEventListener('abort',aborted);
      closing=scope.track((async()=>{
        const results=await Promise.allSettled([
          Promise.resolve().then(()=>callMember(resource,'close',[],true)),
          Promise.resolve().then(()=>callMember(iterator,'return',[],true)),
        ]);
        const failures=results.filter(value=>value.status==='rejected').map(value=>value.reason);
        if(failures.length)throw resourceFailure(failures,'The live stream lease failed to close.');
      })().catch(cause=>{
        // Implicit byte-source cleanup can finish before the plugin owner shuts down.
        if (!scope.active || retainFailure && scope.liveCloseFailures.length < retainedLiveFailureLimit) scope.liveCloseFailures.push(cause);
        else if (retainFailure) scope.omittedLiveFailures++;
        throw cause;
      }));
      return closing;
    };
    const close=()=>closeLease(false);
    const closeStream=()=>closeLease(true);
    // Own even an invalid response before validation. Already admitted work
    // can acquire its upstream after plugin cancellation has begun.
    scope.resources.add(close);
    try {
      iterator=typeof fields(fields(resource).stream)[Symbol.asyncIterator]==='function'
        ?callMember(fields(resource).stream,Symbol.asyncIterator,[]):undefined;
      const owned=validateOwnedLiveTvStream(resource, deviceProfiles ? { deviceProfiles } : undefined);
      if(owned.mediaSource.Id!==sourceId)throw new TypeError('The opened live stream has a different source identity.');
      if(sharing&&owned.sharing!==sharing)throw new TypeError('A retained live stream must belong to the same shared input.');
      if(sharing&&owned.tunerHostId!==tunerHostId)throw new TypeError('A retained live stream must belong to the same tuner host.');
      if(!scope.active||!scope.admitted)throw error(503,'The plugin is unavailable.');
      signal.throwIfAborted();
      const available=()=>{if(closing||!scope.active||!scope.admitted)throw error(503,'The live stream lease is closed.');signal.throwIfAborted();};
      const stream=iterator&&{[Symbol.asyncIterator](){return this;},
        next(...args: unknown[]){return scope.track(Promise.resolve().then(()=>{available();return scope.#outbound(()=>callMember(iterator,'next',args));}).then(value=>{
          available();if(value == null)throw new TypeError(`Cannot read properties of ${value} (reading 'done')`);
          const entry=fields(value);
          if(!entry.done&&!(entry.value instanceof Uint8Array))throw new TypeError('A live stream body must yield bytes.');return value;
        }).catch(cause=>closeAfterFailure(cause,closeStream,'A live stream body and its cleanup failed.')).then(async value=>{
          if(fields(value).done)await closeStream();return value;
        }));},
        return(value?: unknown){return scope.track(close().then(()=>({done:true,value})));},
      };
      const lease=Object.freeze({mode:owned.mode,...(owned.profile===undefined?{}:{profile:owned.profile}),
        tunerHostId:owned.tunerHostId,mediaSource:structuredClone(owned.mediaSource),...(stream?{stream}:{}),
        ...(owned.sharing?{sharing:scope.sharingCapability(owned.sharing,sourceId,owned.tunerHostId,deviceProfiles)}:{}),close});
      signal.addEventListener('abort',aborted,{once:true});signal.throwIfAborted();
      return lease;
    } catch(cause) {
      return closeAfterFailure(cause,iterator?closeStream:close,'A live stream response was rejected and cleanup failed.');
    }
  }
  metadataContext(value: object): PluginMetadataContextProvider {
    if (!callable(fields(value).enrich)) throw new TypeError('A metadata context provider requires enrich.');
    const scope = this;
    const provider: PluginMetadataContextProvider = {
      enrich(input, options) {
        const signal = scopedSignal(options.signal, scope.controller.signal);
        signal.throwIfAborted();
        const result = scope.call(value, 'enrich', [input, { signal }], {}, false);
        return scope.track(Promise.resolve(result).then((contribution): PluginMetadataContribution | void => {
          signal.throwIfAborted();
          if (contribution === undefined) return;
          if (!object(contribution) || !callable(contribution.extraImagePaths)) {
            throw new TypeError('Expected a metadata context contribution.');
          }
          const copies = contribution.extraImagePaths;
          return Object.freeze({
            extraImagePaths(request: PluginImageRequest) {
              // An item context can outlive an activation or be reused after a
              // package reload. Do not retain the old extension as a live writer.
              if (!scope.active || !scope.admitted || signal.aborted) return [];
              const paths: unknown = copies.call(contribution, request);
              if (!Array.isArray(paths) || paths.some(path => typeof path !== 'string')) {
                throw new TypeError('Expected an array of extra image paths.');
              }
              return [...paths];
            },
          });
        }));
      },
    };
    return Object.freeze(provider);
  }
  wrap<Value extends object>(value: Value, kind?: WrapKind): Value;
  wrap(value: object, kind?: WrapKind): object {
    const scope=this, wrappers=new Map<PropertyKey, (...args: unknown[]) => unknown>();
    const liveTv=isLiveTvExtensionKind(kind)?liveTvSignalPositions[kind]:undefined;
    const profileOwner=kind==='tuner'||kind==='channel';
    const rawProfiles=profileOwner?liveTvDeviceProfiles(fields(value).deviceProfiles):undefined;
    const storageSettings=kind==='storage'?instanceSettings(fields(value).instanceSettings):undefined;
    const programEtagPrefix=kind==='listings'?fields(value).programEtagPrefix:undefined;
    // The native download route carries the provider identity, not a package
    // id. A plugin mutation must never retarget an already published result.
    const timedText = kind === 'subtitle' || kind === 'lyric'
      ? { name: fields(value).name, order: fields(value).order } : undefined;
    const types = kind === 'subtitle' ? fields(value).supportedMediaTypes : undefined;
    const mediaTypes = Array.isArray(types) ? Object.freeze([...types]) : types;
    let proxy: PluginFields;
    const detachedProvider = kind !== undefined && Object.hasOwn(detachedProviders,kind) ? detachedProviders[kind] : undefined;
    return proxy=new Proxy(Object.create(liveTv?null:Object.getPrototypeOf(value)),{get(_target,key){
      const target=value;
      if (timedText && (key === 'name' || key === 'order')) return timedText[key];
      if (kind === 'subtitle' && key === 'supportedMediaTypes') return mediaTypes;
      if(profileOwner&&key==='deviceProfiles')return rawProfiles;
      if(kind==='storage'&&key==='instanceSettings')return structuredClone(storageSettings);
      if(kind==='listings'&&key==='programEtagPrefix')return programEtagPrefix;
      if(kind==='adapter'&&key===storageOwnership)return ()=>{
        if(!scope.active||!scope.admitted)throw error(503,'The plugin is unavailable.');
        const owner=scope.#outbound(()=>new PluginScope());owner.admit();
        let closing: Promise<void> | undefined;
        const close=(): Promise<void>=>closing??=owner.close().finally(()=>scope.resources.delete(close));
        scope.resources.add(close);
        // Consumer disposal drains these continuations before the adapter is
        // unregistered. Ordinary calls still use the revoked plugin scope.
        return {adapter:owner.wrap(target,'adapter'),close};
      };
      const property: unknown=Reflect.get(target,key,target);
      if(key==='providers'&&!liveTv&&Array.isArray(property)) {
        const providers: readonly unknown[]=property;
        return providers.map(provider=>scope.wrap(pluginObject(provider)));
      }
      if(typeof property!=='function')return property;
      if(liveTv&&!Object.hasOwn(liveTv,key))return undefined;
      if((kind==='adapter'||kind==='resource')&&key==='close')return property.bind(target);
      if(!wrappers.has(key))wrappers.set(key,(...args)=>{
        if(kind==='task'&&key==='create'){
          const options = pluginTaskInput((args[0] ?? {}) as Parameters<typeof pluginTaskInput>[0]);
          return scope.call(target,key,[options],{},false);
        }
        if(kind==='intro'&&key==='getIntros'){
          const [item,options] = pluginIntroInput(...args as Parameters<typeof pluginIntroInput>);
          const signal = scopedSignal(options.signal, scope.controller.signal);
          if(!scope.active||!scope.admitted)throw error(503,'The plugin is unavailable.');
          signal.throwIfAborted();
          const result = scope.call(target,key,[item,{...options,signal}],{},false);
          return scope.track(Promise.resolve(result).then(batch=>copyIntroReferences(batch,signal)));
        }
        const detachedPosition=detachedProvider && Object.hasOwn(detachedProvider.positions,key) ? detachedProvider.positions[key] : undefined;
        if(detachedProvider&&detachedPosition!==undefined) {
          const callerSignal=fields(args[detachedPosition]).signal;
          const result=scope.call(target,key,args,detachedProvider.positions,false);
          return scope.track(Promise.resolve(result).then(result=>{
            if(!scope.active||!scope.admitted)throw error(503,'The plugin is unavailable.');
            scope.controller.signal.throwIfAborted();
            if(callerSignal!=null)callMember(callerSignal,'throwIfAborted',[]);
            return detachedProvider.copy(key,result);
          }));
        }
        if(liveTv) {
          if(!scope.active||!scope.admitted)throw error(503,'The plugin is unavailable.');
          const positions: SignalPositions=liveTv;
          const position=positions[key];
          const signal=scopedSignal(position===undefined?undefined:fields(args[position]).signal,scope.controller.signal);
          signal.throwIfAborted();
          if(kind==='listings'&&key==='downloadArtwork') {
            const options=fields(args[2]);
            // The download is part of this invocation, even if a provider
            // omits its own cancellation signal or returns before awaiting it.
            if(typeof options.download==='function')args[2]={...options,
              download:(credential?:string,caller?:AbortSignal)=>{
                signal.throwIfAborted();
                return scope.track(callMember(options,'download',[credential,scopedSignal(caller,signal)]));
              }};
          }
          let liveSourceId: string | undefined;
          if(key==='getChannelStream') {
            const options=fields(args[3]);
            validateLiveTvStreamRequest(args[0],args[1],args[2],{source:options.source,deviceProfiles:rawProfiles});
            const id=fields(fields(options.source).mediaSource).Id;
            if(typeof id==='string')liveSourceId=id;
          }
          const result=scope.call(target,key,args,positions,false);
          return scope.track(Promise.resolve(result).then(async result=>{
            if(kind==='tuner'&&key==='getChannelStream')return scope.liveStream(result,signal,liveSourceId,undefined,undefined,rawProfiles);
            if(!scope.active||!scope.admitted)throw error(503,'The plugin is unavailable.');
            signal.throwIfAborted();
            validateLiveTvResult(kind,String(key),result,rawProfiles ? { deviceProfiles: rawProfiles } : undefined);
            if(key==='getChannelStreamMediaSources'||key==='getChannelItemMediaInfo') {
              if (!Array.isArray(result)) throw new TypeError('A Live TV media source operation must return an array.');
              const sources: readonly unknown[]=result;
              return sources.map(value=>{
                const source=fields(value);
                return Object.freeze({mode:source.mode,
                  ...(source.profile===undefined?{}:{profile:source.profile}),mediaSource:structuredClone(source.mediaSource)});
              });
            }
            if(kind==='channel'&&(key==='getChannelItems'||key==='getChannelImage'))return structuredClone(result);
            return result;
          }));
        }
        const result=scope.call(target,key,args,kind==='adapter'?storageSignals:signals);
        if(kind==='storage'&&key==='create')return scope.track(Promise.resolve(result).then(adapter=>{
          const wrappedAdapter=scope.wrap(pluginObject(adapter),'adapter');
          if(!scope.active||scope.controller.signal.aborted){
            const close=()=>callMember(adapter,'close',[],true);
            return closeAfterFailure(error(503,'The plugin is unavailable.'),close,'A storage adapter could not be admitted and cleanup failed.');
          }
          return wrappedAdapter;
        }));
        if(kind==='adapter'&&(key==='watch'||key==='openRead'||key==='openReadSnapshot'||key==='openResponse'||key==='openFile')) {
          return scope.track(Promise.resolve(result).then(handle=>{
            if(!handle||typeof fields(handle).close!=='function')return handle;
            let closing: Promise<unknown> | undefined;
            const close=(): Promise<unknown>=>closing??=scope.track(Promise.resolve().then(()=>{
              scope.resources.delete(close);return callMember(handle,'close',[]);
            }));
            scope.resources.add(close);
            if(!scope.active||!scope.admitted||scope.controller.signal.aborted){
              return closeAfterFailure(error(503,'The plugin is unavailable.'),close,'A storage handle could not be admitted and cleanup failed.');
            }
            if(key==='watch')return scope.wrap({...fields(handle),close},'resource');
            return new Proxy(pluginObject(handle),{
              get(target,key){
                if(key==='close')return close;
                const value: unknown=Reflect.get(target,key,target);
                return typeof value==='function'?value.bind(target):value;
              },
            });
          }));
        }
        if(key==='prepareSave')return scope.track(Promise.resolve(result).then(prepared=>{
          let closing: Promise<unknown> | undefined;
          const close=(): Promise<unknown>=>closing??=scope.track(Promise.resolve().then(()=>{
            scope.resources.delete(close);
            if(prepared==null)throw new TypeError(`Cannot read properties of ${prepared} (reading 'close')`);
            return callMember(prepared,'close',[],true);
          }));
          scope.resources.add(close);
          if(!scope.active||!scope.admitted||scope.controller.signal.aborted){
            return closeAfterFailure(error(503,'The plugin is unavailable.'),close,'A prepared save could not be admitted and cleanup failed.');
          }
          return scope.wrap({...fields(prepared),close,async apply(...values: unknown[]){
            let result: unknown;
            try{result=await callMember(prepared,'apply',values);}catch(cause){return closeAfterFailure(cause,close,'A prepared save and its cleanup failed.');}
            await close();return result;
          }},'resource');
        }));
        return result;
      });
      return wrappers.get(key);
    },has(_target,key){return key in value&&(!liveTv||typeof fields(value)[key]!=='function'||Object.hasOwn(liveTv,key));},
      ownKeys(){return Reflect.ownKeys(value).filter(key=>!liveTv||typeof fields(value)[key]!=='function'||Object.hasOwn(liveTv,key));},
      getOwnPropertyDescriptor(_target,key){
        const descriptor=Reflect.getOwnPropertyDescriptor(value,key);if(!descriptor)return;
        if(liveTv){const wrapped=proxy[key];if(typeof descriptor.value==='function'&&wrapped===undefined)return;
          return {value:wrapped,writable:false,enumerable:descriptor.enumerable,configurable:true};}
        // Reflection must not expose the original method, accessor receiver
        // or unwrapped provider list after normal reads have been scoped.
        if ('value' in descriptor) return {value:proxy[key],writable:false,enumerable:descriptor.enumerable,configurable:true};
        return {get:descriptor.get&&(()=>proxy[key]),enumerable:descriptor.enumerable,configurable:true};
      }});
  }
  async close() {
    this.beginClose();
    const results: PromiseSettledResult<unknown>[]=[];
    while(this.resources.size||this.disposers.length||this.pending.size){
      results.push(...await Promise.allSettled([...this.resources,...this.disposers.splice(0).reverse()].map(dispose=>Promise.resolve().then(dispose))));
      while(this.pending.size)await Promise.allSettled([...this.pending]);
    }
    // Prepared writes and their readers need the original directory until
    // every pending callback and disposer has finished removing spool names.
    results.push(...await Promise.allSettled([...this.directories].map(close => close())));
    const failures=results.filter(r=>r.status==='rejected').map(r=>r.reason);
    const reported=new Set(failures);
    failures.push(...this.closeFailures,...this.liveCloseFailures.filter(cause=>!reported.has(cause)));
    if (this.omittedLiveFailures) failures.push(new Error(`${this.omittedLiveFailures} additional live stream cleanup failures were returned to readers.`));
    if(failures.length)throw new AggregateError(failures,'Plugin resources failed to close.');
  }
}

// New SDK capabilities must declare whether inactive package maintenance can
// use them. Activation-only services are exposed exclusively by wrappers below.
const capabilityLifetime = {
  liveTv: 'activation', liveTvSources: 'service', fileSystem: 'service', metadataFiles: 'service',
  users: 'service', userData: 'activation', library: 'activation', mediaSegments: 'activation', mediaAnalysis: 'activation',
  mediaFrames: 'activation', channelImages: 'activation', folderArtwork: 'activation', albumArtwork: 'activation',
  memberLinks: 'activation', imageSize: 'activation', archives: 'activation',
  metadata: 'service', metadataEnabled: 'service', folderValidationEnabled: 'service', seriesLifecycle: 'activation',
  itemCreation: 'activation', loadContext: 'activation',
  configuration: 'service', serverVersion: 'service',
} as const satisfies Record<keyof PluginCapabilities, 'service' | 'activation'>;

function metadataCapabilities(services: unknown, scope: PluginScope) {
  const userData = failureProperty(services, 'userData') as PluginCapabilities['userData'];
  const library = failureProperty(services, 'library') as PluginCapabilities['library'];
  return { ...metadataLifecycleAccess(services, scope), ...userData && { userData: userDataAccess(userData, scope) },
    ...library && { library: libraryAccess(library, scope) } };
}

function scopedCapabilities(capabilities: PluginCapabilities, scope?: PluginScope,
  lifecycle?: ReturnType<typeof metadataCapabilities>, tunerShutdown?: AbortSignal): PluginCapabilities {
  const frames = capabilities.mediaFrames;
  const channelImages = capabilities.channelImages;
  const folders = capabilities.folderArtwork, albums = capabilities.albumArtwork;
  const scoped: PluginCapabilities = { ...lifecycle };
  for (const name of Object.keys(capabilityLifetime) as (keyof PluginCapabilities)[]) {
    if (capabilityLifetime[name] !== 'service' || !Object.hasOwn(capabilities, name)) continue;
    if (name === 'fileSystem' && capabilities.fileSystem) {
      Object.defineProperty(scoped, name, { value: fileAccess(capabilities.fileSystem, scope ?? null), enumerable: true });
      continue;
    }
    // Read through the SDK projection so configuration remains live without
    // eagerly invoking any getters or copying internal property descriptors.
    Object.defineProperty(scoped, name, { get: () => capabilities[name], enumerable: true });
  }
  if (scope && capabilities.liveTv) Object.defineProperty(scoped, 'liveTv', {
    value: activeTunerAccess(capabilities.liveTv, scope, tunerShutdown), enumerable: true,
  });
  if (scope && capabilities.memberLinks) Object.defineProperty(scoped, 'memberLinks', {
    value: scopedMemberLinks(capabilities.memberLinks, scope), enumerable: true,
  });
  if (scope && capabilities.archives) Object.defineProperty(scoped, 'archives', {
    value: scopedArchives(capabilities.archives, scope), enumerable: true,
  });
  if (scope && (frames || capabilities.imageSize || channelImages || folders || albums || capabilities.mediaSegments || capabilities.mediaAnalysis)) {
    const run = <T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> =>
      scope.track(Promise.resolve().then(async () => {
        signal.throwIfAborted();
        const result = await operation();
        signal.throwIfAborted();
        return result;
      }));
    Object.assign(scoped, activeSegmentServices(capabilities, scope.segmentProviders, async (caller, operation) => {
      const signal = scopedSignal(caller, scope.controller.signal);
      return run(signal, () => operation(signal));
    }));
    if (albums) {
      const current = scope.controller.signal;
      const artwork: typeof albums = {
        get metadataPath() { current.throwIfAborted(); return albums.metadataPath; },
        async modified(path, context, caller) {
          const signal = scopedSignal(caller, current);
          return run(signal, () => albums.modified(path, context, signal));
        },
        async select(item, context, caller) {
          const signal = scopedSignal(caller, current);
          const selected = await run(signal, () => albums.select(item, context, signal));
          if (!selected) return null;
          return Object.freeze({
            path: selected.path,
            async copyToPrimary(cancel?: AbortSignal) {
              const lifetime = scopedSignal(cancel, signal);
              return run(lifetime, () => selected.copyToPrimary(lifetime));
            },
          });
        },
      };
      Object.defineProperty(scoped, 'albumArtwork', { value: Object.freeze(artwork), enumerable: true });
    }
    if (folders) {
      const current = scope.controller.signal;
      const artwork: typeof folders = {
        get metadataPath() { current.throwIfAborted(); return folders.metadataPath; },
        utcNow() { current.throwIfAborted(); return folders.utcNow(); },
        async modified(path, context, root, caller) {
          const signal = scopedSignal(caller, current);
          return run(signal, () => folders.modified(path, context, root, signal));
        },
        async hasCandidates(item, caller) {
          const signal = scopedSignal(caller, current);
          return run(signal, () => folders.hasCandidates(item, signal));
        },
        async collage(item, context, root, caller) {
          const signal = scopedSignal(caller, current);
          return run(signal, () => folders.collage(item, context, root, signal));
        },
        async save(item, context, root, png, caller) {
          const signal = scopedSignal(caller, current);
          return run(signal, () => folders.save(item, context, root, png, signal));
        },
      };
      Object.defineProperty(scoped, 'folderArtwork', { value: Object.freeze(artwork), enumerable: true });
    }
    if (channelImages) {
      const channel: typeof channelImages = {
        async types(item, caller) {
          const signal = scopedSignal(caller, scope.controller.signal);
          return run(signal, () => channelImages.types(item, signal));
        },
        async read(item, type, caller) {
          const signal = scopedSignal(caller, scope.controller.signal);
          return run(signal, () => channelImages.read(item, type, signal));
        },
      };
      Object.defineProperty(scoped, 'channelImages', { value: Object.freeze(channel), enumerable: true });
    }
    const inspect = capabilities.imageSize;
    if (inspect) {
      const imageSize: typeof inspect = async (bytes, filename, caller) => {
        const signal = scopedSignal(caller, scope.controller.signal);
        return run(signal, () => inspect(bytes, filename, signal));
      };
      Object.defineProperty(scoped, 'imageSize', { value: imageSize, enumerable: true });
    }
    if (!frames) return Object.freeze(scoped);
    const mediaFrames: PluginMediaFramesCapability = {
      async open(itemId, caller) {
        const signal = scopedSignal(caller, scope.controller.signal);
        const source = await run(signal, () => frames.open(itemId, signal));
        if (!source) return;
        const handle: PluginFrameSource = {
          MediaStreams: source.MediaStreams, MediaAttachments: source.MediaAttachments,
          async extract(request, cancel) {
            const lifetime = scopedSignal(cancel, signal);
            return run(lifetime, () => source.extract(request, lifetime));
          },
        };
        return Object.freeze(handle);
      },
    };
    Object.defineProperty(scoped, 'mediaFrames', { value: Object.freeze(mediaFrames), enumerable: true });
  }
  return Object.freeze(scoped);
}

type PluginExtensions = Record<'similar', PluginFields> & {
  authentication: HostedAuthenticationProvider;
  passwordReset: HostedPasswordResetProvider;
  search: HostedSearchProvider;
  recordingNfo: HostedRecordingNfoProvider;
  localImage: HostedLocalImageProvider;
  itemResolver: HostedItemResolver;
  playbackObserver: HostedPlaybackObserver;
  libraryObserver: HostedLibraryObserver;
  context: PluginMetadataContextProvider;
  metadata: MetadataExtension;
  intro: IntroProvider & PluginFields;
  mediaSegment: SegmentProvider & PluginFields;
  route: RouteExtension;
  configurationPage: PluginConfigurationPage;
  storage: StorageExtension;
  subtitle: SubtitleExtension;
  lyric: LyricExtension;
  task: Parameters<ScheduledTaskManager['register']>[0];
  listings: LiveTvListingsProvider;
  tuner: LiveTvTunerProvider;
  channel: ChannelProvider;
};
// Admission wraps each Live TV method in a tracked promise. The underlying
// plugin may return a value immediately and can supply a plain async iterable.
type HostedMethod<Member> = Member extends (...args: infer Args) => infer Result
  ? (...args: Args) => Promise<Awaited<Result>> : Member;
type HostedProvider<Provider> = { [Key in keyof Provider]: HostedMethod<Provider[Key]> };
interface HostedTunerLease extends LiveTvTunerLease {
  stream?: AsyncIterableIterator<Uint8Array, unknown, unknown>;
  sharing?: { readonly enabled: boolean; retain(options?: { signal?: AbortSignal }): Promise<HostedTunerLease> };
}
type HostedLiveTv = {
  listings: HostedProvider<LiveTvListingsProvider>;
  channel: HostedProvider<ChannelProvider>;
  tuner: Omit<HostedProvider<LiveTvTunerProvider>, 'getChannelStream'> & {
    getChannelStream(...args: Parameters<LiveTvTunerProvider['getChannelStream']>): Promise<HostedTunerLease>;
  };
};
type ExtensionAdmission = PluginScope['admission'];
interface RegisteredExtension<Kind extends PluginExtensionKind = PluginExtensionKind> {
  kind: Kind;
  value: PluginExtensions[Kind];
  dispose?: Disposer | void;
}
type ExtensionInstaller<Kind extends PluginExtensionKind> = (value: PluginExtensions[Kind], id: string, admission: ExtensionAdmission) => Awaitable<Disposer | void>;
type ExtensionSink = (entry: RegisteredExtension, id: string, admission: ExtensionAdmission) => Awaitable<Disposer | void>;
interface ActivePlugin {
  id: string;
  scope: PluginScope;
  entries: RegisteredExtension[];
  readyHandlers: ((capabilities: PluginCapabilities) => unknown)[];
  module: unknown;
}

interface PluginRecord {
  package: StoredPluginPackageDescriptor | null;
  updates?: { source: string; enabled: boolean };
  /** Uninstalled packages retain the owner of their settings and state directories. */
  retainedName?: string;
  enabled: boolean;
  configuration?: unknown;
  configurationKey?: string;
}
type InstalledPluginRecord = PluginRecord & { package: StoredPluginPackageDescriptor };
interface PluginState {
  generation: string;
  plugins: Record<string, PluginRecord>;
}
interface StoredPluginState {
  generation: string;
  plugins: Record<string, unknown>;
}
export type PluginStatus = 'active' | 'disabled' | 'failed' | 'unavailable' | 'uninstalled';
export interface PluginDescription {
  id: string;
  name: unknown;
  version: unknown;
  digest: unknown;
  installed: boolean;
  enabled: boolean;
  status: PluginStatus;
  error: unknown;
  configuration: unknown;
  effectiveConfiguration: unknown;
  fields: unknown;
  extensions: PluginExtensionKind[];
}
interface PluginConfigurationBinding {
  getCurrent(): unknown;
  save(value: PluginFields): unknown;
  fields: Readonly<Record<string, unknown>>;
}
interface PluginHostPaths {
  programDataPath?: string | null;
  configurationDirectoryPath?: string | null;
  dataPath?: string | null;
  imageCachePath?: string | null;
  metadataPath?: string | null;
  cachePath?: string | null;
  pluginStoragePath?: string;
}
export interface PluginHostOptions extends PluginHostPaths {
  reservedMediaSegmentProviders?: readonly string[];
  directory?: string | null;
  snapshotOf?: string | null;
  preinstalled?: string | false | null;
  options?: Readonly<Record<string, unknown>>;
  configurationBindings?: ReadonlyMap<string, PluginConfigurationBinding>;
  onError?(error: unknown, detail?: unknown): unknown;
}
export type OpenPluginHost = PluginHost & { directory: string; temporary: boolean };
type InstallPluginOptions = { update?: boolean; expectedId?: string; replace?: boolean; signal?: AbortSignal;
  installation?: InstallationInfo; source?: string; check?: () => void };
type DirectorySelection = { checksum: string; installed?: InstalledSelection; retained?: boolean; serverVersion?: string };

function packageConflict(manifest: PluginPackageDescriptor['manifest'], previous?: PluginRecord) {
  if (!previous) return;
  if (manifest.name !== (previous.package?.manifest.name ?? previous.retainedName))
    return 'Plugin package identity cannot change during update or reinstallation.';
  if (manifest.mediamanager.configurationKey !== previous.configurationKey)
    return 'Plugin configuration ownership cannot change during update or reinstallation.';
}

function isOpenHost(host: PluginHost): host is OpenPluginHost {
  return typeof host.directory === 'string' && typeof host.temporary === 'boolean';
}
function isInstalled(record: PluginRecord | undefined): record is InstalledPluginRecord {
  return Boolean(record?.package);
}
function isExtensionKind<Kind extends PluginExtensionKind>(entry: RegisteredExtension, kind: Kind): entry is RegisteredExtension<Kind> {
  return entry.kind === kind;
}
function validatePluginState(value: unknown): asserts value is StoredPluginState {
  if (value == null) throw new TypeError(`Cannot read properties of ${value} (reading 'plugins')`);
  const state = fields(value);
  if (!object(state.plugins) || typeof state.generation !== 'string') throw new TypeError('Invalid plugin state.');
}
function validatePluginRecord(id: string, value: unknown): asserts value is PluginRecord {
  if (!validPluginId(id) || !object(value) || typeof value.enabled !== 'boolean'
    || (value.configurationKey === undefined ? !object(value.configuration) : typeof value.configurationKey !== 'string' || Object.hasOwn(value,'configuration'))) {
    throw new TypeError('Invalid persistent plugin record.');
  }
  if (value.updates !== undefined && (!value.package || !object(value.updates) || typeof value.updates.source !== 'string'
    || !/^[a-f0-9]{64}$/u.test(value.updates.source) || typeof value.updates.enabled !== 'boolean'))
    throw new TypeError('Invalid plugin update policy.');
  if (value.package === null) {
    if (value.enabled || typeof value.retainedName !== 'string' || !value.retainedName.trim()) {
      throw new TypeError('Invalid persistent plugin record.');
    }
  } else {
    const descriptor = value.package;
    const name = fields(fields(descriptor).manifest).name;
    if (!object(descriptor) || typeof name !== 'string' || !name.trim() || Object.hasOwn(value, 'retainedName')) {
      throw new TypeError('Invalid persistent plugin record.');
    }
    const declaration = fields(fields(descriptor.manifest).mediamanager);
    if (declaration.id !== id || declaration.configurationKey !== value.configurationKey) throw new TypeError('Invalid persistent plugin record.');
  }
}

export const defaultPluginDirectory = (programDataPath: string) => path.join(programDataPath, 'plugins', 'node');

export class PluginHost {
  declare directory: string | null | undefined;
  declare temporary?: boolean;
  declare readonly paths: PluginHostPaths;
  declare readonly preinstalled: string | false | null;
  declare readonly options: Readonly<Record<string, unknown>>;
  declare readonly onError: NonNullable<PluginHostOptions['onError']>;
  declare readonly configurationBindings: ReadonlyMap<string, PluginConfigurationBinding>;
  declare readonly catalog: PluginCatalog;

  #state: PluginState={generation:randomUUID(),plugins:Object.create(null)};
  #active=new Map<string, ActivePlugin>();
  #failures=new Map<string, unknown>();
  #tail: Promise<unknown>=Promise.resolve();
  #closing?: Promise<void>;
  #closed=false;
  #activations = new AbortController();
  #tunerReaders = new AbortController();
  #services: PluginCapabilities | undefined;
  #lifecycle?: (scope: PluginScope) => ReturnType<typeof metadataCapabilities>;
  #sinks=new Map<PluginExtensionKind, ExtensionSink>();
  #pages=new PluginPageRegistry();
  #segmentProviders: SegmentProviderRegistry;
  #timedTextKeys = new Map<string, { owner: PluginScope; name: string; orders: Set<number> }>();
  #listeners=new Set<(description: PluginDescription) => unknown>();
  #images=new Map<StoredPluginPackageDescriptor, Buffer>();
  #imageBytes=0;
  #imageReads=new Map<StoredPluginPackageDescriptor, Promise<Buffer | undefined>>();
  #lease?: OperationLease;
  static async open(options: PluginHostOptions={}): Promise<OpenPluginHost> {
    const host=new PluginHost(options);
    try {
      await host.#open(options.snapshotOf);
      if (!isOpenHost(host)) throw new TypeError('Plugin host requires its open directory.');
      return host;
    } catch (e) { await host.close().catch(()=>{});throw e; }
  }
  constructor(paths: PluginHostOptions={}) {
    this.#segmentProviders = new SegmentProviderRegistry(paths.reservedMediaSegmentProviders);
    const {directory,programDataPath,configurationDirectoryPath,dataPath,imageCachePath,preinstalled=officialPackagesPath,options={},configurationBindings=new Map(),onError=()=>{}}=paths;
    this.directory=directory??(programDataPath && defaultPluginDirectory(programDataPath));
    this.paths={programDataPath,configurationDirectoryPath,dataPath,get metadataPath(){return paths.metadataPath;},get cachePath(){return paths.cachePath;},imageCachePath};this.preinstalled=preinstalled;this.options=options;this.onError=onError;
    this.configurationBindings=configurationBindings;
    this.catalog = new PluginCatalog(this);
  }
  #openedDirectory(): string {
    if (typeof this.directory !== 'string') throw new TypeError('Plugin host requires its open directory.');
    return this.directory;
  }
  async #open(snapshotOf?: string | null) {
    if (snapshotOf) {
      if (this.directory) throw new TypeError('A plugin snapshot requires an isolated temporary host.');
      await physicalDirectory(snapshotOf, { missing: true });
    }
    this.temporary=!this.directory;
    this.directory??=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'mediamanager-plugins-'));
    this.paths.pluginStoragePath = this.directory;
    await physicalDirectory(this.directory,{missing:true}); await fs.mkdir(this.directory,{recursive:true}); await physicalDirectory(this.directory);
    let identity=await fs.realpath(this.directory);
    if(process.platform==='win32')identity=identity.replace(/^\\\\\?\\UNC\\/u,'\\\\').replace(/^\\\\\?\\/u,'').toLowerCase();
    try{this.#lease=await acquireOperationLease('plugin-host:'+identity,{label:'Plugin host'});}
    catch(e){if(failureProperty(e,'code')==='OPERATION_LEASE_ACTIVE')throw Object.assign(error(409,'The plugin directory is already in use.'),{cause:e});throw e;}
    const lock=path.join(this.directory,'host.lock');
    // This is diagnostic state; only the OS lease admits an owner.
    await atomicJson(lock,{pid:process.pid,token:randomUUID()});
    let stored: unknown=this.#state;
    try{stored=JSON.parse(await fs.readFile(path.join(snapshotOf ?? this.directory,'state.json'),'utf8'));}
    catch(e){if(failureProperty(e,'code')!=='ENOENT')throw e;}
    validatePluginState(stored);
    const plugins: Record<string, PluginRecord>=Object.create(null);
    for (const [id,record] of Object.entries(stored.plugins)) {
      validatePluginRecord(id,record);
      if (snapshotOf && record.enabled && record.package) {
        // Stage the verified bytes from the selected generation without acquiring its lease or changing its SDK files.
        record.package = await stageInstalledPackage(snapshotOf, record.package, this.directory);
      }
      plugins[id]=record;
    }
    this.#state={...stored,plugins};
    // The state generation is the commit record. Interrupted preparations never replace it.
    await this.#clearTransaction();
    if(this.preinstalled) {
      let entries: Dirent[]=[];
      try{entries=await fs.readdir(this.preinstalled,{withFileTypes:true});}catch(e){this.onError(e);}
      for(const entry of entries.sort((a,b)=>a.name.localeCompare(b.name))) {
        if(!entry.isDirectory())continue;
        try {
          const inspected = await inspectPackage(path.join(this.preinstalled, entry.name));
          const id = inspected.manifest.mediamanager.id;
          if(!Object.hasOwn(this.#state.plugins,id)) {
            this.#state.plugins[id] = this.#record(await stageInspectedPackage(inspected, this.directory), undefined, repositoryIdentity(builtinUrl));
          }
        }catch(e){this.onError(e);}
      }
    }
    await this.#persist();
    for(const [id,record] of Object.entries(this.#state.plugins))if(isInstalled(record)&&record.enabled&&!this.#failures.has(id)) {
      try{await this.#start(id,record);}catch(e){this.#failures.set(id,failureMessage(e));this.onError(e);}
    }
    await this.#collectPackages();
  }
  #enqueue<T>(operation: () => Awaitable<T>): Promise<T> {
    if(this.#closed)return Promise.reject(error(503,'The plugin host is closing.'));
    const pending=this.#tail.then(()=>{
      const lease=this.#lease;
      if(!lease)throw new TypeError("Cannot read properties of undefined (reading 'assertHeld')");
      lease.assertHeld();return operation();
    });
    this.#tail=pending.catch(()=>{});return pending;
  }
  async #persist() {await atomicJson(path.join(this.#openedDirectory(),'state.json'),this.#state);}
  #record(staged: PluginPackageDescriptor, previous?: PluginRecord, source?: string): PluginRecord {
    const { configurationKey, defaultEnabled = true } = staged.manifest.mediamanager;
    const conflict = packageConflict(staged.manifest, previous);
    if (conflict) throw error(409, conflict);
    return { package: staged, enabled: previous?.enabled ?? defaultEnabled,
      ...(source && { updates: { source, enabled: previous?.updates?.source === source && previous.updates.enabled } }),
      ...(configurationKey === undefined ? { configuration: previous?.configuration ?? {} } : { configurationKey }) };
  }
  #binding(id: string, record: PluginRecord): PluginConfigurationBinding {
    if(record.configurationKey!==undefined) {
      const binding=this.configurationBindings.get(record.configurationKey);
      if(!binding)throw error(503,'The plugin named configuration store is unavailable.');
      return binding;
    }
    return createConfigurationBinding({getCurrent:()=>record.configuration,
      save:configuration=>this.#change(id,{...record,configuration:clone(configuration)})});
  }
  configurationPages() { return this.#pages.published(); }
  installedPages(id: string, selection: InstalledSelection) {
    // Resolve ownership, installation and publication in one synchronous
    // snapshot. A replacement can publish the same names at the same version.
    this.#checkSelection(this.#required(id), selection);
    return this.configurationPages().filter(page => page.owner === id);
  }
  listingSetupPages() {
    const pages = this.configurationPages();
    const result = new Map<string, { type: string; name: string; page: string }>();
    const seen = new Set<string>();
    for (const active of this.#active.values()) {
      if (!active.scope.admitted) continue;
      for (const entry of active.entries) {
        if (!isExtensionKind(entry, 'listings')) continue;
        const { type, name, setupPage } = entry.value;
        const key = type.toLowerCase();
        // The listings service resolves the first active provider of each type.
        // A later registration cannot attach an editor to that provider.
        if (seen.has(key)) continue;
        seen.add(key);
        if (typeof setupPage !== 'string' || !pages.some(page => page.owner === active.id
          && page.name === setupPage && page.contentType === 'text/html')) continue;
        result.set(key, { type, name, page: setupPage });
      }
    }
    return result;
  }
  entries<Kind extends LiveTvExtensionKind>(kind: Kind): HostedLiveTv[Kind][];
  entries<Kind extends PluginExtensionKind>(kind: Kind): PluginExtensions[Kind][];
  entries(kind: PluginExtensionKind): object[] {
    return [...this.#active.values()].filter(active=>active.scope.admitted)
      .flatMap(active=>active.entries.filter(entry=>isExtensionKind(entry,kind)).map(entry=>entry.value));
  }
  #installExtension(active: ActivePlugin, entry: RegisteredExtension, sink: ExtensionSink, publish = false) {
    const scope = active.scope;
    return scope.track((async () => {
      const dispose = await sink(entry, active.id, scope.admission);
      if (scope.active && this.#sinks.get(entry.kind) === sink) entry.dispose = dispose;
      else if (dispose) {
        try { await dispose(); }
        catch (cause) { if (!scope.active) scope.closeFailures.push(cause); throw cause; }
      }
      if (publish && scope.active) active.entries.push(entry);
    })());
  }
  async bind<Kind extends PluginExtensionKind>(kind: Kind, install: ExtensionInstaller<Kind>) {
    if(this.#sinks.has(kind))throw new Error('Extension consumer is already bound.');
    const sink: ExtensionSink=(entry,id,admission)=>{
      if(!isExtensionKind(entry,kind))throw new TypeError('Plugin extension consumer kind does not match.');
      return install(entry.value,id,admission);
    };
    this.#sinks.set(kind,sink);
    const existing = [...this.#active.values()].flatMap(active => active.entries
      .filter(entry => isExtensionKind(entry, kind)).map(entry => ({ active, entry })));
    try {
      for (const { active, entry } of existing) {
        if (active.scope.active) await this.#installExtension(active, entry, sink);
      }
    } catch (failure) {
      this.#sinks.delete(kind);
      const cleanup: Promise<unknown>[] = [];
      for (const active of this.#active.values()) for (const entry of active.entries) {
        if (entry.kind !== kind || !entry.dispose) continue;
        const dispose = entry.dispose;
        entry.dispose = undefined;
        cleanup.push(Promise.resolve().then(dispose));
      }
      const results = await Promise.allSettled(cleanup);
      const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
      if (errors.length) throw new AggregateError([failure, ...errors], 'Plugin binding and rollback failed.', { cause: failure });
      throw failure;
    }
  }
  async #runReady(active: ActivePlugin, services: PluginCapabilities) {
    const capabilities = scopedCapabilities(services, active.scope, this.#lifecycle?.(active.scope), this.#tunerReaders.signal);
    const handlers = [...active.readyHandlers];
    for (const handler of handlers) {
      await active.scope.track(Promise.resolve().then(() => {
        active.scope.controller.signal.throwIfAborted();
        return handler(capabilities);
      }));
    }
    await active.scope.track(Promise.resolve().then(() => {
      active.scope.controller.signal.throwIfAborted();
      return callMember(active.module, 'connect', [capabilities], true);
    }));
  }
  async connect(services: unknown) {
    const capabilities = buildPluginCapabilities(services);
    this.#services = capabilities;
    this.#lifecycle = scope => metadataCapabilities(services, scope);
    for(const [id,active]of [...this.#active])try{await this.#runReady(active,capabilities);}
    catch(e){await this.#stop(id).catch(cleanup=>this.onError(cleanup));this.#failures.set(id,failureMessage(e));this.onError(e);}
  }
  async #start(id: string, record: InstalledPluginRecord, { admit = true, signal }: { admit?: boolean; signal?: AbortSignal } = {}) {
    const preparing = signal ? AbortSignal.any([this.#activations.signal, signal]) : this.#activations.signal;
    preparing.throwIfAborted();
    const root=this.#openedDirectory();
    const directory=await verifyRelease(root,record.package), scope=new PluginScope(this.#segmentProviders);
    const active: ActivePlugin={id,scope,entries:[],readyHandlers:[],module:{}};
    const dataPath=path.join(root,'data',id),cachePath=path.join(root,'cache',id);
    await physicalDirectory(dataPath,{missing:true});await physicalDirectory(cachePath,{missing:true});
    await fs.mkdir(dataPath,{recursive:true});await fs.mkdir(cachePath,{recursive:true});
    await physicalDirectory(dataPath); await physicalDirectory(cachePath);
    const binding=this.#binding(id,record);
    const activationConfiguration=record.configurationKey===undefined?clone(binding.getCurrent()):undefined;
    const getConfiguration=record.configurationKey===undefined?()=>activationConfiguration:()=>binding.getCurrent();
    const stateStore = activationStateStore(dataPath, scope);
    const readLegacyPluginConfiguration = (filename: string): string | null => {
      if (typeof filename !== 'string' || !filename || filename.includes('/') || filename.includes('\\') || filename === '.' || filename === '..') {
        throw new TypeError('A legacy plugin configuration filename must be a single path segment.');
      }
      return this.paths.programDataPath ? path.join(this.paths.programDataPath, 'plugins', 'configurations', filename) : null;
    };
    const context={id,guid:pluginGuid(id),paths:this.paths,dataPath,cachePath,stateStore,readLegacyPluginConfiguration,getConfiguration,options:this.options[id]??{},
      signal:scope.controller.signal,own:(dispose: Disposer)=>{if(typeof dispose!=='function')throw new TypeError('A disposer is required.');scope.own(dispose);},
      run:<T>(operation: (signal: AbortSignal) => T)=>{if(!scope.active)throw error(503,'The plugin is stopped.');return scope.track(Promise.resolve().then(()=>operation(scope.controller.signal)));},
      onReady:(callback: (capabilities: PluginCapabilities) => unknown)=>{
        if(typeof callback!=='function')throw new TypeError('A ready callback is required.');
        if(!scope.active)throw error(503,'The plugin is stopped.');
        active.readyHandlers.push(callback);
      },
      logger:{error:this.onError,warn:this.onError},
      register:async<Kind extends PluginExtensionKind>(kind: Kind,value: PluginExtensions[Kind])=>{
        if(!kinds.has(kind)||!object(value)||!scope.active)throw new TypeError('Invalid plugin extension registration.');
        const entry: RegisteredExtension={kind,value};
        if(isExtensionKind(entry,'metadata'))validateMetadataExtension(entry.value);
        if(kind==='task'&&typeof fields(value).create!=='function')throw new TypeError('A scheduled task requires create.');
        if(kind==='route'&&(!pluginRouteMethods.some(method=>method===fields(value).method)||
          typeof fields(value).path!=='string'||!String(fields(value).path).startsWith('/')||
          typeof fields(value).handle!=='function'||fields(value).body!==undefined&&typeof fields(value).body!=='boolean')){
          throw new TypeError('Invalid plugin HTTP route.');
        }
        if(kind==='intro'&&typeof fields(value).getIntros!=='function')throw new TypeError('An intro provider requires getIntros.');
        if(isLiveTvExtensionKind(kind))validateLiveTvExtension(kind,value);
        const wrapped=kind==='similar'
          ? hostedSimilarProvider(value,cachePath,scope.controller.signal,
            (provider,method,args)=>scope.call(provider,method,args,cursorSignals))
          : kind==='search' ? hostedSearchProvider(value,scope.admission.isAdmitted,
            (method,args)=>scope.call(value,method,args,cursorSignals))
          : kind==='authentication' ? hostedAuthenticationProvider(id,value,scope.admission.isAdmitted,
            (method,args)=>scope.call(value,method,args,accountSignals,false))
          : kind==='passwordReset' ? hostedPasswordResetProvider(id,value,scope.admission.isAdmitted,
            (method,args)=>scope.call(value,method,args,accountSignals,false))
          : kind==='recordingNfo' ? hostedRecordingNfoProvider(value, scope.controller.signal, scope.admission.isAdmitted,
            operation => scope.track(operation))
          : kind==='localImage' ? hostedLocalImageProvider(value, scope.controller.signal, scope.admission.isAdmitted,
            operation => scope.track(operation))
          : kind==='itemResolver' ? hostedItemResolver(id, value, scope.controller.signal, scope.admission.isAdmitted,
            operation => scope.track(operation))
          : kind==='playbackObserver' ? hostedPlaybackObserver(id, value, scope.controller.signal, scope.admission.isAdmitted,
            operation => scope.track(operation), this.onError)
          : kind==='libraryObserver' ? hostedLibraryObserver(value, scope.controller.signal, scope.admission.isAdmitted,
            operation => scope.track(operation))
          : kind==='context' ? scope.metadataContext(value)
          : isExtensionKind(entry,'mediaSegment') ? scope.wrap(segmentProvider(entry.value),kind)
          : scope.wrap(value,kind);
        entry.value=wrapped;
        if (kind === 'lyric') validateLyricExtension(wrapped);
        if (kind === 'subtitle') validateSubtitleExtension(wrapped);
        if (isExtensionKind(entry, 'authentication') && active.entries.some(other =>
          isExtensionKind(other, 'authentication') && other.value.id === entry.value.id)) {
          throw new TypeError('Duplicate authentication provider key.');
        }
        if (isExtensionKind(entry, 'passwordReset') && active.entries.some(other =>
          isExtensionKind(other, 'passwordReset') && other.value.id === entry.value.id)) {
          throw new TypeError('Duplicate password reset provider key.');
        }
        if (isExtensionKind(entry, 'itemResolver') && active.entries.some(other =>
          isExtensionKind(other, 'itemResolver') && other.value.id === entry.value.id)) {
          throw new TypeError('Duplicate item resolver key.');
        }
        const removePage = kind === 'configurationPage'
          ? this.#pages.register(id, value, scope.admission.isAdmitted) : undefined;
        const segment = isExtensionKind(entry, 'mediaSegment') ? scope.segmentProviders.reserve(entry.value) : undefined;
        let releaseProvider: (() => void) | undefined;
        if (isExtensionKind(entry, 'subtitle') || isExtensionKind(entry, 'lyric')) {
          // Native lyric search enumerates an ordered chain, then resolves
          // downloads against its first member. The entire chain must belong
          // to one activation, including while its sink is still pending.
          const { name } = entry.value, order = entry.value.order ?? 0;
          const key = entry.kind + ':' + md5Guid(lowerInvariant(name));
          const claim = this.#timedTextKeys.get(key) ?? { owner: scope, name, orders: new Set<number>() };
          if (claim.owner !== scope || claim.name !== name || claim.orders.has(order)
            || (entry.kind === 'subtitle' && claim.orders.size)) throw new TypeError('Duplicate ' + entry.kind + ' provider name.');
          claim.orders.add(order);
          this.#timedTextKeys.set(key, claim);
          releaseProvider = () => {
            claim.orders.delete(order);
            if (!claim.orders.size && this.#timedTextKeys.get(key) === claim) this.#timedTextKeys.delete(key);
          };
        }
        try {
          const install=this.#sinks.get(kind);
          if(install)await this.#installExtension(active,entry,install,true);
          else active.entries.push(entry);
          if (removePage) scope.own(removePage);
          if (releaseProvider) scope.own(releaseProvider);
          if (segment) {
            scope.own(segment.release);
            if (scope.active) segment.publish();
          }
        } catch (failure) {
          removePage?.();
          releaseProvider?.();
          segment?.release();
          throw failure;
        }
        if (!scope.active) throw error(503,'The plugin is stopped.');
        return wrapped;
      }};
    // A cooperative activate/onReady may itself be waiting for cancellation.
    // Abort the candidate without queueing behind the mutation it is holding.
    // The transaction still owns disposal, recovery and admission.
    preparing.throwIfAborted();
    const interrupt = () => scope.beginClose();
    preparing.addEventListener('abort', interrupt, { once: true });
    this.#active.set(id,active);
    try {
      if (typeof record.package.manifest.mediamanager.entry !== 'string') throw new TypeError('Invalid Node plugin manifest.');
      const module: unknown=await import(pathToFileURL(path.join(directory,record.package.manifest.mediamanager.entry)).href+'?activation='+randomUUID());
      if(typeof fields(module).activate!=='function')throw new TypeError('Plugin entry must export activate(context).');
      preparing.throwIfAborted();
      await callMember(module,'validateConfiguration',()=>[clone(binding.getCurrent())],true);
      preparing.throwIfAborted();
      active.module=await callMember(module,'activate',[Object.freeze(context)])??{};
      if(fields(active.module).close)scope.own(()=>callMember(active.module,'close',[]));
      preparing.throwIfAborted();
      const settings = record.package.manifest.mediamanager.settings;
      if (settings) {
        const document = pluginSettingsDocument(settings, binding.getCurrent(), fields(active.module).configuration);
        for (const field of settings) if (!Object.hasOwn(document, field.id)) {
          throw new TypeError('Missing active plugin setting: ' + field.id);
        }
      }
      if(this.#services)await this.#runReady(active,this.#services);
      preparing.throwIfAborted();
      if (admit) { scope.admit(); this.#failures.delete(id); }
    } catch (cause) {
      await this.#stop(id).catch(cleanup => this.onError(cleanup));
      preparing.throwIfAborted();
      throw cause;
    } finally {
      // A completed installation outlives its initiating request and timeout.
      preparing.removeEventListener('abort', interrupt);
    }
  }
  async #stop(id: string) {
    const active=this.#active.get(id);if(!active)return;
    this.#active.delete(id);active.scope.beginClose();
    const results=await Promise.allSettled(active.entries.map(entry=>Promise.resolve().then(()=>entry.dispose?.())));
    try{await active.scope.close();}catch(e){results.push({status:'rejected',reason:e});}
    const failures=results.filter(r=>r.status==='rejected').map(r=>r.reason);if(failures.length)throw new AggregateError(failures,'Plugin shutdown failed.');
  }
  #status(id: string, record: PluginRecord): PluginStatus {
    if (this.#active.get(id)?.scope.admitted) return 'active';
    if (this.#failures.has(id)) return 'failed';
    if (!record.package) return 'uninstalled';
    return record.enabled ? 'unavailable' : 'disabled';
  }
  #summary(id: string, record: PluginRecord) {
    const active = this.#active.get(id);
    return {
      id, name: record.package?.manifest.mediamanager.name ?? id,
      version: record.package?.manifest.version ?? null, digest: record.package?.digest ?? null,
      installed: Boolean(record.package), enabled: record.enabled, status: this.#status(id, record),
      extensions: active?.scope.admitted ? active.entries.map(entry => entry.kind) : [],
    };
  }
  list() { return Object.entries(this.#state.plugins).map(([id, record]) => this.#summary(id, record)); }
  #describe(id: string, record: PluginRecord): PluginDescription {
    let binding: PluginConfigurationBinding | null=null, bindingError: unknown=null;
    try{binding=this.#binding(id,record);}catch(e){bindingError=failureMessage(e);}
    const candidate=this.#active.get(id), active=candidate?.scope.admitted?candidate:undefined;
    const current=binding?clone(binding.getCurrent()):null;
    const module=fields(active?.module);
    const effective=module.configuration!==undefined?clone(module.configuration):current;
    const fieldDefinitions=module.fields!==undefined?clone(module.fields):binding?clone(binding.fields):{};
    const failure=this.#failures.get(id)??(record.package&&record.enabled?bindingError:null);
    return { ...this.#summary(id, record), error: failure, configuration: current, effectiveConfiguration: effective, fields: fieldDefinitions };
  }
  manifest(id: string) {
    const record = this.#required(id), status = this.#status(id,record);
    const nativeStatus = { active: 'Active', disabled: 'Disabled', failed: 'Malfunctioned', unavailable: 'NotSupported', uninstalled: undefined }[status];
    return { ...pluginManifest(record.package.manifest, nativeStatus, record.package.hasImage),
      autoUpdate: record.updates?.enabled ?? false };
  }
  #nativeInfo(id: string) {
    const manifest = this.manifest(id);
    return { Name: String(manifest.name), Version: nativePluginVersion(manifest.version)!,
      ConfigurationFileName: null, Description: manifest.description, Id: manifest.guid, CanUninstall: true,
      HasImage: Boolean(manifest.imagePath), Status: manifest.status };
  }
  nativeList(includeNodeDetails = false, repositories?: PluginRepositories) {
    return Object.entries(this.#state.plugins).filter(([,record]) => record.package).map(([id]) => {
      const record = this.#required(id);
      const settings = record.package.manifest.mediamanager.settings;
      return { ...this.#nativeInfo(id),
        ...(includeNodeDetails && { NodePackage: { id, version: record.package.manifest.version, digest: record.package.digest, enabled: record.enabled,
          extensions: this.#summary(id, record).extensions.sort(),
          ...(record.updates && { updates: { ...record.updates, address: updateAddress(repositories, record.updates.source) } }),
          ...(settings && record.configurationKey === undefined && this.#active.get(id)?.scope.admitted && {
            overriddenSettings: settings.filter(field => Object.hasOwn(fields(record.configuration), field.id)).map(field => field.id),
          }),
          ...(settings && { settings: structuredClone(settings) }) } }) };
    }).sort((a, b) => Number(callMember(a.Name,'localeCompare',[b.Name])));
  }
  installedByGuid(guid: string | undefined, version?: string | null) {
    const id = Object.keys(this.#state.plugins).find(key => pluginGuid(key) === guid);
    if (id === undefined) throw error(404,'Plugin is not installed.');
    this.#required(id, version);
    return id;
  }
  image(id: string, version?: string | null) { return this.#enqueue(() => {
    const installed = this.#required(id, version).package, image = installed.manifest.mediamanager.imagePath;
    const contentType = imageType(image);
    if (!installed.hasImage || !contentType) throw error(404, 'Plugin image not found.');
    const cached = this.#images.get(installed);
    if (cached) {
      this.#images.delete(installed);
      this.#images.set(installed, cached);
      return { bytes: cached, contentType };
    }
    let pending = this.#imageReads.get(installed);
    if (!pending) {
      pending = installedImage(this.#openedDirectory(), installed, image).then(bytes => {
        if (bytes && !this.#closed && this.#state.plugins[id]?.package === installed) {
          for (const [descriptor, previous] of this.#images) {
            if (this.#imageBytes + bytes.length <= maxPluginPackageBytes) break;
            this.#forgetImage(descriptor, previous);
          }
          this.#images.set(installed, bytes);
          this.#imageBytes += bytes.length;
        }
        return bytes;
      });
      this.#imageReads.set(installed, pending);
      void pending.finally(() => {
        this.#imageReads.delete(installed);
        if (!this.#closed && !Object.values(this.#state.plugins).some(record => record.package?.release === installed.release)) {
          return this.#enqueue(() => this.#collectPackages());
        }
      }).catch(() => {});
    }
    return { bytes: pending, contentType };
  }).then(async ({ bytes, contentType }) => {
    const image = await bytes;
    if (!image) throw error(404, 'Plugin image not found.');
    return { bytes: Buffer.from(image), contentType };
  }); }
  get(id: string | undefined): PluginDescription {
    if(id===undefined||!Object.hasOwn(this.#state.plugins,id))throw error(404,'Plugin not found.');
    return this.#describe(id,this.#state.plugins[id]);
  }
  subscribe(listener: (description: PluginDescription) => unknown) {this.#listeners.add(listener);return()=>this.#listeners.delete(listener);}
  async #packageModule(record: InstalledPluginRecord): Promise<unknown> {
    const directory = await verifyRelease(this.#openedDirectory(), record.package);
    if (typeof record.package.manifest.mediamanager.entry !== 'string') throw new TypeError('Invalid Node plugin manifest.');
    return import(pathToFileURL(path.join(directory,record.package.manifest.mediamanager.entry)).href);
  }
  async #commitRecord(id: string, next: PluginRecord) {
    const state = { generation: randomUUID(), plugins: Object.assign(Object.create(null), this.#state.plugins, { [id]: next }) };
    await atomicJson(path.join(this.#openedDirectory(), 'state.json'), state);
    this.#state = state;
  }
  async #change(id: string, next: PluginRecord, signal?: AbortSignal, check?: () => void): Promise<PluginDescription> {
    signal?.throwIfAborted();
    check?.();
    const previous=this.#state.plugins[id];
    if(isInstalled(next) && (next.enabled || next.package.digest !== previous?.package?.digest
      || JSON.stringify(next.configuration) !== JSON.stringify(previous?.configuration))) {
      const module=await this.#packageModule(next);
      if(typeof fields(module).activate!=='function')throw new TypeError('Plugin entry must export activate(context).');
      const settings = next.package.manifest.mediamanager.settings;
      if (settings) pluginSettingsDocument(settings, this.#binding(id, next).getCurrent());
      await callMember(module,'validateConfiguration',()=>[clone(this.#binding(id,next).getCurrent())],true);
    }
    signal?.throwIfAborted();
    const directory=this.#openedDirectory();
    await atomicJson(path.join(directory,'transaction.json'),{id,baseGeneration:this.#state.generation,previous:previous??null,next});
    try {
      await this.#stop(id);
      if(isInstalled(next)&&next.enabled)await this.#start(id,next,{admit:false,signal});
      signal?.throwIfAborted();
      check?.();
      await this.#commitRecord(id, next);
      this.#active.get(id)?.scope.admit();
      this.#failures.delete(id);
    }catch(e){
      await this.#stop(id).catch(cleanup=>this.onError(cleanup));
      if(!this.#closed&&isInstalled(previous)&&previous.enabled)try{await this.#start(id,previous);}
      catch(recovery){this.#failures.set(id,failureMessage(recovery));throw new AggregateError([e,recovery],'Plugin change and recovery failed.');}
      throw e;
    }finally{await this.#clearTransaction();}
    await this.#collectPackages();
    await this.#notify(id);
    return this.get(id);
  }
  retainsSettings(id: string) { return this.#state.plugins[id]?.package === null; }
  async inspectDirectory(source: string, serverVersion?: string) {
    // Review package data without importing code or allocating an installation.
    const { manifest, digest, hasImage } = await inspectPackage(source);
    const { guid, name, version, owner, targetAbi } = pluginManifest(manifest, undefined, hasImage);
    const previous = this.#state.plugins[manifest.mediamanager.id];
    return { id: manifest.mediamanager.id, guid, name, version, owner, targetAbi, digest,
      packageName: manifest.name, sameOwner: !packageConflict(manifest, previous),
      installedDigest: previous?.package?.digest ?? null, retained: this.retainsSettings(manifest.mediamanager.id),
      enabled: previous?.enabled ?? manifest.mediamanager.defaultEnabled ?? true,
      compatible: compatiblePluginAbi(manifest.mediamanager.targetAbi, serverVersion) };
  }
  #checkSelection(record: InstalledPluginRecord, expected: InstalledSelection) {
    if (expected.digest !== record.package.digest || expected.enabled !== record.enabled)
      throw error(409, 'The installed plugin changed.');
    if (expected.updates !== undefined && (expected.updates?.source !== record.updates?.source
      || expected.updates?.enabled !== record.updates?.enabled)) {
      throw error(409, 'The plugin update policy changed.');
    }
    if (expected.automatic && (!record.enabled || !record.updates?.enabled
      || record.updates.source !== expected.automatic.source || !expected.automatic.admitted()))
      throw error(409, 'The automatic update is no longer authorized.');
  }
  updateCandidates() {
    return Object.entries(this.#state.plugins).flatMap(([id, record]) => {
      if (!record.package || !record.enabled || !record.updates?.enabled || typeof record.package.digest !== 'string'
        || !/^[a-f0-9]{64}$/u.test(record.package.digest)) return [];
      const version = nativePluginVersion(record.package.manifest.version);
      return version ? [{ Id: pluginGuid(id), Version: version, source: record.updates.source, digest: record.package.digest }] : [];
    });
  }
  setAutomaticUpdates(id: string, expected: InstalledSelection, source: string, enabled: boolean, repositories: () => PluginRepositories) {
    return this.#enqueue(async () => {
      const current = this.#required(id);
      this.#checkSelection(current, expected);
      if (!current.updates || current.updates.source !== source || current.updates.enabled === enabled
        || enabled && !updateRepository(repositories(), source)) throw error(409, 'The plugin update policy changed or its repository is unavailable.');
      // Changing a schedule grant must not tear down the plugin's live streams.
      await this.#commitRecord(id, { ...current, updates: { source, enabled } });
      await this.#notify(id);
    });
  }
  update(id: string, source: string, review?: DirectorySelection) {return this.install(source,{update:true,id,review});}
  install(source: string, {update=false,id:expectedId,review}: {update?: boolean; id?: string; review?: DirectorySelection}={}) {
    return this.#enqueue(async () => {
      if (!review) return this.#install(await stagePackage(source, this.#openedDirectory()), { update, expectedId });
      if (update) {
        if (!expectedId || !review.installed) throw error(400, 'An installed plugin selection is required.');
        this.#checkSelection(this.#required(expectedId), review.installed);
      }
      const inspected = await inspectPackage(source);
      if (inspected.digest !== review.checksum) throw error(409, 'The reviewed package changed.');
      if (!update && review.retained !== undefined &&
          review.retained !== this.retainsSettings(inspected.manifest.mediamanager.id))
        throw error(409, 'Retained plugin settings changed after inspection.');
      if (!compatiblePluginAbi(inspected.manifest.mediamanager.targetAbi, review.serverVersion))
        throw error(400, 'The plugin requires an incompatible server version.');
      return this.#install(await stageInspectedPackage(inspected, this.#openedDirectory()), { update, expectedId });
    });
  }
  installRelease(inspected: InspectedPluginPackage, signal: AbortSignal, installed?: InstalledSelection | null,
    options?: { installation: InstallationInfo; source: string; retained?: boolean }) { return this.#enqueue(async () => {
    signal.throwIfAborted();
    const { installation, source, retained } = options ?? {};
    // Repository lookup and download run outside the mutation queue. Recheck
    // the reviewed installation while holding the same queue as enable/remove.
    if (installed !== undefined) {
      const current = this.#state.plugins[inspected.manifest.mediamanager.id];
      if (installed === null) {
        if (isInstalled(current)) throw error(409, 'Plugin is already installed.');
        if (retained !== undefined && retained !== this.retainsSettings(inspected.manifest.mediamanager.id))
          throw error(409, 'The retained plugin settings changed.');
      } else {
        if (!isInstalled(current)) throw error(409, 'The installed plugin changed.');
        this.#checkSelection(current, installed);
      }
    }
    const check = installed?.automatic ? () => {
      if (source !== installed.automatic?.source) throw error(409, 'The plugin repository changed.');
      this.#checkSelection(this.#required(inspected.manifest.mediamanager.id), installed);
    } : undefined;
    check?.();
    return this.#install(await stageInspectedPackage(inspected, this.#openedDirectory()), { replace: true, signal, installation, source, check });
  }); }
  async #install(staged: PluginPackageDescriptor, {update,expectedId,replace,signal,installation,source,check}: InstallPluginOptions) {
    const id=staged.manifest.mediamanager.id,old=this.#state.plugins[id];
    try{
      if(expectedId!==undefined&&id!==expectedId)throw error(409,'Update package has a different plugin identity.');
      if(update&&!old?.package)throw error(404,'Plugin is not installed.');
      if(!update&&!replace&&old?.package)throw error(409,'Plugin is already installed.');
      const data = installation ?? directoryInstallation(staged.manifest, staged.digest);
      let result: PluginDescription;
      try { result = await this.#change(id,this.#record(staged,old,source),signal,check); }
      catch (error) {
        if (!installation) await this.catalog.announce({ type: 'PackageInstallationFailed', data });
        throw error;
      }
      // Determine the outcome while still holding the mutation queue. Another
      // operator could have installed or removed the package during download.
      await this.catalog.announce({ type: old?.package ? 'PluginUpdateInstalled' : 'PackageInstallationCompleted', data });
      return result;
    }finally{await this.#collectPackages();}
  }
  configurationSnapshot(id: string) {
    const record = this.#required(id);
    const stored = this.#binding(id, record).getCurrent(), settings = record.package.manifest.mediamanager.settings;
    const active = this.#active.get(id);
    const configuration = settings ? pluginSettingsDocument(settings, stored,
      active?.scope.admitted ? fields(active.module).configuration : undefined) : stored;
    return { configuration: clone(configuration), digest: record.package.digest, enabled: record.enabled,
      ...(settings && { stored: clone(stored) }) };
  }
  configure(id: string, configuration: unknown, check?: (current: ReturnType<PluginHost['configurationSnapshot']>) => void) {return this.#enqueue(async()=>{
    const record=this.#required(id);if(!object(configuration))throw error(400,'Plugin configuration must be an object.');
    const binding=this.#binding(id,record);
    const snapshot = this.configurationSnapshot(id);
    check?.(snapshot);
    const settings = record.package.manifest.mediamanager.settings;
    const changes = settings ? pluginSettingOverrides(settings, binding.getCurrent(), snapshot.configuration, configuration) : configuration;
    if(record.configurationKey!==undefined) {
      const module=await this.#packageModule(record);
      const value={...fields(binding.getCurrent()),...changes};
      await callMember(module,'validateConfiguration',[value],true);
      // Named configuration may also be edited outside the plugin queue.
      check?.(this.configurationSnapshot(id));
      await binding.save(value);
      await this.#notify(id);
      return this.get(id);
    }
    return binding.save(changes);
  });}
  setEnabled(id: string, enabled: unknown, version?: string | null, expected?: InstalledSelection) {
    return this.#enqueue(async () => {
      if (typeof enabled !== 'boolean') throw error(400, 'Enabled must be a boolean.');
      const current = this.#required(id, version);
      if (expected) this.#checkSelection(current, expected);
      return this.#change(id, { ...current, enabled });
    });
  }
  uninstall(id: string, version?: string | null, expected?: InstalledSelection) {
    return this.#enqueue(async () => {
      const current = this.#required(id, version);
      if (expected) this.#checkSelection(current, expected);
      const data = this.#nativeInfo(id);
      const result = await this.#change(id, { ...current, retainedName: current.package.manifest.name, package: null, enabled: false, updates: undefined });
      await this.catalog.announce({ type: 'PackageUninstalled', data: { ...data, Status: 'Deleted' } });
      return result;
    });
  }
  async #notify(id: string) {for (const listener of this.#listeners) try { await listener(this.get(id)); } catch (e) { this.onError(e); }}
  clearCache(id: string | undefined, expected?: InstalledSelection) {return this.#enqueue(async()=>{
    if(id===undefined)throw error(404,'Plugin is not installed.');
    const record=this.#required(id),failures: unknown[]=[];
    if (expected) this.#checkSelection(record, expected);
    try {
      await this.#stop(id);
      const module = await this.#packageModule(record);
      const cachePath = path.join(this.#openedDirectory(), 'cache', id);
      await callMember(module,'clearCache',()=>[{ paths: this.paths, cachePath, options: this.options[id] ?? {} },
        this.#services && scopedCapabilities(this.#services)],true);
      await fs.rm(cachePath, { recursive: true, force: true });
    } catch(e){failures.push(e);}
    if(record.enabled)try{await this.#start(id,record);}catch(e){this.#failures.set(id,failureMessage(e));failures.push(e);}
    await this.#notify(id);
    if(failures.length===1)throw failures[0];if(failures.length)throw new AggregateError(failures,'Plugin cache cleanup and restart failed.');
    return this.get(id);});}
  #required(id: string, version?: string | null): InstalledPluginRecord {
    const record=validPluginId(id)?this.#state.plugins[id]:undefined;
    if(!isInstalled(record) || version !== undefined && nativePluginVersion(record.package.manifest.version) !== version)
      throw error(404,'Plugin is not installed.');
    return record;
  }
  async #clearTransaction() {
    try{await fs.rm(path.join(this.#openedDirectory(),'transaction.json'),{force:true});}
    catch(cause){try{this.onError(cause);}catch{}}
  }
  #forgetImage(descriptor: StoredPluginPackageDescriptor, bytes: Buffer) {
    this.#images.delete(descriptor);
    this.#imageBytes -= bytes.length;
  }
  async #collectPackages() {
    for (const [descriptor, bytes] of this.#images) {
      if (this.#state.plugins[descriptor.manifest.mediamanager.id]?.package !== descriptor) this.#forgetImage(descriptor, bytes);
    }
    const retained=new Set(Object.values(this.#state.plugins).filter(isInstalled).map(r=>r.package.release));
    for (const installed of this.#imageReads.keys()) retained.add(installed.release);
    // Cleanup and its diagnostics cannot change a committed result or replace
    // the original failure. Retained releases are never candidates for removal.
    const report=(cause: unknown)=>{try{this.onError(cause);}catch{}};
    const root=path.join(this.#openedDirectory(),'packages');let entries;
    try{await fs.mkdir(root,{recursive:true});entries=await fs.readdir(root,{withFileTypes:true});}
    catch(cause){report(cause);return;}
    for(const entry of entries)if(entry.isDirectory()&&/^[0-9a-f-]{36}$/.test(entry.name)&&!retained.has(entry.name)){
      try{await fs.rm(path.join(root,entry.name),{recursive:true,force:true});}catch(cause){report(cause);}
    }
  }
  releaseTunerReaders() { this.#tunerReaders.abort(); }
  beginClose() {
    this.#closed = true;
    this.#activations.abort(error(503, 'The plugin host is closing.'));
    this.#images.clear();
    this.#imageBytes = 0;
    const images = this.#tail.then(async () => { await Promise.allSettled(this.#imageReads.values()); });
    return Promise.all([images, this.catalog.close()]);
  }
  close() {
    if(this.#closing)return this.#closing;const drained=this.beginClose();
    return this.#closing=(async()=>{await drained;const results=await Promise.allSettled([...this.#active.keys()].map(id=>this.#stop(id)));
      const attempt=async (operation: Disposer)=>{try{await operation();}catch(reason){results.push({status:'rejected',reason});}};
      const lease=this.#lease,directory=this.directory;
      if(lease)await attempt(()=>fs.rm(path.join(this.#openedDirectory(),'host.lock'),{force:true}));
      if(this.temporary&&directory)await attempt(()=>fs.rm(directory,{recursive:true,force:true}));
      if(lease){await attempt(()=>lease.release());this.#lease=undefined;}
      const failures=results.filter(r=>r.status==='rejected').map(r=>r.reason);if(failures.length)throw new AggregateError(failures,'Plugin host shutdown failed.');})();
  }
}
