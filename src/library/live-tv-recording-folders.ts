import path from 'node:path';
import { clrTrim } from '../metadata/whitespace.js';
import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';
import { defaultLibraryOptions } from './options.js';
import { nativeFileSystemPathsEqual } from './root-folder-file-data.js';
import { failureProperty } from '../core/operation-failure.js';
import type { LiveTvConfigurationAccess, LiveTvConfigurationStore, LiveTvSaveReservation } from '../core/live-tv-configuration-store.js';
import type { StorageStat } from '../storage/contracts.js';
import type { CollectionTypeOption } from './collection-type-options.js';
import type { LibraryConfigurationAdmission, LibraryConfigurationService } from './library-configuration-service.js';

type Work<Result> = Result | PromiseLike<Result>;
type FolderAdmission = Pick<LibraryConfigurationAdmission, 'getVirtualFolders' | 'addVirtualFolder' | 'removeVirtualFolder' | 'removeMediaPath' | 'release'>;
type FolderBinding = ReturnType<LiveTvConfigurationStore['bindSaveObserver']>;
type RecordingFolder = { Name: string; Locations: string[]; CollectionType: CollectionTypeOption | null };
type ReservationGroup = { admission: FolderAdmission; pending: number };
type ReservationRecord = { active: boolean; committed: boolean; group: ReservationGroup };
interface RecordingFolderOptions {
  liveTv: Pick<LiveTvConfigurationStore, 'bindSaveObserver'>;
  libraryConfiguration: Pick<LibraryConfigurationService, 'admitOperation'>;
  mediaAssets: { stat(identity: string): Work<Pick<StorageStat, 'kind'>> };
  dataPath: string;
  queueLibraryScan(): unknown;
  onLocations?(paths: string[]): unknown;
  admitOperation?(): FolderAdmission;
  runBackground?(operation: () => Promise<void>): Work<unknown>;
  onError?(error: unknown): unknown;
}

const absent = new Set<unknown>(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'not-found', 'not-directory',
  'unmapped-path', 'invalid-path', 'permission-denied', 'authentication-required']);
const nonempty = (value: unknown): value is string => typeof value === 'string' && clrTrim(value) !== '';

/** Register existing recording directories as ordinary libraries. */
export class LiveTvRecordingFolders {
  #tail: Promise<unknown> = Promise.resolve();
  #pending = new Set<Promise<void>>();
  #reservations = new WeakMap<LiveTvSaveReservation, ReservationRecord>();
  #closed = false;
  #started = false;
  #closing: Promise<void> | undefined;
  #binding: FolderBinding | undefined;

  declare readonly liveTv: RecordingFolderOptions['liveTv'];
  declare readonly libraryConfiguration: RecordingFolderOptions['libraryConfiguration'];
  declare readonly mediaAssets: RecordingFolderOptions['mediaAssets'];
  declare readonly dataPath: string;
  declare readonly queueLibraryScan: RecordingFolderOptions['queueLibraryScan'];
  declare readonly onLocations: RecordingFolderOptions['onLocations'];
  declare readonly admitOperation: NonNullable<RecordingFolderOptions['admitOperation']>;
  declare readonly runBackground: NonNullable<RecordingFolderOptions['runBackground']>;
  declare readonly onError: NonNullable<RecordingFolderOptions['onError']>;

  constructor({ liveTv, libraryConfiguration, mediaAssets, dataPath, queueLibraryScan, onLocations,
    admitOperation = () => libraryConfiguration!.admitOperation(),
    runBackground = operation => Promise.resolve().then(operation), onError = () => {} }: Partial<RecordingFolderOptions> = {}) {
    if (typeof liveTv?.bindSaveObserver !== 'function' || !libraryConfiguration || !mediaAssets || !path.isAbsolute(dataPath ?? '')
      || typeof queueLibraryScan !== 'function') {
      throw new TypeError('Recording folders require live configuration, library management and mapped directory access.');
    }
    Object.assign(this, { liveTv, libraryConfiguration, mediaAssets, dataPath, queueLibraryScan, onLocations, admitOperation, runBackground, onError });
  }

  start() {
    if (this.#closed || this.#started) return;
    this.#started = true;
    this.#binding = this.liveTv.bindSaveObserver(parent => this.#reserve(parent));
  }

  #report(error: unknown) {
    try { void Promise.resolve(this.onError(error)).catch(() => {}); }
    catch { /* Observer failures cannot undo folder configuration. */ }
  }

  reconcile() {
    if (this.#closed) return Promise.resolve();
    this.start();
    return this.#binding!.enqueue().catch(error => this.#report(error));
  }

  #reserve(parent?: LiveTvSaveReservation): LiveTvSaveReservation {
    const previous = parent && this.#reservations.get(parent);
    if (parent && !previous?.active || !parent && this.#closed) throw new Error('Recording-folder admission is closed.');
    const group = previous?.group ?? { admission: this.admitOperation(), pending: 0 };
    group.pending++;
    const completion = Promise.withResolvers<void>(), record: ReservationRecord = { active: true, committed: false, group };
    this.#pending.add(completion.promise);
    const finish = () => {
      if (!record.active) return;
      record.active = false;
      this.#pending.delete(completion.promise);
      try { if (--group.pending === 0) group.admission.release(); }
      catch (error) { this.#report(error); }
      completion.resolve();
    };
    const reservation: LiveTvSaveReservation = Object.freeze({
      completion: completion.promise,
      get active() { return record.active; },
      commit: (access: LiveTvConfigurationAccess) => {
        if (!record.active || record.committed) throw new Error('Recording-folder reservation is already settled.');
        record.committed = true;
        const task = this.#tail.then(() => this.runBackground(() => this.#reconcile(group.admission, access)))
          .catch(error => this.#report(error)).finally(finish);
        this.#tail = task;
      },
      cancel: () => { if (!record.committed) finish(); },
    });
    this.#reservations.set(reservation, record);
    return reservation;
  }

  async #exists(identity: string | null | undefined) {
    if (!nonempty(identity) || identity.includes('\0')) return false;
    try { return (await this.mediaAssets.stat(identity)).kind === 'directory'; }
    catch (error) { if (absent.has(failureProperty(error, 'code'))) return false; throw error; }
  }

  async #recordingFolders(access: LiveTvConfigurationAccess) {
    const configuration = (await access.getConfiguration())!;
    const defaultPath = nonempty(configuration.RecordingPath) ? configuration.RecordingPath
      : path.join(this.dataPath, 'livetv', 'recordings');
    const result: RecordingFolder[] = [];
    if (await this.#exists(defaultPath)) result.push({ Name: 'Recordings', Locations: [defaultPath], CollectionType: null });
    for (const [field, Name, CollectionType] of [['MovieRecordingPath', 'Recorded Movies', 'movies'],
      ['SeriesRecordingPath', 'Recorded Shows', 'tvshows']] as const) {
      const location = (await access.getConfiguration())![field];
      if (nonempty(location) && !ordinalIgnoreCaseEquals(location, defaultPath) && await this.#exists(location)) {
        result.push({ Name, Locations: [location], CollectionType });
      }
    }
    return result;
  }

  async #reconcile(libraryConfiguration: FolderAdmission, access: LiveTvConfigurationAccess) {
    const recordingFolders = await this.#recordingFolders(access);
    const currentPaths = new Set(recordingFolders.flatMap(folder => folder.Locations));
    this.onLocations?.([...currentPaths]);
    const virtualFolders = await libraryConfiguration.getVirtualFolders();
    const existingPaths = virtualFolders.flatMap(folder => folder.Locations);
    const pathsAdded = [];
    for (const folder of recordingFolders) {
      const pathsToCreate = folder.Locations.filter(location => !existingPaths.some(existing => nativeFileSystemPathsEqual(existing, location)));
      if (!pathsToCreate.length) continue;
      const options = { ...defaultLibraryOptions(), PathInfos: pathsToCreate.map(Path => ({ Path })) };
      try { await libraryConfiguration.addVirtualFolder(folder.Name, folder.CollectionType, options, true); }
      catch (error) { this.#report(error); }
      pathsAdded.push(...pathsToCreate);
    }
    const configuration = (await access.getConfiguration())!;
    if (configuration.MediaLocationsCreated == null) throw new TypeError('The recorded media locations are null.');
    const activeLocations = [...currentPaths];
    const pathsToRemove = [...new Set(configuration.MediaLocationsCreated)]
      .filter(location => !activeLocations.some(current => nativeFileSystemPathsEqual(current, location)));
    if (pathsAdded.length || pathsToRemove.length) {
      const previousLocations = configuration.MediaLocationsCreated;
      const nextLocations = [...new Set([...previousLocations, ...pathsAdded])]
        .filter(location => !pathsToRemove.some(removed => nativeFileSystemPathsEqual(removed, location)));
      const changed = nextLocations.length !== previousLocations.length
        || nextLocations.some((location, index) => location !== previousLocations[index]);
      if (changed) {
        configuration.MediaLocationsCreated = nextLocations;
        await access.saveConfiguration(configuration, 'livetv');
      }
    }
    for (const location of pathsToRemove) await this.#removePath(libraryConfiguration, location);
  }

  async #removePath(libraryConfiguration: FolderAdmission, location: string | null) {
    let requiresRefresh = false;
    for (const folder of await libraryConfiguration.getVirtualFolders()) {
      if (!folder.Locations.some(existing => ordinalIgnoreCaseEquals(existing, location))) continue;
      if (folder.Locations.length === 1) {
        try { await libraryConfiguration.removeVirtualFolder(folder.Name, true); }
        catch (error) { this.#report(error); }
      } else {
        try { await libraryConfiguration.removeMediaPath(folder.Name, location); requiresRefresh = true; }
        catch (error) { this.#report(error); }
      }
    }
    if (requiresRefresh) await this.queueLibraryScan();
  }

  async drain() {
    while (this.#pending.size) await Promise.all(this.#pending);
  }

  close() {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    this.#binding?.close();
    return this.#closing = this.drain();
  }
}
