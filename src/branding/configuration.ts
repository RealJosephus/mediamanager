import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { parseConfigurationXml } from '../core/configuration-xml.js';
import { escapeXml } from '../core/xml.js';
import { failureProperty } from '../core/operation-failure.js';

export interface BrandingDisplayOptions {
  LoginDisclaimer: string | null;
  CustomCss: string | null;
  SplashscreenEnabled: boolean;
}
export interface BrandingOptions extends BrandingDisplayOptions { SplashscreenLocation: string | null }
const nullableString = (value: unknown) => value === null || typeof value === 'string';

export const defaultBrandingOptions = (): BrandingOptions => ({ LoginDisclaimer: null, CustomCss: null, SplashscreenEnabled: false, SplashscreenLocation: null });
export function isBrandingDisplayOptions(options: Record<string, unknown>): options is Record<string, unknown> & BrandingDisplayOptions {
  return nullableString(options.LoginDisclaimer) && nullableString(options.CustomCss) && typeof options.SplashscreenEnabled === 'boolean';
}
function isBrandingOptions(options: Record<string, unknown>): options is Record<string, unknown> & BrandingOptions {
  return isBrandingDisplayOptions(options) && nullableString(options.SplashscreenLocation);
}
export function readBrandingOptions(bytes: ArrayLike<number>): BrandingOptions | null {
  const options = parseConfigurationXml(bytes, 'branding');
  if (options !== null && !isBrandingOptions(options)) throw new TypeError('Expected native branding options.');
  return options;
}

const allowedBrandingFields = new Set(['LoginDisclaimer', 'CustomCss', 'SplashscreenEnabled', 'SplashscreenLocation']);
function writeBrandingOptions(options: Partial<BrandingOptions>) {
  return Buffer.from('<?xml version="1.0" encoding="utf-8"?>\n<BrandingOptions xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">'
    + Object.entries(options).filter(([name, value]) => allowedBrandingFields.has(name) && value != null)
      .map(([name, value]) => `<${name}>${escapeXml(String(value))}</${name}>`).join('') + '</BrandingOptions>\n');
}

const unsafeConfigurationPath = () => Object.assign(
  new Error('Branding configuration traverses a link or junction.'),
  { code: 'unsafe-configuration-path', status: 409 }
);
const samePhysicalPath = (left: string, right: string) => {
  const relative = path.relative(path.toNamespacedPath(left), path.toNamespacedPath(right));
  return relative === '';
};
function missingPath(error: unknown) {
  const code = failureProperty(error, 'code');
  return code === 'ENOENT' || code === 'ENOTDIR';
}
async function physicalPath(filename: string) {
  const target = path.resolve(filename);
  const directory = path.dirname(target);
  const parent = path.dirname(directory);
  // Reject dangling or live symlinks/junctions at the configuration directory or leaf file.
  for (const candidate of [directory, target]) {
    try {
      if ((await fs.lstat(candidate)).isSymbolicLink()) throw unsafeConfigurationPath();
    } catch (error) {
      if (!missingPath(error)) throw error;
    }
  }
  // Allow an OS-level symlinked ancestor above the configured root (such as /var -> /private/var),
  // while rejecting any link or junction inside or at the configuration directory itself.
  let existingParent = parent;
  const missingTail = [];
  while (true) {
    try {
      const realExisting = await fs.realpath(existingParent);
      const expectedDirectory = path.join(realExisting, ...missingTail, path.basename(directory));
      try {
        const actualDirectory = await fs.realpath(directory);
        if (!samePhysicalPath(expectedDirectory, actualDirectory)) throw unsafeConfigurationPath();
      } catch (error) {
        if (failureProperty(error, 'code') !== 'ENOENT') throw error;
      }
      try {
        const actualTarget = await fs.realpath(target);
        if (!samePhysicalPath(path.join(expectedDirectory, path.basename(target)), actualTarget)) throw unsafeConfigurationPath();
      } catch (error) {
        if (failureProperty(error, 'code') !== 'ENOENT') throw error;
      }
      return;
    } catch (error) {
      if (!missingPath(error)) throw error;
      try {
        if ((await fs.lstat(existingParent)).isSymbolicLink()) throw unsafeConfigurationPath();
      } catch (linkError) {
        if (!missingPath(linkError)) throw linkError;
      }
      const next = path.dirname(existingParent);
      if (next === existingParent) throw error;
      missingTail.unshift(path.basename(existingParent));
      existingParent = next;
    }
  }
}

interface BrandingConfigurationStoreOptions {
  configurationDirectoryPath?: string | null;
  onError?(error: unknown): unknown;
}
type BrandingUpdates = Record<'updating' | 'updated', [options: Partial<BrandingOptions> | null]>;

export class BrandingConfigurationStore extends EventEmitter<BrandingUpdates> {
  #closed = false;
  #tail = Promise.resolve();
  filename: string | null | undefined;
  options: BrandingOptions | null;
  onError: (error: unknown) => unknown;

  constructor({ configurationDirectoryPath, onError = () => {} }: BrandingConfigurationStoreOptions = {}) {
    super();
    if (configurationDirectoryPath != null && !path.isAbsolute(configurationDirectoryPath)) throw new TypeError('Branding configuration requires an absolute native configuration directory.');
    this.filename = configurationDirectoryPath && path.join(configurationDirectoryPath, 'branding.xml');
    this.options = defaultBrandingOptions(); this.onError = onError;
  }
  async initialize() {
    if (!this.filename) return;
    await physicalPath(this.filename);
    let bytes;
    try {
      if (!(await fs.stat(this.filename)).isFile()) return;
      bytes = await fs.readFile(this.filename);
    }
    catch (error) { if (failureProperty(error, 'code') === 'ENOENT') return; throw error; }
    try { this.options = readBrandingOptions(bytes); }
    catch (error) { this.onError(error); }
  }
  #applyChanges(changes: Partial<BrandingOptions>) {
    if (this.options === null) throw new TypeError('Cannot convert undefined or null to object');
    return Object.assign(this.options, changes);
  }
  save(changes: Partial<BrandingOptions>, { publishAsset, check }: { publishAsset?: () => unknown; check?: () => unknown } = {}) {
    if (this.#closed) return Promise.reject(Object.assign(new Error('Branding configuration is closing.'), { status: 503 }));
    const operation = this.#tail.then(async () => {
      if (check) await check();
      if (publishAsset) {
        if (!this.filename) throw Object.assign(new Error('Native configuration storage is unavailable.'), { status: 501 });
        const options = { ...this.options, ...changes };
        await physicalPath(this.filename);
        const previous = await fs.stat(this.filename).catch((error: unknown) => { if (failureProperty(error, 'code') !== 'ENOENT') throw error; });
        if (previous && (!previous.isFile() || (previous.mode & 0o222) === 0)) {
          throw Object.assign(new Error('Branding configuration is not writable.'), { code: 'EACCES' });
        }
        await fs.mkdir(path.dirname(this.filename), { recursive: true });
        const staged = `${this.filename}.${randomUUID()}.tmp`;
        try {
          await fs.writeFile(staged, writeBrandingOptions(options), { flag: 'wx', mode: previous?.mode });
          await publishAsset();
          this.emit('updating', structuredClone(options));
          await physicalPath(this.filename);
          await fs.rename(staged, this.filename);
          this.emit('updated', structuredClone(this.#applyChanges(changes)));
        } finally { await fs.unlink(staged).catch(() => {}); }
        return;
      }
      if (this.options === null) throw new TypeError('Cannot convert undefined or null to object');
      if (!this.filename) throw Object.assign(new Error('Native configuration storage is unavailable.'), { status: 501 });
      await physicalPath(this.filename);
      const next = this.#applyChanges(changes);
      this.emit('updating', structuredClone(next));
      const previous = await fs.stat(this.filename).catch((error: unknown) => { if (failureProperty(error, 'code') !== 'ENOENT') throw error; });
      if (previous && (!previous.isFile() || (previous.mode & 0o222) === 0)) {
        throw Object.assign(new Error('Branding configuration is not writable.'), { code: 'EACCES' });
      }
      await fs.mkdir(path.dirname(this.filename), { recursive: true });
      await physicalPath(this.filename);
      const bytes = writeBrandingOptions(next);
      const staged = `${this.filename}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(staged, bytes, { flag: 'wx', mode: previous?.mode, flush: true });
        await physicalPath(this.filename);
        await fs.rename(staged, this.filename);
        this.emit('updated', structuredClone(this.options));
      } finally { await fs.unlink(staged).catch(() => {}); }
    });
    this.#tail = operation.catch(() => {});
    return operation;
  }
  close() { this.#closed = true; return this.#tail; }
}
