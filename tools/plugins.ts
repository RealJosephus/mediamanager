import { readFile } from 'node:fs/promises';
import { pluginActivationPath, pluginGuid } from '../src/plugins/repository.js';

const usage = 'Usage: npm run plugins -- list | show ID | install DIRECTORY | update ID DIRECTORY | configure ID JSON_FILE | enable ID | disable ID | uninstall ID | clear-cache ID | storage | storage-types | storage-status | storage-configure JSON_FILE | storage-bind JSON_FILE';
const argv = process.argv.slice(2);
const [action, id, argument] = argv;
const token = process.env.MEDIAMANAGER_ADMIN_TOKEN, base = process.env.MEDIAMANAGER_URL;
if (!base || !token) throw new Error('MEDIAMANAGER_URL and MEDIAMANAGER_ADMIN_TOKEN are required.');
const noArgActions = new Set(['list', 'storage', 'storage-types', 'storage-status']);
const twoArgActions = new Set(['update', 'configure']);
const idActions = new Set(['show', 'update', 'configure', 'enable', 'disable', 'uninstall', 'clear-cache']);
const knownActions = new Set([...noArgActions, ...twoArgActions, 'show', 'install', 'enable', 'disable', 'uninstall', 'clear-cache', 'storage-configure', 'storage-bind']);
if (!knownActions.has(action)) throw new Error(usage);
const expectedArgs = noArgActions.has(action) ? 1 : twoArgActions.has(action) ? 3 : 2;
if (argv.length !== expectedArgs) throw new Error(usage);
if (!noArgActions.has(action) && !id) throw new Error('A plugin ID, package directory or JSON file is required.');
if (twoArgActions.has(action) && !argument) throw new Error(`Action '${action}' requires both an ID and a path argument.`);
if (idActions.has(action)) {
  if (id === '.' || id === '..' || /[\\/?#\0-\x1f]/u.test(id) || /%2f|%5c/iu.test(id)) {
    throw new Error(`Invalid plugin ID '${id}': must be a single path segment.`);
  }
}
const root = new URL(base);
root.search = root.hash = '';
root.pathname = root.pathname.replace(/\/+$/u, '') + '/';
const encodedToken = encodeURIComponent(token);
async function request(route: string, method = 'GET', body?: unknown) {
  const response = await fetch(new URL(route.slice(1), root), {
    method, headers: { Authorization: 'MediaBrowser Token="' + encodedToken + '"', 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(120000),
  });
  const result = await response.text();
  if (!response.ok) {
    const diagnostic = result.replaceAll(encodedToken, '[redacted]').replaceAll(token!, '[redacted]');
    throw new Error('Management request failed (' + response.status + '): ' + diagnostic);
  }
  return result;
}
const encoded = encodeURIComponent(id ?? '');
let method = 'GET', route, body;
switch (action) {
  case 'list': case 'show': route = '/Plugins'; break;
  case 'install': method = 'POST'; route = '/Plugins/Install'; body = { path: id }; break;
  case 'update': method = 'POST'; route = `/Plugins/${encoded}/Update`; body = { path: argument }; break;
  case 'configure': method = 'POST'; route = `/Plugins/${pluginGuid(id)}/Configuration`; body = JSON.parse(await readFile(argument, 'utf8')); break;
  case 'enable': case 'disable': {
    const guid = pluginGuid(id);
    const installed = JSON.parse(await request('/Plugins')) as { Id: string; Version: string }[];
    const plugin = installed.find(entry => entry.Id === guid);
    if (!plugin?.Version) throw new Error('No installed version for ' + id);
    method = 'POST';
    route = pluginActivationPath(id, plugin.Version, action === 'enable');
    break;
  }
  case 'uninstall': method = 'DELETE'; route = '/Plugins/' + pluginGuid(id); break;
  case 'clear-cache': method = 'DELETE'; route = `/Plugins/${encoded}/Cache`; break;
  case 'storage': route = '/Storage/Configuration'; break;
  case 'storage-types': route = '/Storage/Types'; break;
  case 'storage-status': route = '/Storage/Status'; break;
  case 'storage-configure': method = 'POST'; route = '/Storage/Configuration'; body = JSON.parse(await readFile(id, 'utf8')); break;
  case 'storage-bind': method = 'POST'; route = '/Storage/Bindings'; body = JSON.parse(await readFile(id, 'utf8')); break;
  default: throw new Error(usage);
}
const text = await request(route, method, body);
if (action === 'show') {
  const profiles = JSON.parse(text) as { Id: string }[];
  const guid = pluginGuid(id);
  const profile = profiles.find(entry => entry.Id === guid);
  if (!profile) throw new Error('Plugin not found: ' + id);
  console.log(JSON.stringify(profile, null, 2));
} else if (method === 'GET' && text) {
  try { console.log(JSON.stringify(JSON.parse(text), null, 2)); }
  catch { console.log(text); }
}
