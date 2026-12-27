import test from 'node:test';
import assert from 'node:assert/strict';
import { gnomeProxySettings, macProxySettings, systemProxyEnvironment, windowsProxySettings } from '../../src/network/system-proxy.js';
import { initialOutboundSettings, outboundSelector } from '../../src/network/outbound-settings.js';

test('Windows uses the signed-in user’s separate protocol gateways and desktop exclusion masks', async () => {
  const desktop = windowsProxySettings('http=proxy.example:8118;https=secure.example:3128;socks=socks.example:8080',
    '<local>;*.corp.test;10.*;lab-*-media*:8443;192.168.10.0/24');
  const env = await systemProxyEnvironment({ NO_PROXY: 'public.example' }, async () => desktop);
  const route = outboundSelector(initialOutboundSettings(), env);
  for (const host of ['nas', '10.5.0.4', 'video.corp.test', 'public.example', 'lab-eu-media123', '192.168.10.2']) {
    assert.equal(route('https:', host, 8443), undefined, host);
  }
  assert.equal(route('http:', 'public.test', 8000)?.origin, 'http://proxy.example:8118');
  assert.equal(route('https:', 'lab-eu-media123', 443)?.origin, 'http://secure.example:3128');
  assert.equal(route('https:', '2001:db8::1', 443)?.origin, 'http://secure.example:3128');
  const shared = windowsProxySettings('proxy.example:3128', '');
  assert.equal(shared.https, shared.http);
  const onlyHttp = await systemProxyEnvironment({}, async () => windowsProxySettings('http=example.org:8080', ''));
  assert.equal(outboundSelector(initialOutboundSettings(), onlyHttp)('https:', 'other.example', 443), undefined);
});

test('macOS and GNOME snapshots retain addresses and bypass patterns without fetching autoconfiguration scripts', async () => {
  const mac = macProxySettings([
    '<dictionary> {', '  HTTPEnable : 1', '  HTTPPort : 8811', '  HTTPProxy : ::1',
    '  ExceptionsList : <array> {', '    0 : *.internal.example', '    1 : 192.168.0.0/16', '  }',
    '  ExcludeSimpleHostnames : 1', '  HTTPSEnable : 0', '  HTTPSProxy : old.proxy',
    '  ProxyAutoConfigURLString : https://other.example/proxy.pac', '}',
  ].join('\n'));
  assert.deepEqual(mac, { http: 'http://[::1]:8811', https: undefined, bypass: ['*.internal.example', '192.168.0.0/16', '<local>'] });
  const gnome = gnomeProxySettings([
    "org.gnome.system.proxy mode 'manual'", "org.gnome.system.proxy ignore-hosts ['localhost', '127.0.0.0/8', '::1']",
    "org.gnome.system.proxy.http host 'proxy.local'", 'org.gnome.system.proxy.http port 3210',
    'org.gnome.system.proxy use-same-proxy true',
  ].join('\n'));
  assert.deepEqual(gnome, { http: 'http://proxy.local:3210', https: 'http://proxy.local:3210',
    bypass: ['localhost', '127.0.0.0/8', '::1'] });
  assert.equal(gnomeProxySettings("org.gnome.system.proxy mode 'auto'"), undefined);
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

test('GNOME credentials stay with the selected HTTP endpoint across GVariant and URL escaping', async () => {
  const output = [
    "org.gnome.system.proxy mode 'manual'", 'org.gnome.system.proxy.http use-authentication true',
    "org.gnome.system.proxy.http host 'edge.test'", 'org.gnome.system.proxy.http port 9118',
    "org.gnome.system.proxy.http authentication-user 'u@ser'",
    'org.gnome.system.proxy.http authentication-password "p\'\\\\@#%: \\u0040"',
    "org.gnome.system.proxy.https host 'separate.test'", 'org.gnome.system.proxy.https port 9012',
    "org.gnome.system.proxy ignore-hosts ['localhost', \"*.home.test\"]",
  ].join('\n');
  const env = await systemProxyEnvironment({}, async () => gnomeProxySettings(output));
  const route = outboundSelector(initialOutboundSettings(), env);
  const auth = 'Basic ' + Buffer.from("u@ser:p'\\@#%: @").toString('base64');
  assert.deepEqual(route('http:', 'public.example', 80), { origin: 'http://edge.test:9118', authorization: auth });
  assert.deepEqual(route('https:', 'public.example', 443), { origin: 'http://separate.test:9012', authorization: undefined });
  assert.equal(route('http:', 'box.home.test', 80), undefined);
});

test('the current platform returns a usable system snapshot even on a headless agent', async () => {
  const settings = await systemProxyEnvironment({});
  assert.equal(typeof outboundSelector(initialOutboundSettings(), settings), 'function');
});
