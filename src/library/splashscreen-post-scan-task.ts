import type { SplashscreenImageType } from './splashscreen-image-query.js';
import type { FolderWork } from './postgres-folder-contracts.js';
import type { MetadataLogger } from '../metadata/contracts.js';

type SplashscreenTaskOptions = {
  library: { getSplashscreenImagePaths(type: SplashscreenImageType): FolderWork<readonly string[]> };
  imageGenerator: { createSplashscreen(posters: readonly string[], backdrops: readonly string[]): FolderWork<unknown> };
  logger?: Partial<MetadataLogger> & { debug?(message: string): unknown };
};

export class SplashscreenPostScanTask {
  declare readonly library: SplashscreenTaskOptions['library'];
  declare readonly imageGenerator: SplashscreenTaskOptions['imageGenerator'];
  declare readonly logger: NonNullable<SplashscreenTaskOptions['logger']>;
  declare readonly name: 'Splashscreen';

  constructor({ library, imageGenerator, logger = {} }: SplashscreenTaskOptions) {
    if (typeof library?.getSplashscreenImagePaths !== 'function' || typeof imageGenerator?.createSplashscreen !== 'function') {
      throw new TypeError('Splashscreen maintenance requires repository image selection and static image generation.');
    }
    Object.assign(this, { library, imageGenerator, logger, name: 'Splashscreen' });
  }

  // Native maintenance does not observe its cancellation token or report progress.
  async run() {
    const posters = await this.library.getSplashscreenImagePaths('Primary');
    let backdrops = await this.library.getSplashscreenImagePaths('Thumb');
    if (!backdrops.length) {
      this.logger.debug?.('No thumb images found. Using backdrops to generate splashscreen');
      backdrops = await this.library.getSplashscreenImagePaths('Backdrop');
    }
    await this.imageGenerator.createSplashscreen(posters, backdrops);
  }
}
