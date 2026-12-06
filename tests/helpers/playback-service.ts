import type { TestDoubleInput } from './test-double.ts';
import { defaultConfiguration } from '../../src/core/configuration-xml.js';
import { PlaybackService } from '../../src/playback/service.js';

type Dependencies = ConstructorParameters<typeof PlaybackService>[0];

type PlaybackFixture = Omit<Dependencies, 'getEncodingOptions'> & Partial<Pick<Dependencies, 'getEncodingOptions'>>;

export function createTestPlaybackService(dependencies: TestDoubleInput<PlaybackFixture> = {}): PlaybackService {
  return new PlaybackService({ getEncodingOptions: () => defaultConfiguration('encoding'), ...dependencies as PlaybackFixture });
}
