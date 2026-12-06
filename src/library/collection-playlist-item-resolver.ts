import path from 'node:path';
import { clrTrim } from '../metadata/whitespace.js';
import { ordinalIgnoreCaseEquals, ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { nativeFileName, nativeFileNameWithoutExtension } from './native-path.js';
import { failureProperty } from '../core/operation-failure.js';
import type { ResolverCandidate, ResolverCandidateContext, ResolverClaim,
  ResolverCollection, ResolverDirectorySnapshot, ResolverParent } from './directory-resolver-contracts.js';

export const boxSetNativeType = 'MediaBrowser.Controller.Entities.Movies.BoxSet';
const playlistNativeType = 'MediaBrowser.Controller.Playlists.Playlist';
const playlistsFolderNativeType = 'Emby.Server.Implementations.Playlists.PlaylistsFolder';
const playlistExtensions = new Set(['.M3U', '.M3U8', '.PLS', '.WPL', '.ZPL']);
const withheld = Object.freeze({ withhold: true });

function withoutMarker(name: string, marker: string) {
  let result = '', offset = 0;
  for (let index = 0; index <= name.length - marker.length; index++) {
    if (!ordinalIgnoreCaseEquals(name.slice(index, index + marker.length), marker)) continue;
    result += name.slice(offset, index);
    offset = index + marker.length;
    index = offset - 1;
  }
  return offset === 0 ? null : clrTrim(result + name.slice(offset));
}

function claim(candidate: ResolverCandidate, nativeType: string, name: string | null | undefined,
  parent: ResolverParent | null | undefined, { playlist = false, file = false } = {}): ResolverClaim {
  return {
    nativeType,
    primary: candidate,
    consumedPaths: [candidate],
    traversal: playlist ? 'none' : 'children',
    draft: {
      // An empty resolver name is filled by ResolverHelper, including the
      // deliberately empty stem of a file named only ".m3u".
      ...(name ? { Name: name } : {}),
      IsFolder: true,
      MediaType: file ? 'Audio' : 'Unknown',
      SourceType: 'Library',
      columns: { IsInMixedFolder: file },
      data: { IsRoot: parent == null,
        ...(playlist ? { OpenAccess: true, PlaylistMediaType: file ? 'Audio' : 'Unknown' } : {}) }
    }
  };
}

function canInspectMarkers(snapshot: ResolverDirectorySnapshot | null | undefined, collectionContext: ResolverCollection | null | undefined,
  confirmWeakDirectory: ResolverCandidateContext['confirmWeakDirectory']): snapshot is ResolverDirectorySnapshot {
  if (!Array.isArray(snapshot?.candidates)) return false;
  // In a TV additions-only scan, a visible marker still wins. Without one,
  // pass the directory to the TV resolver for its independent positive stat.
  return snapshot.listing?.deletionSafe === true || (collectionContext?.collectionType === 'tvshows'
    && typeof confirmWeakDirectory === 'function' && snapshot.listing?.consistency === 'weak' && snapshot.listing.complete === true);
}

function pathApi(value: string) {
  if (typeof value === 'string' && value.startsWith('/') && !value.startsWith('//')) return path.posix;
  return process.platform === 'win32' || /^[A-Za-z]:|\\/u.test(value) ? path.win32 : path.posix;
}

/** Pinned BoxSetResolver: no collection gate, exact collection.xml path,
 * including a directory entry with that name. Provider attributes are applied
 * by the shared resolver initialization before saving the native entity. */
export function createBoxSetItemResolver() {
  return Object.freeze({
    id: 'builtin-boxset-items',
    priority: 1,
    nativeTypes: { [boxSetNativeType]: { isFolder: true } },
    async resolveDirectory({ parent, candidate, peekDirectory, collectionContext, confirmWeakDirectory }: ResolverCandidateContext) {
      if (candidate?.entry?.kind !== 'directory') return null;
      const name = nativeFileName(candidate.identityPath);
      if (!name) return null;
      const stripped = withoutMarker(name, '[boxset]');
      if (stripped !== null) return claim(candidate, boxSetNativeType, stripped, parent);
      const snapshot = await peekDirectory?.(candidate);
      if (!canInspectMarkers(snapshot, collectionContext, confirmWeakDirectory)) return withheld;
      const xmlPath = pathApi(candidate.identityPath).join(candidate.identityPath, 'collection.xml');
      return snapshot.candidates.some(child => child.identityPath === xmlPath)
        ? claim(candidate, boxSetNativeType, clrTrim(name), parent) : null;
    }
  });
}

/** Pinned PlaylistResolver runs before BoxSet at the same native priority.
 * Playlist directories and external playlist files are logical folders, never
 * recursive filesystem scan roots. External file parsing has its own provider. */
export function createPlaylistItemResolver() {
  return Object.freeze({
    id: 'builtin-playlist-items',
    priority: 1,
    productionMediaScope: 'playlist-files-and-logical-directories',
    nativeTypes: { [playlistNativeType]: { isFolder: true } },
    resolveFile({ parent, collectionContext, candidate }: ResolverCandidateContext) {
      if (candidate?.entry?.kind !== 'file') return null;
      const collectionType = collectionContext?.collectionType;
      if (collectionType != null && collectionType !== 'music') return null;
      const name = nativeFileName(candidate.identityPath), dot = name.lastIndexOf('.');
      if (dot < 0 || !playlistExtensions.has(ordinalIgnoreCaseKey(name.slice(dot)))) return null;
      return claim(candidate, playlistNativeType, nativeFileNameWithoutExtension(name), parent, { playlist: true, file: true });
    },
    async resolveDirectory({ parent, candidate, peekDirectory, collectionContext, confirmWeakDirectory }: ResolverCandidateContext) {
      if (candidate?.entry?.kind !== 'directory') return null;
      // Path.TrimEndingDirectorySeparator removes one trailing separator; it
      // must not acquire Node's basename normalization of arbitrary endings.
      const value = /[\\/]$/u.test(candidate.identityPath)
        ? candidate.identityPath.slice(0, -1) : candidate.identityPath;
      const name = nativeFileName(value);
      if (!name) return null;
      const stripped = withoutMarker(name, '[playlist]');
      if (stripped !== null) return claim(candidate, playlistNativeType, stripped, parent, { playlist: true });
      if ((parent?.NativeType ?? parent?.Type) === playlistsFolderNativeType || parent?.Type === 'PlaylistsFolder') {
        return claim(candidate, playlistNativeType, name, parent, { playlist: true });
      }
      let snapshot;
      try {
        // Directory.EnumerateFiles does not consult the item ignore chain.
        snapshot = await peekDirectory?.(candidate, { forExtras: true });
      } catch (error) {
        const code = failureProperty(error, 'code');
        if (code === 'not-found' || code === 'not-directory') return null;
        throw error;
      }
      if (!canInspectMarkers(snapshot, collectionContext, confirmWeakDirectory)) return withheld;
      return snapshot.candidates.some(child => child.entry.kind === 'file'
        && ordinalIgnoreCaseKey(child.identityPath).endsWith('PLAYLIST.XML'))
        ? claim(candidate, playlistNativeType, name, parent, { playlist: true }) : null;
    }
  });
}
