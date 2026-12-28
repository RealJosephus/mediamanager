import test from 'node:test';
import assert from 'node:assert/strict';
import { gnomeProxySettings, macProxySettings, systemProxyEnvironment, windowsProxySettings } from '../../src/network/system-proxy.js';
import { gnomeProxyProperties, macProxyProperties } from '../../src/network/desktop-proxy.js';
import { initialOutboundSettings, outboundSelector } from '../../src/network/outbound-settings.js';

test('Windows uses the signed-in user’s separate protocol gateways and desktop exclusion masks', async () => {
  const desktop = windowsProxySettings('http=proxy.example:8118;https=secure.example:3128;socks=socks.example:8080',
    '<local>;*.corp.test;10.*;lab-*-media*.test:8443;192.168.10.0/24');
  const env = await systemProxyEnvironment({ NO_PROXY: 'public.example' }, async () => desktop);
  const route = outboundSelector(initialOutboundSettings(), env);
  for (const host of ['nas', '10.5.0.4', 'video.corp.test', 'public.example', 'lab-eu-media123.test', '192.168.10.2']) {
    assert.equal(route('https:', host, 8443), undefined, host);
  }
  assert.equal(route('http:', 'public.test', 8000)?.origin, 'http://proxy.example:8118');
  // An unqualified name always matches <local>, independent of any port mask.
  assert.equal(route('https:', 'lab-eu-media123', 443), undefined);
  assert.equal(route('https:', 'lab-eu-media123.test', 443)?.origin, 'http://secure.example:3128');
  assert.equal(route('https:', 'lab-eu-media123.test.other', 8443)?.origin, 'http://secure.example:3128');
  assert.equal(route('https:', '2001:db8::1', 443)?.origin, 'http://secure.example:3128');
  const shared = windowsProxySettings('proxy.example:3128', '');
  assert.equal(shared.https, shared.http);
  const onlyHttp = await systemProxyEnvironment({}, async () => windowsProxySettings('http=example.org:8080', ''));
  assert.equal(outboundSelector(initialOutboundSettings(), onlyHttp)('https:', 'other.example', 443), undefined);
});

test('macOS and GNOME snapshots retain addresses and bypass patterns without fetching autoconfiguration scripts', async () => {
  const properties = {
    HTTPEnable: 1, HTTPPort: 8811, HTTPProxy: '::1',
    ExceptionsList: ['*.internal.example', '192.168.0.0/16'], ExcludeSimpleHostnames: 1,
    HTTPSEnable: 0, HTTPSProxy: 'old.proxy', ProxyAutoConfigURLString: 'https://other.example/proxy.pac',
  };
  const mac = macProxySettings(properties);
  assert.deepEqual(mac, { http: 'http://[::1]:8811', https: undefined, bypass: ['*.internal.example', '192.168.0.0/16', '<local>'] });
  assert.deepEqual(macProxySettings(properties), mac);
  assert.deepEqual(macProxySettings({ ...properties, HTTPEnable: 0, HTTPSEnable: 1, HTTPSPort: 9000 }),
    { ...mac, http: undefined, https: 'http://old.proxy:9000' });
  const gnome = gnomeProxySettings({
    mode: 'manual', 'ignore-hosts': ['localhost', '127.0.0.0/8', '::1'],
    'http.host': 'proxy.local', 'http.port': 3210, 'use-same-proxy': true,
  });
  assert.deepEqual(gnome, { http: 'http://proxy.local:3210', https: 'http://proxy.local:3210',
    bypass: ['localhost', '127.0.0.0/8', '::1'] });
  assert.equal(gnomeProxySettings({ mode: 'auto', 'http.host': 'inactive.test' }), undefined);
  const explicit = { https_proxy: 'https://gateway', NO_PROXY: 'corp.test' };
  assert.equal(await systemProxyEnvironment(explicit, async () => assert.fail('Unexpected discovery')), explicit);
  const disabled = { HTTP_PROXY: '' };
  assert.equal(await systemProxyEnvironment(disabled, async () => assert.fail('Unexpected discovery')), disabled);
});

test('system routing honors protocol overrides and the all-protocol fallback without discovering the desktop', async () => {
  const env = await systemProxyEnvironment({ ALL_PROXY: 'https://all.example', no_proxy: '.home.test' },
    async () => assert.fail('Unexpected discovery'));
  const route = outboundSelector(initialOutboundSettings(), { ...env, http_proxy: 'http://clear.example' });
  assert.equal(route('http:', 'public.example', 80)?.origin, 'http://clear.example');
  assert.equal(route('https:', 'public.example', 443)?.origin, 'https://all.example');
  assert.equal(route('https:', 'box.home.test', 443), undefined);
  const unsupported = outboundSelector(initialOutboundSettings(), { all_proxy: 'file:///local' });
  assert.throws(() => unsupported('http:', 'example.org', 80), /Invalid outbound proxy environment/);
});

test('GNOME credentials stay with the selected HTTP endpoint across native strings and URL escaping', async () => {
  const output = {
    mode: 'manual', 'http.use-authentication': true, 'http.host': 'edge.test', 'http.port': 9118,
    'http.authentication-user': 'u@ser', 'http.authentication-password': "p'\\@#%: @\u00e9",
    'https.host': 'separate.test', 'https.port': 9012, 'ignore-hosts': ['localhost', '*.home.test'],
  };
  const env = await systemProxyEnvironment({}, async () => gnomeProxySettings(output));
  const route = outboundSelector(initialOutboundSettings(), env);
  const auth = 'Basic ' + Buffer.from("u@ser:p'\\@#%: @\u00e9").toString('base64');
  assert.deepEqual(route('http:', 'public.example', 80), { origin: 'http://edge.test:9118', authorization: auth });
  assert.deepEqual(route('https:', 'public.example', 443), { origin: 'http://separate.test:9012', authorization: undefined });
  assert.equal(route('https:', 'box.home.test', 80), undefined);
  const shared = gnomeProxySettings({ ...output, 'http.authentication-password': '', 'use-same-proxy': true });
  assert.ok(shared?.http);
  assert.equal(shared.https, shared.http);
  assert.equal(new URL(shared.http).username, 'u%40ser');
});

test('the current platform returns a usable system snapshot even on a headless agent', async () => {
  // Read the native structures directly as well, so discovery's headless
  // fallback cannot hide a bad symbol or a broken ABI on the hosted desktops.
  if (process.platform === 'darwin') {
    for (const key of Object.keys(macProxyProperties())) assert.match(key, /^(?:HTTPS?(?:Enable|Proxy|Port)|ExceptionsList|ExcludeSimpleHostnames)$/u);
  }
  if (process.platform === 'linux') {
    const properties = gnomeProxyProperties();
    if (properties.mode !== undefined) assert.ok(['auto', 'manual', 'none'].includes(String(properties.mode)));
    if (properties['ignore-hosts'] !== undefined) assert.ok(Array.isArray(properties['ignore-hosts']));
  }
  const settings = await systemProxyEnvironment({});
  assert.equal(typeof outboundSelector(initialOutboundSettings(), settings), 'function');
});
