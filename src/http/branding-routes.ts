import { BindingError, noContent } from './binding.js';
import { configurationCheck, configurationSnapshot } from './configuration-revision.js';
import { bindJsonModel, type JsonModelRule, type JsonModelSchema } from './json-model-binding.js';
import { bindSplashscreenOptions } from './image-routes.js';
import { BinaryResult } from './binary-result.js';
import type { BrandingService } from '../branding/service.js';
import { isBrandingDisplayOptions } from '../branding/configuration.js';
import type { RouteRegistrar } from './route-contracts.js';

const string = { type: 'string', clrType: 'System.String', nullable: true } satisfies JsonModelRule;
const schema = { definitions: { BrandingOptionsDto: {
  defaults: { LoginDisclaimer: null, CustomCss: null, SplashscreenEnabled: false },
  fields: { LoginDisclaimer: string, CustomCss: string, SplashscreenEnabled: { type: 'boolean', clrType: 'System.Boolean' } }
} } } satisfies JsonModelSchema;
function bindOptions(body: unknown, source?: string | null) {
  if (body == null) throw new BindingError('', 'A non-empty request body is required.');
  const options = bindJsonModel(body, { schema, root: { type: 'object', reference: 'BrandingOptionsDto', clrType: 'MediaBrowser.Model.Branding.BrandingOptionsDto' }, source });
  if (options == null || !isBrandingDisplayOptions(options)) throw new TypeError('Expected bound branding options.');
  return options;
}
export function registerBrandingRoutes(add: RouteRegistrar,
  { branding }: { branding?: Pick<BrandingService, 'getOptions' | 'revision' | 'splashscreen' | 'updateOptions' | 'upload' | 'deleteSplashscreen'> }) {
  if (!branding) return;
  for (const method of ['GET', 'HEAD']) {
    add(method, '/Branding/Configuration', () => branding.getOptions(), { public: true });
    add(method, ['/Branding/Css', '/Branding/Css.css'], () => {
      const bytes = Buffer.from(branding.getOptions().CustomCss ?? '');
      return BinaryResult.bytes(bytes, 'text/css; charset=utf-8', { knownLength: bytes.length === 0 });
    }, { public: true });
    add(method, '/Branding/Splashscreen', context => branding.splashscreen(bindSplashscreenOptions(context), context), { public: true });
    add(method, '/System/Configuration/Branding', async context => {
      if (context.embyClient || !(context.auth.IsAdministrator || context.auth.IsApiKey)) return branding.getOptions({ includeLocation: true });
      const state = await branding.revision();
      return configurationSnapshot(context, 'branding', state.options, state);
    }, { corsExposeHeaders: ['ETag'] });
  }
  add('POST', '/System/Configuration/Branding', async context => {
    await branding.updateOptions(context.body, configurationCheck(context.request, 'branding', current => current));
    return noContent();
  }, { policy: ['Default', 'RequiresElevation'], body: true, bindBody: bindOptions, bodyParameter: 'configuration', bodyType: 'MediaBrowser.Model.Branding.BrandingOptionsDto' });
  add('POST', '/Branding/Splashscreen', context =>
    branding.upload(context.request, configurationCheck(context.request, 'branding', current => current)), { policy: 'RequiresElevation' });
  add('DELETE', '/Branding/Splashscreen', context =>
    branding.deleteSplashscreen(configurationCheck(context.request, 'branding', current => current)), { policy: 'RequiresElevation' });
}
