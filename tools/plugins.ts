import { readFile } from 'node:fs/promises';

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
const encoded = encodeURIComponent(id ?? '');
let method = 'GET', route, body;
switch (action) {
  case 'list': route = '/Plugins'; break;
  case 'show': route = `/Plugins/${encoded}`; break;
  case 'install': method = 'POST'; route = '/Plugins/Install'; body = { path: id }; break;
  case 'update': method = 'POST'; route = `/Plugins/${encoded}/Update`; body = { path: argument }; break;
  case 'configure': method = 'POST'; route = `/Plugins/${encoded}/Configuration`; body = JSON.parse(await readFile(argument, 'utf8')); break;
  case 'enable': case 'disable': method = 'POST'; route = `/Plugins/${encoded}/Enabled`; body = { enabled: action === 'enable' }; break;
  case 'uninstall': method = 'DELETE'; route = `/Plugins/${encoded}`; break;
  case 'clear-cache': method = 'DELETE'; route = `/Plugins/${encoded}/Cache`; break;
  case 'storage': route = '/Storage/Configuration'; break;
  case 'storage-types': route = '/Storage/Types'; break;
  case 'storage-status': route = '/Storage/Status'; break;
  case 'storage-configure': method = 'POST'; route = '/Storage/Configuration'; body = JSON.parse(await readFile(id, 'utf8')); break;
  case 'storage-bind': method = 'POST'; route = '/Storage/Bindings'; body = JSON.parse(await readFile(id, 'utf8')); break;
}
const url = new URL(base);
url.pathname = url.pathname.replace(/\/+$/u, '') + route;
url.search = '';
url.hash = '';
if (action === 'list') url.searchParams.set('includeUninstalled', 'true');
const encodedToken = encodeURIComponent(token);
const response = await fetch(url, { method, headers: { Authorization: `MediaBrowser Token="${encodedToken}"`, 'Content-Type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(120000) });
const text = await response.text();
if (!response.ok) {
  const diagnostic = text.replaceAll(encodedToken, '[redacted]').replaceAll(token, '[redacted]');
  throw new Error(`Management request failed (${response.status}): ${diagnostic}`);
}
if (text) {
  try { console.log(JSON.stringify(JSON.parse(text), null, 2)); }
  catch { console.log(text); }
}
