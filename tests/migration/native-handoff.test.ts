import test from 'node:test';
import { postgresTestConnectionString } from '../database/postgres-fixture.ts';
import { nativeHandoff } from './native-handoff.ts';

export const requiredValidationServices = ['postgres'];
const enabled = process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE && process.env.MEDIAMANAGER_JELLYFIN_DLL &&
  process.env.MEDIAMANAGER_DOTNET && postgresTestConnectionString;

test('native Jellyfin edits the one artwork volume, resumes after a PostgreSQL handoff and returns its latest changes', {
  skip: !enabled, timeout: 300000,
}, async t => nativeHandoff(t));
