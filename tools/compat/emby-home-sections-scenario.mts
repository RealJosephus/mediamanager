import assert from 'node:assert/strict';
import type { EmbyCaptureScenario, EmbyRequestOptions } from './emby-section-items-scenario.mts';

interface HomeSection {
  Id: string;
  ParentId?: string | null;
  CustomName?: string | null;
  SectionType?: string | null;
  Query?: Record<string, unknown> | null;
}

export async function captureHomeModel({ call, reader, token, report, restart }: Pick<EmbyCaptureScenario, 'call' | 'reader' | 'token' | 'report' | 'restart'>) {
  const user = '/Users/' + reader.Id;
  const save = (label: string, body: unknown) => call(label, user + '/HomeSections', { method: 'POST', token, body });
  const read = (label: string) => call<HomeSection[]>(label, user + '/HomeSections?IsEditMode=true', { token });
  const initial = await read('model-default');
  assert.equal(initial.status, 200);
  const body = { SectionType: 'items', CustomName: 'Controlled model', ItemTypes: ['Audio'], SortBy: 'SortName',
    SortOrder: 'descending', RefreshInterval: 1234, CardSizeOffset: -2, Monitor: ['controlled'],
    PremiumFeature: 'controlled', PremiumMessage: 'Controlled feature message',
    TextInfo: { Id: 'controlled', Name: 'Controlled text', Text: 'Unicode 設定\0text', Level: 0 },
    Query: { IsRepeat: true, IsKids: true, HasSubtitles: true, IsMovie: false, IsNews: false,
      IsSports: true, IsSeries: false, IsResumable: true, IsFavorite: true, IsPlayed: false,
      StudioIds: [], TagIds: [], GenreIds: [], CollectionTypes: ['music'], UnknownFilter: 'unbound' },
    UnknownProperty: 'unbound' };
  const created = await save('model-create', body);
  assert.equal(created.status, 204);
  const after = await read('model-after-create'), section = after.bodyJson?.find(section => section.CustomName === body.CustomName);
  assert.ok(section?.Id);
  report.identities.modelSectionId = section.Id;
  const update = { ...body, Id: section.Id };
  for (const [label, values] of [['model-string-sort-order', { SortOrder: 'controlled-order' }],
    ['model-number-sort-order', { SortOrder: 2 }], ['model-string-boolean', { Query: { IsFavorite: 'true' } }]] as const) {
    await save(label, { ...update, ...values });
    await read(label + '-readback');
  }
  await save('model-reset-valid', update);
  await read('model-before-restart');
  await restart();
  await read('model-after-restart');
}

export async function captureHomeSections({ call, reader, other, token, otherToken, items, report, restart }: EmbyCaptureScenario) {
  const user = '/Users/' + reader.Id, target = '/Users/' + other.Id;
  const read = (label: string, suffix = '?IsEditMode=true', options: EmbyRequestOptions = {}) => call<HomeSection[]>(label, user + '/HomeSections' + suffix, { token, ...options });
  const save = (label: string, body: unknown, options: EmbyRequestOptions = {}) => call(label, user + '/HomeSections', { token, method: 'POST', body, ...options });
  const mutation = (label: string, action: 'Move' | 'Delete', body: unknown, options: EmbyRequestOptions = {}) => call(label, user + '/HomeSections/' + action, { token, method: 'POST', body, ...options });
  const sectionItems = (label: string, id: string, suffix = '', options: EmbyRequestOptions = {}) => {
    const query = new URLSearchParams({ Fields: 'CanDownload', Limit: '10' });
    for (const [key, value] of new URLSearchParams(suffix)) query.set(key, value);
    return call(label, user + '/Sections/' + encodeURIComponent(id) + '/Items?' + query, { token, ...options });
  };
  const initial = await read('home-default-edit');
  assert.equal(initial.status, 200);
  assert.ok(initial.bodyJson && initial.bodyJson.length > 0);
  for (const [label, suffix] of [['home-default-expanded', ''], ['home-default-desktop', '?DisplayMode=desktop'],
    ['home-default-tv', '?DisplayMode=tv'], ['home-invalid-edit', '?IsEditMode=invalid'], ['home-unknown-mode', '?DisplayMode=unknown']]) await read(label, suffix);
  const expanded = await read('home-expanded-sections', '?DisplayMode=mobile,desktop');
  const latest = expanded.bodyJson?.find(section => section.SectionType === 'latestmedia');
  assert.ok(latest?.ParentId, 'The scanned library must produce a real expanded latest-media section.');
  report.identities.homeLibraryId = latest.ParentId;
  report.identities.itemNames = Object.fromEntries(items.map(item => [item.Id, item.Name]));
  await call('home-views', user + '/Views', { token });
  for (const section of initial.bodyJson) await sectionItems('home-items-' + section.Id, section.Id);
  await sectionItems('home-items-latest-expanded', latest.Id);
  await sectionItems('home-items-latest-page', latest.Id, '&StartIndex=1&Limit=1');
  await sectionItems('home-items-latest-count-disabled', latest.Id, '&EnableTotalRecordCount=false');
  await sectionItems('home-items-unknown', 'unknown-section');
  await call('home-cross-read', target + '/HomeSections?IsEditMode=true', { token });
  await call('home-anonymous-read', user + '/HomeSections', { token: null });
  await call('home-anonymous-save', user + '/HomeSections', { token: null, method: 'POST', body: initial.bodyJson[0] });

  const first = initial.bodyJson[0];
  await save('home-save-custom-default', { ...first, CustomName: 'Unicode 設定', Subtitle: 'Controlled subtitle',
    CardSizeOffset: 2, DisplayMode: 'desktop', ScrollDirection: 'vertical', UnknownProperty: 'unbound' });
  await read('home-after-custom-default');
  await read('home-custom-default-mobile', '?DisplayMode=mobile');
  await read('home-custom-default-desktop', '?DisplayMode=desktop');
  await read('home-custom-default-tv', '?DisplayMode=tv');
  await save('home-update-unknown-id', { Id: 'controlled-audio', SectionType: 'items', CustomName: 'Unknown section' });
  await save('home-add-audio-query', { SectionType: 'items', CustomName: 'Controlled audio query',
    ItemTypes: ['Audio'], SortBy: 'SortName', SortOrder: 'Descending', Query: {}, IncludeNextUpInResume: false });
  const custom = await read('home-after-audio-query');
  const audioSection = custom.bodyJson?.find(section => section.CustomName === 'Controlled audio query');
  assert.ok(audioSection?.Id, 'The real server must generate the new query section identity.');
  report.identities.controlledSectionId = audioSection.Id;
  if (audioSection) {
    await sectionItems('home-audio-query-items', audioSection.Id);
    await sectionItems('home-audio-query-page', audioSection.Id, '&StartIndex=1&Limit=1');
    await sectionItems('home-audio-query-no-count', audioSection.Id, '&StartIndex=1&Limit=1&EnableTotalRecordCount=false');
    await call('home-favorite-audio', user + '/FavoriteItems/' + items[0].Id, { token, method: 'POST' });
    await save('home-update-audio-favorites', { ...audioSection, Query: { ...audioSection.Query, IsFavorite: true } });
    await read('home-after-query-filter');
    await sectionItems('home-audio-query-favorites', audioSection.Id);
    await save('home-update-audio-exclude-library', { ...audioSection, ExcludedFolders: [latest.ParentId] });
    await sectionItems('home-audio-query-excluded', audioSection.Id);
    await save('home-restore-audio-query', audioSection);
  }
  await save('home-add-generated-id', { SectionType: 'items', ItemTypes: ['Audio'], CustomName: 'Generated section', Query: {} });
  const generated = await read('home-after-generated-id');
  assert.ok(generated.bodyJson);
  report.identities.generatedSectionIds = generated.bodyJson.filter(section => section.CustomName === 'Generated section').map(section => section.Id);
  await call('home-cross-save', target + '/HomeSections', { token, method: 'POST', body: { ...first, CustomName: 'Cross-path owner' } });
  await read('home-source-after-cross-save');
  await call('home-target-after-cross-save', target + '/HomeSections?IsEditMode=true', { token: otherToken });
  await mutation('home-move-sections', 'Move', { Ids: [audioSection.Id, first.Id], NewIndex: 1 });
  await read('home-after-move');
  await mutation('home-move-unknown', 'Move', { Ids: ['unknown-section'], NewIndex: 0 });
  await read('home-after-unknown-move');
  await mutation('home-move-negative', 'Move', { Ids: [first.Id], NewIndex: -1 });
  await read('home-after-negative-move');
  await mutation('home-delete-unknown', 'Delete', { Ids: ['unknown-section'] });
  await mutation('home-delete-empty', 'Delete', { Ids: [] });
  await mutation('home-delete-null', 'Delete', { Ids: null });
  await read('home-before-copy');
  await call('home-copy-configuration', user + '/CopyData', { method: 'POST', body: { ToUserIds: [other.Id], CopyOptions: ['userconfiguration'] } });
  await call('home-target-after-copy', target + '/HomeSections?IsEditMode=true', { token: otherToken });
  await call('home-restrict-folders', user + '/Policy', { method: 'POST', body: { ...reader.Policy, EnableAllFolders: false, EnabledFolders: [] } });
  await read('home-without-library-access', '?DisplayMode=desktop');
  await sectionItems('home-latest-without-library-access', latest.Id);
  await call('home-restore-folders', user + '/Policy', { method: 'POST', body: reader.Policy });
  await restart();
  const persisted = await read('home-after-restart');
  if (audioSection) await sectionItems('home-audio-query-after-restart', audioSection.Id);
  assert.ok(persisted.bodyJson);
  await mutation('home-delete-all', 'Delete', { Ids: persisted.bodyJson.map(section => section.Id) });
  await read('home-after-delete-all');
  await read('home-expanded-after-delete-all', '?DisplayMode=desktop');
  // Distinguish an insertion boundary from a final row index, including
  // adjacent moves and a move past the last entry.
  await save('position-create', { SectionType: 'resumeaudio', CustomName: 'Office listening', DisplayMode: 'mobile,desktop' });
  const rows = (await read('position-initial')).bodyJson;
  assert.ok(rows && rows.length > 4);
  const selected = rows.find(row => row.CustomName === 'Office listening');
  assert.ok(selected?.Id);
  const move = async (label: string, NewIndex: number, Ids = [selected.Id]) => {
    await mutation('position-' + label, 'Move', { Ids, NewIndex });
    await read('position-' + label + '-result');
  };
  await move('first', 0);
  await move('past-end', rows.length);
  await move('first-again', 0);
  await move('last-index', rows.length - 1);
  await move('start-adjacent', 0);
  await move('second', 1);
  await move('third', 2);
  await move('back-one', 1);
  await move('far', 100);
  await move('middle', 3);
  await move('negative', -1);
  await move('first-pair', 0, [rows[2].Id, rows[1].Id]);
  await move('last-pair', rows.length - 1, [rows[2].Id, rows[1].Id]);
  await move('separated', 2, [rows[0].Id, selected.Id, 'unknown', rows[0].Id]);
  // Repeat with a gap, a target inside the selection, and partial matches.
  await move('gap', 3, [rows[0].Id, rows[1].Id]);
  await move('mixed', 2, [selected.Id, rows[2].Id]);
  await move('earlier', 1, [rows[4].Id, rows[1].Id]);
  await move('pair-unknown', 3, [selected.Id, 'unknown']);
  await move('pair-duplicate', 4, [selected.Id, selected.Id]);
  await move('pair-same', 1, [rows[4].Id, rows[1].Id]);
  await move('triple-down', 4, [rows[3].Id, selected.Id, rows[0].Id]);
  await move('triple-up', 1, [rows[2].Id, rows[3].Id, rows[1].Id]);
  await move('empty', 3, []);
  await move('unknown', 3, ['unknown']);
  await move('first-unchanged', 0, [rows[1].Id, rows[2].Id]);
  await move('outside-pair', rows.length, [rows[1].Id, rows[2].Id]);
  await move('negative-pair', -1, [rows[0].Id, rows[3].Id]);
  await move('last-missing', rows.length - 1, ['missing', selected.Id]);
  await move('first-duplicate', 0, [selected.Id, selected.Id]);
  await move('upper-case', rows.length - 1, [selected.Id.toUpperCase()]);
  await move('same-start-gap', 0, [selected.Id, rows[0].Id]);
  await move('last-distinct', rows.length - 1, [rows[0].Id, rows[3].Id, rows[4].Id]);
  await move('second-duplicate', 1, [rows[3].Id, rows[3].Id]);
  await restart();
  await read('position-restart');
  const upper = selected.Id.toUpperCase();
  await sectionItems('identity-upper-items', upper);
  await sectionItems('identity-upper-default-items', 'RESUMEAUDIO');
  await sectionItems('identity-upper-expanded-items', latest.Id.toUpperCase());
  await save('identity-upper-update', { Id: upper, SectionType: 'items', ItemTypes: ['Audio'], CustomName: 'Updated listening' });
  await read('identity-updated');
  await sectionItems('identity-lower-items', selected.Id);
  await mutation('identity-upper-delete', 'Delete', { Ids: ['RESUMEAUDIO', upper] });
  await read('identity-deleted');
  await mutation('identity-optional-id', 'Move', { Ids: [null, 'ONNOW'], NewIndex: 0 });
  await read('identity-after-optional-id');
  await mutation('identity-default-index', 'Move', { Ids: ['latestmediablock'] });
  await read('identity-after-default-index');
}
