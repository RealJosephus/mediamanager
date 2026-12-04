import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { parseConfigurationXml } from '../core/configuration-xml.js';
import { escapeXml } from '../core/xml.js';

export const defaultBrandingOptions = () => ({ LoginDisclaimer: null, CustomCss: null, SplashscreenEnabled: false, SplashscreenLocation: null });
export function readBrandingOptions(bytes) {
  return parseConfigurationXml(bytes, 'branding');
}

const allowedBrandingFields = new Set(['LoginDisclaimer', 'CustomCss', 'SplashscreenEnabled', 'SplashscreenLocation']);
function writeBrandingOptions(options) {
  return Buffer.from('<?xml version="1.0" encoding="utf-8"?>\n<BrandingOptions xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">'
    + Object.entries(options).filter(([name, value]) => allowedBrandingFields.has(name) && value != null)
      .map(([name, value]) => `<${name}>${escapeXml(String(value))}</${name}>`).join('') + '</BrandingOptions>\n');
}

const unsafeConfigurationPath = () => Object.assign(
  new Error('Branding configuration traverses a link or junction.'),
  { code: 'unsafe-configuration-path', status: 409 }
);
const samePhysicalPath = (left, right) => {
  const relative = path.relative(path.toNamespacedPath(left), path.toNamespacedPath(right));
  return relative === '';
};
async function physicalPath(filename) {
  const target = path.resolve(filename);
  const directory = path.dirname(target);
  const parent = path.dirname(directory);
  // Reject dangling or live symlinks/junctions at the configuration directory or leaf file.
  for (const candidate of [directory, target]) {
    try {
      if ((await fs.lstat(candidate)).isSymbolicLink()) throw unsafeConfigurationPath();
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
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
        if (error.code !== 'ENOENT') throw error;
      }
      try {
        const actualTarget = await fs.realpath(target);
        if (!samePhysicalPath(path.join(expectedDirectory, path.basename(target)), actualTarget)) throw unsafeConfigurationPath();
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      return;
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
      try {
        if ((await fs.lstat(existingParent)).isSymbolicLink()) throw unsafeConfigurationPath();
      } catch (linkError) {
        if (!['ENOENT', 'ENOTDIR'].includes(linkError.code)) throw linkError;
      }
      const next = path.dirname(existingParent);
      if (next === existingParent) throw error;
      missingTail.unshift(path.basename(existingParent));
      existingParent = next;
    }
  }
}

export class BrandingConfigurationStore extends EventEmitter {
  #closed = false;
  #tail = Promise.resolve();
  constructor({ configurationDirectoryPath, onError = () => {} } = {}) {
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
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    try { this.options = readBrandingOptions(bytes); }
    catch (error) { this.onError(error); }
  }
  save(changes, { publishAsset } = {}) {
    if (this.#closed) return Promise.reject(Object.assign(new Error('Branding configuration is closing.'), { status: 503 }));
    const operation = this.#tail.then(async () => {
      if (publishAsset) {
        if (!this.filename) throw Object.assign(new Error('Native configuration storage is unavailable.'), { status: 501 });
        const options = { ...this.options, ...changes };
        await physicalPath(this.filename);
        const previous = await fs.stat(this.filename).catch(error => { if (error.code !== 'ENOENT') throw error; });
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
          Object.assign(this.options, changes);
          this.emit('updated', structuredClone(this.options));
        } finally { await fs.unlink(staged).catch(() => {}); }
        return;
      }
      Object.assign(this.options, changes);
      this.emit('updating', structuredClone(this.options));
      if (!this.filename) throw Object.assign(new Error('Native configuration storage is unavailable.'), { status: 501 });
      await physicalPath(this.filename);
      await fs.mkdir(path.dirname(this.filename), { recursive: true });
      await physicalPath(this.filename);
      const bytes = writeBrandingOptions(this.options);
      await fs.writeFile(this.filename, bytes);
      this.emit('updated', structuredClone(this.options));
    });
    this.#tail = operation.catch(() => {});
    return operation;
  }
  close() { this.#closed = true; return this.#tail; }
}
