import { copyFile, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import type { LiveTvListingsProvider } from '../../src/plugins/listings-provider-types.js';
import type { LiveTvTunerProvider } from '../../src/plugins/tuner-provider-types.js';

type TunerDefinition = { type: string; name?: string; isSupported?: boolean };
type SourceDefinition = TunerDefinition & { name: string };
type Operations = {
  tuner: {
    validate: NonNullable<LiveTvTunerProvider['validate']>;
    channels: LiveTvTunerProvider['getChannels'];
    discover: LiveTvTunerProvider['discoverDevices'];
    stream: LiveTvTunerProvider['getChannelStream'];
    sources: LiveTvTunerProvider['getChannelStreamMediaSources'];
  };
  listings: {
    validate: LiveTvListingsProvider['validate'];
    channels: LiveTvListingsProvider['getChannels'];
    lineups: LiveTvListingsProvider['getLineups'];
    programs: LiveTvListingsProvider['getPrograms'];
  };
};
type Call<Method> = Method extends (...args: infer Args) => infer Result ? { args: Args; result: Result } : never;
export interface LiveTvFixtureContext<Tuner extends TunerDefinition = SourceDefinition> {
  options: {
    tuners: readonly Tuner[];
    listings: readonly SourceDefinition[];
    invoke<Kind extends keyof Operations, Name extends keyof Operations[Kind]>(
      kind: Kind, name: Name, definition: Tuner | SourceDefinition | null, args: Call<Operations[Kind][Name]>['args']
    ): Call<Operations[Kind][Name]>['result'];
  };
  register(kind: 'tuner', provider: LiveTvTunerProvider): unknown;
  register(kind: 'listings', provider: LiveTvListingsProvider): unknown;
}
export type TunerFixtureContext = LiveTvFixtureContext<TunerDefinition>;

/** Installable third-party packages expose a JavaScript entry, including when authored in TypeScript. */
export async function buildLiveTvFixturePackage(source: URL, root: string): Promise<string> {
  const directory = await mkdtemp(path.join(root, 'provider-package-'));
  const entry = await readFile(new URL('index.mts', source), 'utf8');
  await copyFile(new URL('package.json', source), path.join(directory, 'package.json'));
  await writeFile(path.join(directory, 'index.js'), stripTypeScriptTypes(entry), { flag: 'wx' });
  return directory;
}
