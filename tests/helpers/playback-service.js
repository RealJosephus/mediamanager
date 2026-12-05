import { defaultConfiguration } from '../../src/core/configuration-xml.js';
import { PlaybackService } from '../../src/playback/service.js';

export function createTestPlaybackService(dependencies) {
  return new PlaybackService({ getEncodingOptions: () => defaultConfiguration('encoding'), ...dependencies });
}
