import { StorageError } from './errors.js';

// Paths are already decoded at the caller boundary. Percent sequences are literal names.
export function normalizePath(value: unknown): string {
  if (typeof value !== 'string' || !value.startsWith('/') || /[\\\0]/u.test(value)) {
    throw new StorageError('invalid-path', 'A storage path must be absolute and use forward slashes.');
  }
  const parts = value.split('/').filter(Boolean);
  if (parts.some((part) => part === '.' || part === '..')) {
    throw new StorageError('invalid-path', 'Relative path segments are not allowed.');
  }
  return `/${parts.join('/')}`;
}

export function validateName(name: unknown): string {
  if (typeof name !== 'string' || !name || name === '.' || name === '..' || /[/\\\0]/u.test(name)) {
    throw new StorageError('invalid-path', 'A storage name must be one nonempty path segment.');
  }
  return name;
}

export function isWithin(path: string, root: string): boolean {
  return path === root || (root === '/' ? path.startsWith('/') : path.startsWith(`${root}/`));
}

export function joinPath(root: string, relative: string): string {
  return normalizePath(`${root}/${relative}`);
}

export function parentPath(path: unknown): string {
  const normalized = normalizePath(path);
  return normalized.slice(0, normalized.lastIndexOf('/')) || '/';
}

export function baseName(path: unknown): string {
  const normalized = normalizePath(path);
  return normalized.slice(normalized.lastIndexOf('/') + 1);
}
