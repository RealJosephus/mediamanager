import assert from 'node:assert/strict';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export interface EmbyRequestOptions {
  token?: string | null;
  method?: string;
  body?: unknown;
  form?: boolean;
  deviceId?: string;
}

export interface SectionItem { Id: string; Name: string; Path?: string; Guid?: string }
type ItemPage = { Items: SectionItem[] };
type Selector = 'Tags' | 'Genres' | 'Studios';
export interface SectionIdentities {
  reader: string; administrator: string; other: string;
  itemNames?: Record<string, string>;
  libraryNames?: Record<string, { name: string; guid?: string }>;
  selectors?: Partial<Record<Selector, SectionItem>>;
  sectionId?: string;
  homeLibraryId?: string;
  controlledSectionId?: string;
  modelSectionId?: string;
  generatedSectionIds?: string[];
  tieReader?: string;
  items?: string[];
}
export interface EmbyUser { Id: string; Name: string; Policy: Record<string, unknown>; Configuration: Record<string, unknown> }

export interface EmbyCaptureScenario {
  call<Body = unknown>(label: string, route: string, options?: EmbyRequestOptions): Promise<{ status: number; bodyJson?: Body }>;
  reader: EmbyUser; other: EmbyUser; token: string; otherToken: string; items: SectionItem[];
  report: { identities: SectionIdentities; metadataMovie?: { name: string; bytes: string; limitation: string } };
  instance: string; restart(): Promise<void>;
}

async function prepareLibraries({ call, reader, token, items, report, instance }: EmbyCaptureScenario) {
  const user = '/Users/' + reader.Id;
  const primary = items.find((item) => item.Name === 'Controlled audio A');
  assert.ok(primary?.Path);
  const actualSource = await realpath(primary.Path), actualInstance = await realpath(instance);
  assert.ok(actualSource.startsWith(actualInstance + path.sep));
  const media = path.join(instance, 'controlled-secondary-music');
  await mkdir(media);
  await writeFile(path.join(media, 'Controlled outside audio D.wav'), await readFile(actualSource));
  const added = await call('section-add-second-library', '/Library/VirtualFolders?name=Controlled%20secondary%20music&collectionType=music&refreshLibrary=true', {
    method: 'POST', body: { LibraryOptions: { PathInfos: [{ Path: media }], EnableRealtimeMonitor: false,
      EnableInternetProviders: false, SaveLocalMetadata: false, MetadataSavers: [],
      TypeOptions: ['Audio', 'MusicAlbum', 'MusicArtist'].map(Type => ({ Type, MetadataFetchers: [], ImageFetchers: [] })) } },
  });
  assert.ok(added.status < 300);
  const deadline = Date.now() + 60000;
  let all: { status: number; bodyJson?: ItemPage };
  while (true) {
    all = await call<ItemPage>('section-await-second-library', user + '/Items?Recursive=true&IncludeItemTypes=Audio&Fields=Path&Limit=10', { token });
    if (all.bodyJson?.Items?.length === 4) break;
    assert.ok(Date.now() < deadline, 'The second real audio library was not scanned.');
    await delay(500);
  }
  report.identities.itemNames = Object.fromEntries(all.bodyJson.Items.map(item => [item.Id, item.Name]));
  const views = await call<ItemPage>('section-views', user + '/Views', { token });
  assert.ok(views.bodyJson?.Items);
  report.identities.libraryNames = Object.fromEntries(views.bodyJson.Items.map(item => [item.Id, { name: item.Name, guid: item.Guid }]));
  const library = views.bodyJson.Items.find(item => item.Name === 'Controlled music');
  assert.ok(library?.Id);
  const original = await call<Record<string, unknown>>('section-read-editable-audio', user + '/Items/' + primary.Id + '?Fields=Tags,Genres,Studios,ProviderIds', { token });
  assert.equal(original.status, 200);
  const edit = await call('section-set-metadata', '/Items/' + primary.Id, { method: 'POST', body: {
    ...original.bodyJson, TagItems: ['Sports', 'Repeat', 'Controlled tag'].map(Name => ({ Name })), GenreItems: [{ Name: 'Controlled genre' }],
  } });
  assert.equal(edit.status, 204);
  await call('section-audio-after-metadata', user + '/Items/' + primary.Id + '?Fields=Tags,Genres,Studios', { token });
  await call('section-favorite-audio', user + '/FavoriteItems/' + primary.Id, { token, method: 'POST' });
  await call('section-played-audio', user + '/PlayedItems/' + primary.Id, { token, method: 'POST' });
  const moviePath = path.join(instance, 'controlled-filter-movies');
  await mkdir(moviePath);
  // A valid PCM WAV at a video filename exercises metadata classification;
  // this fixture has no video stream and makes no playback assertion.
  await writeFile(path.join(moviePath, 'Controlled metadata movie.mkv'), await readFile(actualSource));
  assert.ok((await call('section-add-movie-library', '/Library/VirtualFolders?name=Controlled%20movies&collectionType=movies&refreshLibrary=true', {
    method: 'POST', body: { LibraryOptions: { PathInfos: [{ Path: moviePath }], EnableRealtimeMonitor: false,
      EnableInternetProviders: false, SaveLocalMetadata: false, MetadataSavers: [],
      TypeOptions: [{ Type: 'Movie', MetadataFetchers: [], ImageFetchers: [] }] } },
  })).status < 300);
  let movie: SectionItem | undefined;
  const movieDeadline = Date.now() + 60000;
  while (true) {
    const scanned = await call<ItemPage>('section-await-movie', user + '/Items?Recursive=true&IncludeItemTypes=Movie&Limit=4', { token });
    movie = scanned.bodyJson?.Items?.find((item) => item.Name === 'Controlled metadata movie');
    if (movie) break;
    assert.ok(Date.now() < movieDeadline, 'The metadata-only Movie fixture was not scanned.');
    await delay(500);
  }
  const movieBefore = await call<Record<string, unknown>>('section-read-editable-movie', user + '/Items/' + movie.Id + '?Fields=Studios', { token });
  assert.equal((await call('section-set-movie-studio', '/Items/' + movie.Id, { method: 'POST', body: {
    ...movieBefore.bodyJson, Studios: [{ Name: 'Controlled studio' }],
  } })).status, 204);
  await call('section-movie-after-metadata', user + '/Items/' + movie.Id + '?Fields=Studios', { token });
  report.identities.itemNames[movie.Id] = movie.Name;
  report.metadataMovie = { name: movie.Name, bytes: 'Exact copy of the controlled PCM WAV input.',
    limitation: 'Metadata query classification only; no video stream, generation or playback validation.' };
  const allViews = await call<ItemPage>('section-all-views', user + '/Views', { token });
  assert.ok(allViews.bodyJson?.Items);
  report.identities.libraryNames = Object.fromEntries(allViews.bodyJson.Items.map(item => [item.Id, { name: item.Name, guid: item.Guid }]));
  const selectors: Partial<Record<Selector, SectionItem>> = {};
  for (const [route, name] of [['Tags', 'Controlled tag'], ['MusicGenres', 'Controlled genre'], ['Studios', 'Controlled studio']] as const) {
    const result = await call<ItemPage | SectionItem[]>('section-selectors-' + route, `/${route}?UserId=${reader.Id}&Recursive=true&IncludeItemTypes=Audio,Movie`, { token });
    assert.equal(result.status, 200);
    const key = route === 'MusicGenres' ? 'Genres' : route;
    const candidates = Array.isArray(result.bodyJson) ? result.bodyJson : result.bodyJson?.Items;
    assert.ok(candidates);
    const selected = candidates.find(item => item.Name === name);
    assert.ok(selected?.Id, 'The actual metadata selector must be nonempty: ' + route);
    selectors[key] = selected;
    const id = selected.Id;
    const choices = { UserId: reader.Id, Recursive: 'true', EnableImages: 'false', EnableUserData: 'false', Limit: '1' };
    for (const [label, params] of [
      ['selected', { Ids: id }], ['unrelated', { Ids: primary.Id }], ['second', { StartIndex: '1' }],
      ['search', { SearchTerm: 'Contro' }], ['miss', { SearchTerm: 'Nonexistent' }],
    ] as const) {
      await call('choice-' + route + '-' + label, '/' + route + '?' + new URLSearchParams({ ...choices, ...params }), { token });
    }
    await call('choice-' + route + '-as-item', user + '/Items?' + new URLSearchParams({ ...choices, Ids: id }), { token });
    await call('choice-' + route + '-single-item', user + '/Items/' + id, { token });
  }
  report.identities.selectors = selectors;
  return { user, movie, primary, library, selectors };
}

export async function captureNamedChoices(input: EmbyCaptureScenario) {
  const { user, movie, primary } = await prepareLibraries(input);
  await captureChoices(input, user, movie, primary);
}

export async function captureSectionItems(input: EmbyCaptureScenario) {
  const { call, reader, other, token, otherToken, items, report, restart } = input;
  const { user, movie, primary, library, selectors } = await prepareLibraries(input);
  const base = { SectionType: 'items', CustomName: 'Controlled section items', ItemTypes: ['Audio', 'Movie'], SortBy: 'SortName', SortOrder: 'Descending', Query: {} };
  assert.equal((await call('section-create', user + '/HomeSections', { token, method: 'POST', body: base })).status, 204);
  const layout = await call<Array<{ Id: string; CustomName: string }>>('section-created-layout', user + '/HomeSections?IsEditMode=true', { token });
  const section = layout.bodyJson?.find(item => item.CustomName === base.CustomName);
  assert.ok(section?.Id); report.identities.sectionId = section.Id;
  const read = (label: string, extra: Record<string, string> = {}, options: EmbyRequestOptions = {}) => call(label, user + '/Sections/' + section.Id + '/Items?' + new URLSearchParams({ Limit: '10', ...extra }), { token, ...options });
  const save = <Value extends object>(label: string, changes: Value) => call(label, user + '/HomeSections', { token, method: 'POST', body: { ...base, Id: section.Id, ...changes } });
  await read('section-items-default');
  await read('section-items-page', { StartIndex: '1', Limit: '2' });
  await read('section-items-no-count', { StartIndex: '1', Limit: '2', EnableTotalRecordCount: 'false' });
  await read('section-items-request-sort', { SortBy: 'SortName', SortOrder: 'Ascending' });
  await read('section-items-request-types', { IncludeItemTypes: 'Movie' });
  await read('section-items-request-favorite', { IsFavorite: 'true' });
  for (const key of ['IsFavorite', 'IsPlayed', 'IsResumable', 'IsMovie', 'IsSeries', 'IsSports', 'IsNews', 'IsRepeat']) {
    for (const value of [true, false]) {
      await save(`section-save-${key}-${value}`, { Query: { [key]: value } });
      await read(`section-items-${key}-${value}`);
    }
  }
  for (const [field, value] of [['StudioIds', [selectors.Studios!.Id]], ['GenreIds', [selectors.Genres!.Id]],
    ['TagIds', [selectors.Tags!.Id]], ['CollectionTypes', ['music']], ['CollectionTypes', ['movies']]] satisfies [unknown, unknown][]) {
    const label = field === 'CollectionTypes' ? field + '-' + value[0] : field;
    await save('section-save-' + label, { Query: { [field]: value } }); await read('section-items-' + label);
  }
  await save('section-save-favorite-precedence', { Query: { IsFavorite: true } });
  await read('section-items-favorite-precedence', { IsFavorite: 'false' });
  await save('section-save-excluded-primary', { ExcludedFolders: [library.Id] });
  await read('section-items-excluded-primary');
  await save('section-save-parent-primary', { ParentId: library.Id });
  await read('section-items-parent-primary');
  // Distinguish the saved media types from the library categories that the
  // server adds implicitly. Use the same user, rows and section across reads.
  const musicId = library.Guid;
  assert.ok(musicId);
  for (const [label, changes] of [
    ['movie', { ItemTypes: ['Movie'] }],
    ['movie-and-audio', { ItemTypes: ['Movie', 'Audio'] }],
    ['movie-only-music', { ItemTypes: ['Movie'], Query: { CollectionTypes: ['music'] } }],
    ['movie-in-movies', { ItemTypes: ['Movie'], Query: { CollectionTypes: ['movies'] } }],
    ['movie-studio', { ItemTypes: ['Movie'], Query: { StudioIds: [selectors.Studios!.Id] } }],
    ['movie-studio-in-movies', { ItemTypes: ['Movie'], Query: { CollectionTypes: ['movies'], StudioIds: [selectors.Studios!.Id] } }],
    ['audio', { ItemTypes: ['Audio'] }],
    ['audio-in-movies', { ItemTypes: ['Audio'], Query: { CollectionTypes: ['movies'] } }],
    ['both-libraries', { Query: { CollectionTypes: ['music', 'movies'] } }],
    ['unmatched-library', { Query: { CollectionTypes: ['tvshows'] } }],
    ['any', { ItemTypes: [] }],
    ['any-in-movies', { ItemTypes: [], Query: { CollectionTypes: ['movies'] } }],
    ['video', { ItemTypes: ['Video'] }],
    ['unknown-type', { ItemTypes: ['ControlledFutureType'] }],
    ['parent-audio', { ItemTypes: ['Audio'], ParentId: library.Id }],
    ['parent-audio-guid', { ItemTypes: ['Audio'], ParentId: musicId }],
    ['exclude-audio-guid', { ItemTypes: ['Audio'], ExcludedFolders: [musicId] }],
    ['exclude-primary-both', { Query: { CollectionTypes: ['music', 'movies'] }, ExcludedFolders: [library.Id] }],
    ['random', { SortBy: 'Random', SortOrder: 'Ascending' }],
  ] as const) {
    assert.equal((await save('section-save-' + label, changes)).status, 204, label);
    await read('section-items-' + label, { RandomSeed: '847' });
  }
  await read('section-items-random-first', { StartIndex: '0', Limit: '2', RandomSeed: '847' });
  await read('section-items-random-last', { StartIndex: '2', Limit: '2', RandomSeed: '847' });
  await read('section-items-random-repeat', { RandomSeed: '847' });
  await read('section-items-random-fresh', { RandomSeed: '175' });
  await save('section-save-reset', {});
  await call('section-items-cross-user', `/Users/${other.Id}/Sections/${section.Id}/Items?Limit=10`, { token });
  await call('section-items-target-own', `/Users/${other.Id}/Sections/${section.Id}/Items?Limit=10`, { token: otherToken });
  await call('section-restrict-primary-only', user + '/Policy', { method: 'POST', body: { ...reader.Policy,
    EnableAllFolders: false, EnabledFolders: [library.Guid ?? library.Id] } });
  await read('section-items-primary-access-only');
  await save('section-save-excluded-with-restricted-access', { ExcludedFolders: [library.Id] });
  await read('section-items-excluded-with-restricted-access');
  await call('section-restore-policy', user + '/Policy', { method: 'POST', body: reader.Policy });
  await save('section-save-before-restart', {});
  await restart();
  await read('section-items-after-restart');
  for (const otherType of ['MusicArtist', 'MusicAlbum', 'MusicVideo', 'Episode', 'Book', 'Series', 'AudioBook', 'Photo', 'FutureKind']) {
    await save('scope-save-' + otherType, { ItemTypes: ['Movie', otherType] });
    await read('scope-read-' + otherType);
  }
  const playlist = await call<{ Id: string }>('linked-create-playlist', '/Playlists?' + new URLSearchParams({
    Name: 'Ordered listening', UserId: reader.Id, Ids: items.map(item => item.Id).join(','),
  }), { token, method: 'POST' });
  const collection = await call<{ Id: string }>('linked-create-collection', '/Collections?' + new URLSearchParams({
    Name: 'Controlled cinema', UserId: reader.Id, Ids: movie.Id,
  }), { method: 'POST' });
  for (const [kind, type, id] of [
    ['playlist', 'Playlist', playlist.bodyJson?.Id], ['boxset', 'BoxSet', collection.bodyJson?.Id],
  ] as const) {
    if (!id) continue;
    const list = user + '/Items?' + new URLSearchParams({ Recursive: 'true', IncludeItemTypes: type, Ids: id });
    await call('choice-' + kind + '-selected', list, { token });
    await call('choice-' + kind + '-members', user + '/Items?ParentId=' + id, { token });
    for (const [label, fields] of [
      ['linked', { ParentId: id }], ['ascending', { ParentId: id, SortBy: 'SortName', SortOrder: 'Ascending' }],
      ['descending', { ParentId: id, SortBy: 'SortName', SortOrder: 'Descending' }],
      ['without-parent', {}], ['directory', { SectionType: kind === 'playlist' ? 'playlists' : 'collections' }],
    ] as const) {
      const key = kind + '-' + label;
      await call('linked-save-' + key, user + '/HomeSections', { token, method: 'POST',
        body: { Id: section.Id, SectionType: kind, CustomName: 'Linked section', ...fields } });
      await read('linked-read-' + key);
      await read('linked-page-' + key, { Limit: '1', StartIndex: '1' });
    }
  }
  await captureChoices(input, user, movie, primary);
}

async function captureChoices({ call, reader, token }: EmbyCaptureScenario, user: string, movie: SectionItem, primary: SectionItem) {
  // The editor resolves existing label IDs separately from browsing labels
  // for a media type. Reproduce the full query used by a paged client.
  const updated = await call<Record<string, unknown>>('choices-current-movie', user + '/Items/' + movie.Id + '?Fields=Studios,Genres,Tags', { token });
  assert.equal((await call('choices-edit-movie', '/Items/' + movie.Id, { method: 'POST', body: {
    ...updated.bodyJson, GenreItems: [{ Name: 'Travel' }, { Name: 'Expedition' }],
    TagItems: [{ Name: 'Alpine' }, { Name: 'Railway' }], Studios: [{ Name: 'Controlled studio' }],
  } })).status, 204);
  for (const [path, media, name, entity] of [
    ['Genres', 'Movie', 'Travel', 'Genre'], ['MusicGenres', 'Audio', 'Controlled genre', 'MusicGenre'],
    ['Tags', 'Movie', 'Alpine', 'Tag'], ['Studios', 'Movie', 'Controlled studio', 'Studio'],
  ] as const) {
    const base = { UserId: reader.Id, Recursive: 'true', StartIndex: '0', Limit: '48', SortBy: 'SortName',
      SortOrder: 'Ascending', EnableTotalRecordCount: 'true', EnableImages: 'false', EnableUserData: 'false' };
    const readChoices = (label: string, params: Record<string, string>) =>
      call<ItemPage>('choices-' + path + '-' + label, '/' + path + '?' + new URLSearchParams({ ...base, ...params }), { token });
    const list = await readChoices('browse', { IncludeItemTypes: media });
    const selected = list.bodyJson?.Items.find(item => item.Name === name);
    assert.ok(selected?.Id, 'Missing label for ' + path);
    const Ids = selected.Id;
    await readChoices('by-id', { Ids });
    await readChoices('by-media-kind', { Ids, IncludeItemTypes: media });
    await readChoices('by-kind', { Ids, IncludeItemTypes: entity });
    await readChoices('by-both', { Ids, IncludeItemTypes: media + ',' + entity });
    await readChoices('other-media', { Ids, IncludeItemTypes: media === 'Movie' ? 'Audio' : 'Movie' });
    await readChoices('mismatch', { Ids, SearchTerm: 'No match' });
    await readChoices('page', { Ids: list.bodyJson!.Items.map(item => item.Id).join(','), Limit: '1', StartIndex: '1' });
    // The Web filter menu moves saved labels to OuterIds. Observe label and
    // media selection independently, including simultaneous constraints.
    const OuterIds = selected.Id;
    await readChoices('outer', { OuterIds });
    await readChoices('outer-by-media', { OuterIds, IncludeItemTypes: media });
    await readChoices('outer-missing', { OuterIds: movie.Id, IncludeItemTypes: media });
    await readChoices('outer-other-media', { OuterIds, IncludeItemTypes: media === 'Movie' ? 'Audio' : 'Movie' });
    await readChoices('outer-search', { OuterIds, SearchTerm: 'No match' });
    await readChoices('outer-page', { OuterIds: list.bodyJson!.Items.map(item => item.Id).join(','), Limit: '1', StartIndex: '1' });
    await readChoices('media-id', { Ids: movie.Id, IncludeItemTypes: media });
    await readChoices('both-ids', { Ids: movie.Id, OuterIds, IncludeItemTypes: media });
    await readChoices('both-labels', { Ids, OuterIds, IncludeItemTypes: media });
    await readChoices('outer-by-kind', { OuterIds, IncludeItemTypes: entity });
    await readChoices('outer-by-both', { OuterIds, IncludeItemTypes: media + ',' + entity });
    await readChoices('outer-with-source', { OuterIds, Ids: media === 'Movie' ? movie.Id : primary.Id });
    await readChoices('outer-with-unrelated', { OuterIds, Ids: media === 'Movie' ? primary.Id : movie.Id });
    await readChoices('outer-invalid', { OuterIds: 'invalid' });
    await readChoices('outer-zero', { OuterIds: '0' });
    await readChoices('outer-after-page', { OuterIds, StartIndex: '1' });
    const other = list.bodyJson!.Items.find(entry => entry.Id !== Ids);
    if (other) {
      await readChoices('distinct-labels', { Ids: other.Id, OuterIds, IncludeItemTypes: media });
      await readChoices('intersect-labels', { Ids: other.Id + ',' + Ids, OuterIds, IncludeItemTypes: media });
    }
  }
}
