import assert from 'node:assert/strict';
import test from 'node:test';
import { NetworkService, type NetworkConfiguration } from '../../src/network/network-service.js';

function setup() {
  const config: NetworkConfiguration = {
    BaseUrl: '/media', EnableIPv4: true, EnableIPv6: true, EnableHttps: false, RequireHttps: false,
    InternalHttpPort: 8096, InternalHttpsPort: 8920, CertificatePath: null, CertificatePassword: null,
    LocalNetworkSubnets: [], LocalNetworkAddresses: [], KnownProxies: [], RemoteIPFilter: [],
    EnableRemoteAccess: true, IsRemoteIPFilterBlacklist: false, IgnoreVirtualInterfaces: false,
    VirtualInterfaceNames: [], PublishedServerUriBySubnet: [], EnablePublishedServerUriByRequest: true,
  };
  const names = new Map<string, string[]>(), lookups: string[] = [];
  const network = new NetworkService({
    getNetworkConfiguration: () => config,
    getInterfaces: () => [
      { address: '127.0.0.1', prefixLength: 8, name: 'loopback', index: 0 },
      { address: '10.0.1.40', prefixLength: 16, name: 'wifi', index: 1 },
      { address: '10.0.2.10', prefixLength: 24, name: 'lan', index: 2 },
      { address: 'fd12::7', prefixLength: 64, name: 'lan', index: 2 },
    ],
    lookup: async host => {
      lookups.push(host);
      const addresses = names.get(host);
      if (!addresses) throw Error('DNS unavailable');
      return addresses.map(address => ({ address }));
    },
  });
  const forPeer = (peer: string) => network.getPeerApiUrl(peer,
    address => network.getLocalApiUrl(address, { port: 43210 }));
  return { network, config, names, lookups, forPeer };
}

test('service callbacks select the most specific bound LAN interface and the live listener port', async t => {
  const { network, config, forPeer, lookups } = setup();
  t.after(() => network.close());
  await network.initialize();
  assert.equal(await forPeer('10.0.2.23'), 'http://10.0.2.10:43210/media');
  assert.equal(await forPeer('[fd12::23]'), 'http://[fd12::7]:43210/media');
  assert.equal(await forPeer('127.0.0.1'), 'http://127.0.0.1:43210/media');
  assert.equal(await forPeer('192.168.88.10'), null);
  assert.equal(await forPeer('203.0.113.80'), null);
  assert.equal(await forPeer('169.254.100.1'), null);
  assert.equal(await network.getPeerApiUrl('10.0.2.23', () => 'http://127.0.0.1:5000'), null);
  assert.equal(await network.getPeerApiUrl('10.0.2.23', () => 'http://10.0.2.10:0'), null);
  assert.deepEqual(lookups, []);
  config.PublishedServerUriBySubnet = ['10.0.2.0/24=https://storage.example/prefix', 'external=https://public.example/other'];
  network.updateSettings(config);
  assert.equal(await forPeer('10.0.2.23'), 'https://storage.example/prefix');
  assert.equal(await forPeer('203.0.113.80'), 'https://public.example/other');
  config.PublishedServerUriBySubnet = [];
  config.LocalNetworkAddresses = ['127.0.0.1'];
  network.updateSettings(config);
  assert.equal(await forPeer('10.0.2.23'), null);
});

test('service callbacks share DNS only for the current host and reject ambiguous destinations', async t => {
  const { network, config, names, lookups, forPeer } = setup();
  t.after(() => network.close());
  await network.initialize();
  names.set('filter.lan', ['10.0.2.4', '10.0.2.5']);
  names.set('mixed.example', ['10.0.2.4', '203.0.113.80']);
  names.set('many.lan', ['10.0.2.4', '10.0.1.4']);
  const target = 'http://10.0.2.10:43210/media';
  assert.deepEqual(await Promise.all([forPeer('filter.lan'), forPeer('filter.lan')]), [target, target]);
  assert.deepEqual(lookups, ['filter.lan']);
  assert.equal(await forPeer('mixed.example'), null);
  assert.equal(await forPeer('many.lan'), null);
  assert.equal(await forPeer('unknown.example'), null);
  assert.equal(await forPeer('filter.lan'), target);
  names.set('filter.lan', ['192.168.88.10']);
  network.updateSettings(config);
  assert.equal(await forPeer('filter.lan'), null);
});
