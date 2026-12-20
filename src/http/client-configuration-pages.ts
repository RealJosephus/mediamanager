import { BinaryResult } from './binary-result.js';
import { BindingError, HttpResult, booleanValue, guidValue, queryValue } from './binding.js';
import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';
import { embyTextResponse } from './client-protocol.js';
import { pluginGuid } from '../plugins/repository.js';
import type { RouteRegistrar } from './route-contracts.js';
import type { PublishedPage } from '../plugins/configuration-pages.js';

export function registerClientConfigurationPages(add: RouteRegistrar, { plugins }: {
  plugins?: { configurationPages(): readonly PublishedPage[]; manifest(id: string): { name: unknown } }
}) {
  const activePages = () => plugins?.configurationPages() ?? [];
  add('GET', '/web/ConfigurationPages', context => {
    let main: boolean | undefined, userMenu: boolean | undefined;
    try {
      main = booleanValue(queryValue(context.query, 'enableInMainMenu'), 'enableInMainMenu');
      if (context.embyClient) userMenu = booleanValue(queryValue(context.query, 'enableInUserMenu'), 'enableInUserMenu');
    } catch (error) {
      if (!(error instanceof BindingError) || !context.embyClient) throw error;
      const value = queryValue(context.query, Object.keys(error.errors)[0]);
      return embyTextResponse(500, `String '${value}' was not recognized as a valid Boolean.`);
    }
    if (context.embyClient) try { guidValue(queryValue(context.query, 'userId'), 'userId'); }
    catch (error) {
      if (!(error instanceof BindingError)) throw error;
      return embyTextResponse(500, 'Unrecognized Guid format.');
    }
    // The Emby compatibility route exposes menu metadata to authenticated
    // readers. Configuration changes are authorized by the plugin's API.
    const name = context.embyClient ? queryValue(context.query, 'name') : undefined;
    return activePages().filter(page => (name ? ordinalIgnoreCaseEquals(page.name, name) : !page.resourceOnly)
      && (main === undefined || page.enableInMainMenu === main)
      && (userMenu === undefined || page.enableInUserMenu === userMenu))
      .map(page => {
        const ownerName = page.displayName?.trim() ? page.displayName : plugins?.manifest(page.owner).name;
        return { Name: page.name, EnableInMainMenu: page.enableInMainMenu, MenuSection: page.menuSection,
          MenuIcon: page.menuIcon, PluginId: pluginGuid(page.owner),
          DisplayName: typeof ownerName === 'string' ? ownerName : page.name,
          ...(context.embyClient && { EnableInUserMenu: page.enableInUserMenu,
            ConfigurationPageType: page.isMainConfigPage ? 'PluginConfiguration' : 'None' }) };
      });
  }, { policy: context => context.embyPath && context.embyClient ? 'Default' : 'RequiresElevation' });
  for (const method of ['GET', 'HEAD']) add(method, '/web/ConfigurationPage', context => {
    const name = queryValue(context.query, 'name');
    const owner = queryValue(context.query, 'pluginId')?.replaceAll('-', '').toLowerCase();
    const page = name == null ? undefined : activePages().find(page => ordinalIgnoreCaseEquals(page.name, name)
      && (owner === undefined || owner === pluginGuid(page.owner).replaceAll('-', '').toLowerCase()));
    return page ? BinaryResult.bytes(Buffer.from(page.content), page.contentType + '; charset=utf-8') : new HttpResult(404);
  }, { public: true });
}
