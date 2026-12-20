import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';
import type { PluginConfigurationPage } from './plugin-context.js';

const optionalBoolean = (value: unknown) => value === undefined || typeof value === 'boolean';
const optionalText = (value: unknown) => value == null || typeof value === 'string';
const contentTypes = new Set(['text/html', 'application/javascript', 'application/x-javascript', 'text/css']);

export interface PublishedPage extends PluginConfigurationPage {
  readonly owner: string;
  readonly contentType: NonNullable<PluginConfigurationPage['contentType']>;
}

// Reserve names during activation, but publish only after the owner commits.
// Both standalone pages and older route-attached pages share this namespace.
export class PluginPageRegistry {
  #pages = new Map<PublishedPage, () => boolean>();

  register(owner: string, input: unknown, admitted: () => boolean) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new TypeError('Invalid or conflicting plugin configuration page.');
    }
    const fields: Readonly<Record<string, unknown>> = Object(input);
    const { name, content, contentType = 'text/html', displayName, menuIcon, menuSection,
      enableInMainMenu, enableInUserMenu, isMainConfigPage, resourceOnly } = fields;
    if (typeof name !== 'string' || !name.trim() || typeof content !== 'string'
      || Buffer.byteLength(content) > 32 * 1024 * 1024
      || !optionalBoolean(enableInMainMenu) || !optionalBoolean(enableInUserMenu) || !optionalBoolean(isMainConfigPage)
      || !optionalBoolean(resourceOnly) || (resourceOnly && (enableInMainMenu || enableInUserMenu || isMainConfigPage))
      || !optionalText(displayName) || !optionalText(menuSection) || !optionalText(menuIcon)
      || typeof contentType !== 'string' || !contentTypes.has(contentType)
      || [...this.#pages.keys()].some(existing => ordinalIgnoreCaseEquals(existing.name, name))) {
      throw new TypeError('Invalid or conflicting plugin configuration page.');
    }
    const page: PublishedPage = Object.freeze({ owner, name, content,
      contentType: contentType as PublishedPage['contentType'], displayName: displayName ?? null,
      menuIcon: menuIcon ?? null, menuSection: menuSection ?? null,
      enableInMainMenu: enableInMainMenu ?? false, enableInUserMenu: enableInUserMenu ?? false,
      isMainConfigPage: isMainConfigPage ?? false, resourceOnly: resourceOnly ?? false });
    this.#pages.set(page, admitted);
    return () => { this.#pages.delete(page); };
  }

  published() {
    return [...this.#pages].filter(([, admitted]) => admitted()).map(([page]) => page);
  }
}
