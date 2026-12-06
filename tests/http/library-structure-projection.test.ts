import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fixtureObject } from '../helpers/required-fixture.ts';
import { projectStructureObservation, structureNormalizer } from './fixtures/library-structure-current/observations.mts';

const sample = { method: 'GET', path: '/Library/VirtualFolders?newName=Renamed' };
const originalRoot = path.resolve('original-structure-views'), currentRoot = path.resolve('current-structure-views');
const opaque = { Name: originalRoot, Path: originalRoot, MessageId: originalRoot, traceId: originalRoot,
  LibraryOptions: { PathInfos: [{ Path: originalRoot }] }, Suffix: originalRoot + '\\literal' };
function observation(views: string, temporary: string) {
  const options = { PathInfos: [{ Path: path.join(views, 'Library'), Unknown: structuredClone(opaque) }],
    SeasonZeroDisplayName: originalRoot, MetadataSavers: [originalRoot], TypeOptions: [{ MetadataFetchers: [originalRoot] }], Unknown: structuredClone(opaque) };
  const folder = { Name: originalRoot, Locations: [path.join(views, 'Library')], LibraryOptions: options, Unknown: structuredClone(opaque) };
  const file = (relative: string) => ({ path: relative, kind: 'file', bytesBase64: Buffer.from('Reader-equivalent XML layout').toString('base64'),
    options: { accepted: true, value: options } });
  return { name: 'typed paths and opaque text', views, status: 200, contentType: 'application/json; charset=utf-8', allow: '',
    hasJson: true, body: JSON.stringify([folder]), jsonBody: [folder],
    moveAttempts: [{ from: path.join(views, 'Library'), to: path.join(views, temporary) },
      { from: path.join(views, temporary), to: path.join(views, 'Renamed') }],
    beforeFiles: [file('Library/options.xml')], files: [file(temporary + '/options.xml')],
    calls: [{ action: 'create', value: { name: originalRoot, options, Unknown: structuredClone(opaque) } },
      { action: 'add-path', value: { name: originalRoot, info: { Path: path.join(views, 'Library'), Unknown: structuredClone(opaque) } } },
      { action: 'shortcut', value: { directory: path.join(views, temporary), info: { Path: path.join(views, 'Library') } } },
      { action: 'validate-physical', value: { id: 'fixed-item', recursive: true, tokenCanCancel: false, Unknown: structuredClone(opaque) } }],
    events: [{ libraryPath: path.join(views, 'Library'), options, Unknown: structuredClone(opaque) }],
    savedOptions: options, optionsRead: options, injectedFailure: null };
}

test('LibraryStructure projection binds actual path roles and keeps display/provider/unknown values literal', () => {
  const original = observation(originalRoot, 'original-temporary'), current = observation(currentRoot, 'current-temporary');
  const expected = projectStructureObservation(original, sample);
  assert.deepEqual(projectStructureObservation(current, sample), expected);
  const folder = fixtureObject(expected.body, 0);
  assert.equal(folder.Name, originalRoot);
  assert.deepEqual(folder.Unknown, opaque);
  assert.deepEqual(fixtureObject(folder, 'LibraryOptions', 'PathInfos', 0).Unknown, opaque);
  assert.deepEqual(fixtureObject(expected.savedOptions).MetadataSavers, [originalRoot]);
  assert.deepEqual(fixtureObject(expected.events[0]).Unknown, opaque);
  assert.deepEqual(fixtureObject(expected.refreshRequests[0].value).Unknown, opaque);
  for (const change of [(value: { savedOptions: unknown; }) => { value.savedOptions = { ...(value.savedOptions as object), SeasonZeroDisplayName: currentRoot }; },
    (value: { events: Array<{ options: unknown }> }) => { value.events[0].options = { ...(value.events[0].options as object), MetadataSavers: [currentRoot] }; },
    (value: { calls: Array<{ value: { name?: string } }> }) => { value.calls[0].value.name = currentRoot; },
    (value: { body: string }) => { const body = JSON.parse(value.body); body[0].Unknown.Path = currentRoot; value.body = JSON.stringify(body); }]) {
    const changed = structuredClone(current); change(changed);
    assert.notDeepEqual(projectStructureObservation(changed, sample), expected);
  }
});

test('LibraryStructure binds only owned path prefixes and recorded transient moves', () => {
  const row = observation(originalRoot, 'original-temporary'), normalize = structureNormalizer(row, sample);
  assert.equal(normalize(path.join(originalRoot, 'original-temporary', 'notes')), '{views}/temporary-1/notes');
  assert.equal(normalize(path.join(originalRoot, 'Library')), '{views}/Library');
  for (const value of [originalRoot + '-sibling', 'caption ' + path.join(originalRoot, 'Library'), 'caption ' + opaque.Suffix]) assert.equal(normalize(value), value);
  assert.deepEqual(normalize(opaque), opaque);
});

test('LibraryStructure binds the exact rename conflict target only with its HTTP role and existing directory', () => {
  const rename = { method: 'POST', path: '/Library/VirtualFolders/Name?name=Library&newName=Taken' };
  const conflict = (views: string) => {
    const row = observation(views, 'temporary');
    const body = 'The media library already exists at ' + path.join(views, 'Taken') + '.';
    return { ...row, status: 409, body: JSON.stringify(body), jsonBody: body,
      beforeFiles: [...row.beforeFiles, { path: 'Taken', kind: 'directory' }] };
  };
  const original = conflict(originalRoot), current = conflict(currentRoot);
  assert.deepEqual(projectStructureObservation(original, rename), projectStructureObservation(current, rename));
  assert.equal(projectStructureObservation(original, rename).body, 'The media library already exists at {views}/Taken.');
  for (const input of [{ ...rename, method: 'GET' }, { ...rename, path: '/Other?newName=Taken' },
    { ...rename, path: '/Library/VirtualFolders/Name?name=Library&newName=Library' }]) {
    assert.notDeepEqual(projectStructureObservation(original, input), projectStructureObservation(current, input));
  }
  for (const change of [(row: { status: number }) => { row.status = 400; },
    (row: { beforeFiles: Array<{ path: string; }> }) => { row.beforeFiles = row.beforeFiles.filter((file) => file.path !== 'Taken'); },
    (row: { beforeFiles: Array<{ path: string; } | { kind: string; bytesBase64: string; path: string; }> }) => { row.beforeFiles = row.beforeFiles.map((file) => file.path === 'Taken' ? { ...file, kind: 'file', bytesBase64: '' } : file); },
    (row: { body: string; jsonBody: unknown }) => { row.body = JSON.stringify('Ordinary error text: ' + row.jsonBody); },
    (row: { body: string; jsonBody: unknown }) => { row.body = JSON.stringify(row.jsonBody + ' Additional error context.'); }]) {
    const left = structuredClone(original), right = structuredClone(current); change(left); change(right);
    assert.notDeepEqual(projectStructureObservation(left, rename), projectStructureObservation(right, rename));
  }
  const wrongTarget = structuredClone(current); wrongTarget.body = original.body;
  assert.notDeepEqual(projectStructureObservation(original, rename), projectStructureObservation(wrongTarget, rename));
});

test('LibraryStructure preserves raw JSON precision, complete content type and actual ProblemDetails trace presence', () => {
  const row = observation(originalRoot, 'original-temporary');
  Object.assign(row, { status: 400, body: '{"status":400,"title":"Bad request","traceId":"request-trace","errors":{"traceId":["literal"]},"Unknown":{"Path":"literal","ticks":9223372036854775807}}' });
  row.jsonBody = JSON.parse(row.body);
  const expected = projectStructureObservation(row, sample);
  const problem = fixtureObject(expected.body);
  assert.equal(problem.traceId, '$trace');
  assert.deepEqual(problem.errors, { traceId: ['literal'] });
  assert.deepEqual(problem.Unknown, { Path: 'literal', ticks: 9223372036854775807n });
  const absent = structuredClone(row); absent.body = row.body.replace(',"traceId":"request-trace"', '');
  assert.notDeepEqual(projectStructureObservation(absent, sample), expected);
  const invalid = structuredClone(row); invalid.body = row.body.replace('"request-trace"', 'false');
  assert.throws(() => projectStructureObservation(invalid, sample), assert.AssertionError);
  assert.notDeepEqual(projectStructureObservation({ ...row, contentType: 'application/json; charset=utf-16' }, sample), expected);
  const success = { ...row, status: 200 };
  assert.notDeepEqual(projectStructureObservation(success, sample), projectStructureObservation({ ...success, body: row.body.replace('"request-trace"', '"other-business-value"') }, sample));
});
