import { BinaryResult } from './binary-result.js';
import { BindingError, HttpResult, booleanValue, guidValue, queryValue } from './binding.js';
import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';
import { embyTextResponse } from './client-protocol.js';
import { pluginGuid } from '../plugins/repository.js';
import type { RouteRegistrar } from './route-contracts.js';

interface ConfigurationPage {
  owner: string;
  info: {
    Name: string;
    EnableInMainMenu: boolean;
    MenuSection: string | null;
    MenuIcon: string | null;
    DisplayName?: string;
    PluginId: string;
  };
  enableInUserMenu: boolean;
  isMainConfigPage: boolean;
  bytes: Buffer;
  contentType: string;
}
interface PageExtension { method?: unknown; configurationPage?: unknown }

const optionalBoolean = (value: unknown) => value === undefined || typeof value === 'boolean';
const optionalText = (value: unknown) => value == null || typeof value === 'string';

export function registerClientConfigurationPages(add: RouteRegistrar, { plugins }: {
  plugins?: { entries(kind: 'route'): Iterable<unknown>; manifest(id: string): { name: unknown } }
}) {
  const pages = new Map<PageExtension, ConfigurationPage>();
  const activePages = () => {
    const active = new Set(plugins?.entries('route') ?? []);
    return [...pages].filter(([extension]) => active.has(extension)).map(([, page]) => page);
  };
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
    return activePages().filter(page => (main === undefined || page.info.EnableInMainMenu === main)
      && (userMenu === undefined || page.enableInUserMenu === userMenu))
      .map(page => {
        const ownerName = page.info.DisplayName ?? plugins?.manifest(page.owner).name;
        return { ...page.info, DisplayName: typeof ownerName === 'string' ? ownerName : page.info.Name,
          ...(context.embyClient && { EnableInUserMenu: page.enableInUserMenu,
            ConfigurationPageType: page.isMainConfigPage ? 'PluginConfiguration' : 'None' }) };
      });
  }, { policy: context => context.embyPath && context.embyClient ? 'Default' : 'RequiresElevation' });
  for (const method of ['GET', 'HEAD']) add(method, '/web/ConfigurationPage', context => {
    const name = queryValue(context.query, 'name');
    const owner = queryValue(context.query, 'pluginId');
    const page = name == null ? undefined : activePages().find(page => ordinalIgnoreCaseEquals(page.info.Name, name)
      && (owner === undefined || owner.replaceAll('-', '').toLowerCase() === page.info.PluginId.replaceAll('-', '').toLowerCase()));
    return page ? BinaryResult.bytes(page.bytes, page.contentType) : new HttpResult(404);
  }, { public: true });
  return {
    install(extension: PageExtension, owner: string) {
      const page = extension.configurationPage;
      if (page === undefined) return () => {};
      if (extension.method !== 'GET' || !page || typeof page !== 'object' || Array.isArray(page)) {
        throw new TypeError('Invalid or conflicting plugin configuration page.');
      }
      const fields: Readonly<Record<string, unknown>> = Object(page);
      if (typeof fields.name !== 'string' || !fields.name.trim() || typeof fields.content !== 'string'
        || Buffer.byteLength(fields.content) > 32 * 1024 * 1024
        || !optionalBoolean(fields.enableInMainMenu) || !optionalBoolean(fields.enableInUserMenu) || !optionalBoolean(fields.isMainConfigPage)
        || !optionalText(fields.displayName) || !optionalText(fields.menuSection) || !optionalText(fields.menuIcon)
        || fields.contentType !== undefined && (typeof fields.contentType !== 'string'
          || !['text/html', 'application/javascript', 'application/x-javascript', 'text/css'].includes(fields.contentType))
        || [...pages.values()].some(existing => ordinalIgnoreCaseEquals(existing.info.Name, fields.name))) {
        throw new TypeError('Invalid or conflicting plugin configuration page.');
      }
      pages.set(extension, { owner, info: { Name: fields.name, EnableInMainMenu: fields.enableInMainMenu ?? false,
        MenuSection: fields.menuSection ?? null, MenuIcon: fields.menuIcon ?? null,
        DisplayName: fields.displayName?.trim() ? fields.displayName : undefined, PluginId: pluginGuid(owner) },
        enableInUserMenu: fields.enableInUserMenu ?? false,
        isMainConfigPage: fields.isMainConfigPage ?? false,
        bytes: Buffer.from(fields.content), contentType: (fields.contentType ?? 'text/html') + '; charset=utf-8' });
      return () => pages.delete(extension);
    }
  };
}
