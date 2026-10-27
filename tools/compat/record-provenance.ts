import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { verifyDesignatedJellyfinSourcePackage } from '../validation/designated-jellyfin-source.ts';
import { repositoryRoot, validationOutputRoot } from '../validation/paths.ts';

const reference = await verifyDesignatedJellyfinSourcePackage();
const originals = new Map(reference.manifest.files.map(file => [file.path, file.sha256]));
const mappings: [string, string][] = [
  ['src/media-execution/stereo-mix.ts','MediaBrowser.Controller/MediaEncoding/DownMixAlgorithmsHelper.cs'],
  ['src/core/authorization.ts','Jellyfin.Server.Implementations/Security/AuthorizationContext.cs'],
  ['src/core/password.ts','MediaBrowser.Model/Cryptography/PasswordHash.cs'],
  ['src/core/password.ts','Emby.Server.Implementations/Cryptography/CryptographyProvider.cs'],
  ['src/core/password.ts','Jellyfin.Server.Implementations/Users/DefaultAuthenticationProvider.cs'],
  ['src/core/identity.ts','MediaBrowser.Common/Extensions/BaseExtensions.cs'],
  ['src/core/identity.ts','Emby.Server.Implementations/Library/LibraryManager.cs'],
  ['src/core/i18n.ts','Emby.Server.Implementations/Localization/LocalizationManager.cs'],
  ['src/core/i18n.ts','MediaBrowser.Controller/Entities/BaseItem.cs'],
  ['src/core/i18n.ts','Jellyfin.Server/Startup.cs'],
  ['src/core/localization-data.ts','Emby.Server.Implementations/Localization/LocalizationManager.cs'],
  ['src/core/localization-data.ts','Jellyfin.Api/Controllers/LocalizationController.cs'],
  ['src/core/json.ts','src/Jellyfin.Extensions/Json/JsonDefaults.cs'],
  ['src/http/application.ts','Jellyfin.Api/Controllers/SystemController.cs'],
  ['src/http/application.ts','Jellyfin.Api/Controllers/LocalizationController.cs'],
];
mappings.push(['src/core/resources/en-US.json','Emby.Server.Implementations/Localization/Core/en-US.json']);
for (const file of ['countries.json','iso6392.txt']) mappings.push([`src/core/resources/${file}`,`Emby.Server.Implementations/Localization/${file}`]);
for (const file of (await readdir(path.join(repositoryRoot, 'src/core/resources/ratings'))).sort()) {
  mappings.push([`src/core/resources/ratings/${file}`, `Emby.Server.Implementations/Localization/Ratings/${file}`]);
}
const sources = [];
for (const [implementation, source] of mappings) {
  const sourceSha256 = originals.get(source);
  if (!sourceSha256) throw new Error('Missing designated source: ' + source);
  const bytes = await readFile(path.join(repositoryRoot, implementation));
  sources.push({ implementation, source, sourceSha256, implementationSha256: createHash('sha256').update(bytes).digest('hex'),
    license: 'GPL v2 (reference source)' });
}
const output = validationOutputRoot();
await mkdir(output, { recursive: true });
await writeFile(path.join(output, 'core-provenance.json'), JSON.stringify({ recordedAt: new Date().toISOString(),
  baseline: reference.package.head, patchedGitTree: reference.package.patchedGitTree, sourcePackageSha256: reference.packageSha256, sources
}, null, 2) + '\n');
console.log(JSON.stringify({ sourceMappings: sources.length }));
