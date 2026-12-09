import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

const materialsPath = 'tools/release/license-materials';
const sourceMaterialsPath = 'tools/release/source-materials';
const companionPackages = new Map<string, string>([
  ['koffi', '@koromix/koffi-'],
  ['@napi-rs/canvas', '@napi-rs/canvas-'],
]);

interface SourceMaterialPin {
  path: string;
  bytes: number;
  sha256: string;
}

interface SharpReleaseCatalogSlice {
  platforms: Array<{
    component: {
      name: string;
      version: string;
      integrity: string;
    };
  }>;
  recipes: SourceMaterialPin[];
}

interface SharpReleaseNoticeIndex {
  noticePath: string;
  components: Map<string, { version: string; integrity: string }>;
}

async function verifyPinnedFile(root: string, base: string, pin: SourceMaterialPin): Promise<Buffer> {
  const relative = path.posix.join(base, pin.path);
  const content = await readFile(path.join(root, relative));
  if (content.length !== pin.bytes || createHash('sha256').update(content).digest('hex') !== pin.sha256) {
    throw new Error('Dependency license material changed: ' + relative);
  }
  return content;
}

async function loadSharpReleaseNoticeIndex(root: string): Promise<SharpReleaseNoticeIndex | null> {
  let offerRaw: string;
  try {
    offerRaw = await readFile(path.join(root, sourceMaterialsPath, 'source-offer.json'), 'utf8');
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') return null;
    throw error;
  }
  const offer: { sharpRelease?: SourceMaterialPin } = JSON.parse(offerRaw);
  if (!offer.sharpRelease?.path) return null;
  const catalogBytes = await verifyPinnedFile(root, sourceMaterialsPath, offer.sharpRelease);
  const catalog: SharpReleaseCatalogSlice = JSON.parse(catalogBytes.toString('utf8'));
  const noticeRecipe = catalog.recipes.find((recipe) => recipe.path.endsWith('/THIRD-PARTY-NOTICES.md'));
  if (!noticeRecipe) throw new Error('Current Sharp release THIRD-PARTY-NOTICES.md recipe is absent.');
  await verifyPinnedFile(root, sourceMaterialsPath, noticeRecipe);
  const components = new Map<string, { version: string; integrity: string }>();
  for (const platform of catalog.platforms) {
    components.set(platform.component.name, {
      version: platform.component.version,
      integrity: platform.component.integrity,
    });
  }
  return {
    noticePath: path.posix.join(sourceMaterialsPath, noticeRecipe.path),
    components,
  };
}

const spdxTextMatchers = new Map<string, (text: string) => boolean>([
  ['Apache-2.0', (text) => /apache license[\s\S]*?version 2\.0/iu.test(text)],
  ['GPL-3.0-only', (text) => /gnu general public license[\s\S]*?version 3/iu.test(text)],
  ['GPL-3.0-or-later', (text) => /gnu general public license[\s\S]*?version 3/iu.test(text)],
  ['GPL-2.0-only', (text) => /gnu general public license[\s\S]*?version 2/iu.test(text)],
  ['GPL-2.0-or-later', (text) => /gnu general public license[\s\S]*?version 2/iu.test(text)],
  ['MIT', (text) => completeMitText(text) || /permission is hereby granted, free of charge/iu.test(text)],
  ['ISC', (text) => /permission to use, copy, modify, and(?:\/or)? distribute this software/iu.test(text)],
  ['BSD-2-Clause', (text) => /redistribution and use in source and binary forms/iu.test(text)],
  ['BSD-3-Clause', (text) => /redistribution and use in source and binary forms/iu.test(text)],
  ['0BSD', (text) => /permission to use, copy, modify, and\/or distribute/iu.test(text)],
  ['MPL-2.0', (text) => /mozilla public license[\s\S]*?version 2\.0/iu.test(text)],
  ['BlueOak-1.0.0', (text) => /blue oak model license/iu.test(text)],
  ['Zlib', completeZlibText],
]);

const spdxOperators = new Set(['AND', 'OR', 'WITH']);
const spdxIdentifier = /^(?:DocumentRef-[A-Za-z0-9.-]+:)?[A-Za-z0-9][A-Za-z0-9.-]*\+?$/u;

export function isCompoundSpdx(expression: unknown) {
  return typeof expression === 'string' && /[()]|(?:^|\s)(?:AND|OR|WITH)(?:\s|$)/u.test(expression);
}

/**
 * Splits a compound SPDX license expression into top-level AND clauses, where
 * each clause is an array of OR-alternative license identifiers.
 */
export function parseSpdxClauses(expression: string) {
  if (typeof expression !== 'string' || !expression.trim()) return [];
  const tokens = expression.match(/\(|\)|[^\s()]+/gu) ?? [];
  let index = 0;
  function identifier() {
    const token = tokens[index++];
    if (!token || spdxOperators.has(token) || !spdxIdentifier.test(token)) throw new SyntaxError('Expected an SPDX identifier.');
    return token;
  }
  function parseOr(): string[][] {
    let left = parseAnd();
    while (tokens[index] === 'OR') {
      index++;
      const right = parseAnd();
      const combined: Array<string[]> = [];
      for (const l of left) for (const r of right) combined.push([...l, ...r]);
      left = combined;
    }
    return left;
  }
  function parseAnd(): string[][] {
    let left = parsePrimary();
    while (tokens[index] === 'AND') {
      index++;
      left = [...left, ...parsePrimary()];
    }
    return left;
  }
  function parsePrimary(): string[][] {
    if (tokens[index] === '(') {
      index++;
      const inner = parseOr();
      if (tokens[index++] !== ')') throw new SyntaxError('Expected a closing SPDX parenthesis.');
      return inner;
    }
    const id = identifier();
    if (tokens[index] !== 'WITH') return [[id]];
    index++;
    return [[`${id} WITH ${identifier()}`]];
  }
  try {
    const clauses = parseOr();
    return index === tokens.length ? clauses : [];
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return [];
  }
}

const spdxExceptionMatchers = new Map<string, (text: string) => boolean>([
  ['LLVM-exception', (text) => /llvm exceptions to the apache 2\.0 license/iu.test(text)],
  ['Classpath-exception-2.0', (text) => /classpath exception/iu.test(text)],
  ['GCC-exception-3.1', (text) => /gcc runtime library exception/iu.test(text)],
]);

function spdxComponentCovered(spdxId: string, combinedTexts: string[]) {
  const parts = spdxId.split(/\s+WITH\s+/u).map((part) => part.trim());
  const baseId = parts[0];
  const exceptionId = parts[1];
  let baseCovered = false;
  if (baseId === 'LGPL-3.0-or-later' || baseId === 'LGPL-3.0-only' || baseId === 'LGPL-3.0') {
    baseCovered = combinedTexts.some((text) => /gnu lesser general public license[\s\S]*?version 3/iu.test(text))
      && combinedTexts.some((text) => /gnu general public license[\s\S]*?version 3/iu.test(text));
  } else {
    const matcher = spdxTextMatchers.get(baseId);
    baseCovered = matcher ? combinedTexts.some(matcher) : false;
  }
  if (!baseCovered) return false;
  if (!exceptionId) return true;
  const exceptionMatcher = spdxExceptionMatchers.get(exceptionId);
  return exceptionMatcher ? combinedTexts.some(exceptionMatcher) : false;
}

export function completeMitText(text: string) {
  const normalized = text.replace(/\s+/gu, ' ').toLowerCase();
  return normalized.includes('copyright')
    && normalized.includes('permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "software"), to deal in the software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the software, and to permit persons to whom the software is furnished to do so, subject to the following conditions:')
    && normalized.includes('the above copyright notice and this permission notice shall be included in all copies or substantial portions of the software.')
    && normalized.includes('the software is provided "as is", without warranty of any kind, express or implied, including but not limited to the warranties of merchantability, fitness for a particular purpose and noninfringement. in no event shall the authors or copyright holders be liable for any claim, damages or other liability, whether in an action of contract, tort or otherwise, arising from, out of or in connection with the software or the use or other dealings in the software.');
}

export function completeZlibText(text: string) {
  const normalized = text.replace(/\s+/gu, ' ').toLowerCase();
  return normalized.includes('copyright')
    && normalized.includes('the authors be held liable for any damages arising from the use of this software')
    && normalized.includes('permission is granted to anyone to use this software for any purpose')
    && normalized.includes('the origin of this software must not be misrepresented')
    && normalized.includes('altered source versions must be plainly marked')
    && normalized.includes('this notice may not be removed or altered from any source distribution');
}

export interface PackageLicense {
  path: string;
  name: string;
  version: string;
  license: string;
  licenses: string[];
  licenseTexts: string[];
  distribution: { workspace?: string; integrity?: string };
  licenseSources?: Array<
    | { metadata: string; gitHead: string; licenseTexts: string[]; notices: string[] }
    | { package: string; version: string; licenseTexts: string[] }
    | { standardLicense: string; licenseTexts: string[]; notices?: string[] }
  >;
}

export async function resolveDependencyLicenseTexts(
  root: string, packages: PackageLicense[], manifests: ReadonlyMap<string, { optionalDependencies?: Record<string, string> }>,
) {
  const catalog: typeof import('./license-materials/index.json') = JSON.parse(await readFile(path.join(root, materialsPath, 'index.json'), 'utf8'));
  const documents = new Map(catalog.documents.map((document) => [document.path, document] as const));
  const standardLicenses: Record<string, string[]> = catalog.standardLicenses ?? {};
  const verified = new Set<string>();
  let sharpReleaseIndexPromise: Promise<SharpReleaseNoticeIndex | null> | undefined;
  const sharpReleaseIndex = () => (sharpReleaseIndexPromise ??= loadSharpReleaseNoticeIndex(root));
  async function documentPath(filename: string) {
    const document = documents.get(filename);
    if (!document) throw new Error('Unknown dependency license material: ' + filename);
    const relative = path.posix.join(materialsPath, filename);
    if (!verified.has(filename)) {
      const content = await readFile(path.join(root, relative));
      if (content.length !== document.bytes || createHash('sha256').update(content).digest('hex') !== document.sha256) {
        throw new Error('Dependency license material changed: ' + relative);
      }
      verified.add(filename);
    }
    return relative;
  }
  const addUnique = (target: string[], items: readonly string[]) => {
    for (const item of items) if (!target.includes(item)) target.push(item);
  };
  for (const pkg of packages) {
    if (pkg.distribution.workspace) continue;
    for (const source of catalog.packages.filter((entry) => entry.name === pkg.name && entry.version === pkg.version
      && entry.integrity === pkg.distribution.integrity && entry.license === pkg.license)) {
      const metadataPath = await documentPath(source.metadata);
      const metadata = JSON.parse(await readFile(path.join(root, metadataPath), 'utf8'));
      if (metadata.name !== pkg.name || metadata.version !== pkg.version || metadata.license !== pkg.license
        || metadata.dist.integrity !== pkg.distribution.integrity || metadata.gitHead !== source.gitHead) {
        throw new Error('Dependency license source does not match its distribution: ' + pkg.name);
      }
      const licenseTexts = await Promise.all(source.licenseTexts.map(documentPath));
      const notices = await Promise.all((source.notices ?? []).map(documentPath));
      addUnique(pkg.licenses, [...licenseTexts, ...notices]);
      addUnique(pkg.licenseTexts, licenseTexts);
      pkg.licenseSources = [...(pkg.licenseSources ?? []), { metadata: metadataPath, gitHead: source.gitHead, licenseTexts, notices }];
    }
  }
  for (const [ownerName, prefix] of companionPackages) {
    const owner = packages.find((pkg) => pkg.name === ownerName);
    if (!owner || !owner.licenseTexts.length) continue;
    const manifest = manifests.get(owner.path)!;
    for (const pkg of packages) {
      if (!pkg.name.startsWith(prefix) || pkg.version !== owner.version || pkg.license !== owner.license
        || manifest.optionalDependencies?.[pkg.name] !== pkg.version) continue;
      addUnique(pkg.licenseTexts, owner.licenseTexts);
      addUnique(pkg.licenses, owner.licenseTexts);
      pkg.licenseSources = [...(pkg.licenseSources ?? []), { package: owner.path, version: owner.version, licenseTexts: owner.licenseTexts }];
    }
  }
  const unavailable: Array<string> = [];
  for (const pkg of packages) {
    if (pkg.distribution.workspace) continue;
    const license = pkg.license;
    const clauses = parseSpdxClauses(license);
    if (typeof license === 'string' && !clauses.length && !/^SEE LICENSE IN \S.*$/u.test(license)) {
      unavailable.push(pkg.path);
      continue;
    }
    const requiresClauseCheck = spdxTextMatchers.has(license) || isCompoundSpdx(license)
      || /^LGPL-3\.0(?:-(?:only|or-later))?$/u.test(license ?? '');
    if (!requiresClauseCheck) {
      if (!pkg.licenseTexts.length) unavailable.push(pkg.path);
      continue;
    }
    const readTexts = async () => Promise.all(pkg.licenseTexts.map(async (relative) => {
      try { return await readFile(path.join(root, relative), 'utf8'); }
      catch (error) { if ((error as { code: unknown }).code === 'ENOENT') return ''; throw error; }
    }));
    let texts = await readTexts();
    for (const alternatives of clauses) {
      if (alternatives.some((id) => spdxComponentCovered(id, texts))) continue;
      for (const id of alternatives) {
        const baseId = id.split(/\s+WITH\s+/u)[0].trim();
        const standardDocs = standardLicenses[baseId];
        if (!Array.isArray(standardDocs) || !standardDocs.length) continue;
        const resolvedDocs = await Promise.all(standardDocs.map(documentPath));
        const extraNotices: string[] = [];
        if (/^L?GPL-/u.test(baseId) && /^@img\/sharp-(?:libvips-|win32|wasm32)/u.test(pkg.name ?? '')) {
          const sharpIndex = await sharpReleaseIndex();
          const currentComponent = sharpIndex?.components.get(pkg.name);
          if (currentComponent && currentComponent.version === pkg.version) {
            if (pkg.distribution.integrity === currentComponent.integrity) {
              extraNotices.push(sharpIndex!.noticePath);
            }
          } else if (/^@img\/sharp-(?:win32|wasm32)/u.test(pkg.name ?? '') && documents.has('sharp-libvips-THIRD-PARTY-NOTICES.md')) {
            extraNotices.push(await documentPath('sharp-libvips-THIRD-PARTY-NOTICES.md'));
          }
        }
        addUnique(pkg.licenseTexts, resolvedDocs);
        addUnique(pkg.licenses, [...resolvedDocs, ...extraNotices]);
        pkg.licenseSources = [...(pkg.licenseSources ?? []), {
          standardLicense: baseId,
          licenseTexts: resolvedDocs,
          ...(extraNotices.length ? { notices: extraNotices } : {}),
        }];
        texts = await readTexts();
        if (spdxComponentCovered(id, texts)) break;
      }
    }
    const complete = clauses.every((alternatives) => alternatives.some((id) => spdxComponentCovered(id, texts)));
    if (!complete || !pkg.licenseTexts.length) unavailable.push(pkg.path);
  }
  return unavailable;
}
