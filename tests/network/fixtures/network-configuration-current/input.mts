const key = 'network';
export const networkValues = {
  BaseUrl: 'app/', EnableHttps: false, RequireHttps: true, CertificatePath: '', CertificatePassword: 'configuration-text-only',
  InternalHttpPort: 18096, InternalHttpsPort: 18920, PublicHttpPort: 28096, PublicHttpsPort: 28920,
  AutoDiscovery: false, EnableUPnP: true, EnableIPv4: true, EnableIPv6: true, EnableRemoteAccess: false,
  LocalNetworkSubnets: ['10.20.0.0/24', '!10.20.0.128/25', '2001:db8:1::/64'], LocalNetworkAddresses: ['eth-test', 'v6-test'],
  KnownProxies: ['127.0.0.1'], IgnoreVirtualInterfaces: false, VirtualInterfaceNames: ['veth*'],
  EnablePublishedServerUriByRequest: true, PublishedServerUriBySubnet: ['external=198.51.100.44:8123'],
  RemoteIPFilter: ['203.0.113.0/24'], IsRemoteIPFilterBlacklist: true,
};
export const networkInitialXml = '<NetworkConfiguration><BaseUrl>initial/</BaseUrl><EnableRemoteAccess>true</EnableRemoteAccess>'
  + '<RemoteIPFilter><string>198.51.100.0/24</string></RemoteIPFilter><Future xmlns="urn:network:future" note="preserve">before<Child />after</Future></NetworkConfiguration>';
const addresses = ['127.0.0.2', '::1', '10.20.0.12', '10.20.0.190', '192.168.5.2', '192.0.2.34', '203.0.113.9', '198.51.100.7', '2001:db8:1::42', '::ffff:203.0.113.9'];
const inspect = { action: 'inspect' };
export const networkConfigurationInput = () => ({
  identity: 'network-configuration-manager-current-mvc-middleware-20261025',
  interfaces: [
    { address: '10.20.0.10', prefixLength: 24, index: 1, name: 'eth-test' },
    { address: '192.0.2.10', prefixLength: 24, index: 2, name: 'wan-test' },
    { address: '2001:db8:1::10', prefixLength: 64, index: 3, name: 'v6-test' },
    { address: '10.20.0.90', prefixLength: 24, index: 4, name: 'veth-test' },
  ],
  startup: [
    { name: 'published-absent', args: [], environment: {} },
    { name: 'published-environment', args: [], environment: { JELLYFIN_PublishedServerUrl: 'https://environment.example/base/' } },
    { name: 'published-environment-case', args: [], environment: { jellyfin_publishedserverurl: ' https://raw.example/ ' } },
    { name: 'published-command-overrides-environment', args: ['--published-server-url', 'http://command.example/'], environment: { JELLYFIN_PublishedServerUrl: 'http://environment.example/' } },
    { name: 'published-equals', args: ['--published-server-url=https://equals.example/path/'], environment: {} },
    { name: 'published-empty', args: ['--published-server-url='], environment: { JELLYFIN_PublishedServerUrl: 'http://environment.example/' } },
    { name: 'published-whitespace', args: ['--published-server-url', '   '], environment: {} },
    { name: 'published-missing', args: ['--published-server-url'], environment: {} },
    { name: 'published-duplicate', args: ['--published-server-url', 'http://first.example', '--published-server-url', 'http://second.example'], environment: {} },
  ],
  mapPrefixes: ['///', '///prefix', '/中文', '/base//'],
  core: [
    { name: 'missing-get-does-not-write', key, steps: [{ action: 'get', retain: 'initial' }] },
    { name: 'malformed-original-remains', key, xml: '<NetworkConfiguration><EnableRemoteAccess>broken</EnableRemoteAccess></NetworkConfiguration>', steps: [{ action: 'get' }] },
    { name: 'complete-model-live-alias-and-cold-values', key, xml: networkInitialXml, steps: [
      { action: 'get', retain: 'old' }, { action: 'save', values: networkValues, retain: 'incoming' },
      { action: 'mutate', retain: 'incoming', values: { BaseUrl: '///', PublicHttpPort: 30123, KnownProxies: [] } }, { action: 'get', retain: 'current' },
      { action: 'mutate', retain: 'current', values: { BaseUrl: 'current/', EnableRemoteAccess: true } },
      { action: 'mutate', retain: 'old', values: { BaseUrl: 'old-only/', RemoteIPFilter: [] } },
      { action: 'saveRetained', retain: 'incoming' }, { action: 'get' },
    ] },
    { name: 'raw-key-separate-current-shared-lowercase-file', key, xml: networkInitialXml, steps: [
      { action: 'get', retain: 'canonical' }, { action: 'get', key: 'Network', retain: 'mixed' },
      { action: 'save', key: 'Network', values: networkValues, retain: 'incoming' },
      { action: 'mutate', retain: 'incoming', values: { BaseUrl: 'mixed-late/', EnableRemoteAccess: true } },
      { action: 'saveRetained', key: 'Network', retain: 'incoming' }, { action: 'get' }, { action: 'get', key: 'Network' },
    ] },
    ...['/', '///', ' /x/ ', null].map((value, index) => ({ name: 'late-base-url-setter-' + index, key, steps: [
      { action: 'get', retain: 'current' }, { action: 'mutate', retain: 'current', values: { BaseUrl: value } },
      { action: 'get' }, { action: 'mutateBaseUrlFromSelf', retain: 'current' }, { action: 'get' }, { action: 'saveRetained', retain: 'current' },
    ] } as { name: string; key: string; steps: Array<{ action: string; retain: string; } | { action: string; retain: string; values: { BaseUrl: string | null; }; } | { action: string; }> } & { xml?: ArrayLike<number> | { valueOf(): ArrayLike<number>; } })),
    ...['updating', 'updated'].map(phase => ({ name: phase + '-failure-real-prefix', key, xml: networkInitialXml, steps: [
      { action: 'get', retain: 'old' }, { action: 'observer', phase }, { action: 'save', values: networkValues, retain: 'incoming' }, { action: 'get' },
    ] })),
    { name: 'startup-mutates-before-updating-fails', key, xml: networkInitialXml, steps: [
      { action: 'get', retain: 'old' }, { action: 'observer', phase: 'updating' }, { action: 'startup', enabled: false }, { action: 'get' },
    ] },
    { name: 'real-target-failure-adopts-incoming', key, xml: networkInitialXml, steps: [
      { action: 'get', retain: 'old' }, { action: 'physical', mode: 'target-directory' },
      { action: 'save', values: networkValues, retain: 'incoming' },
      { action: 'mutate', retain: 'incoming', values: { BaseUrl: 'late-after-io/', EnableRemoteAccess: true } }, { action: 'get' },
    ] },
    { name: 'real-read-io-failure', key, xml: networkInitialXml, steps: [{ action: 'readMode', mode: 'io' }, { action: 'get' }] },
  ],
  policies: [
    { name: 'remote-table-retention-and-current-flags', initial: { EnableIPv6: true, RemoteIPFilter: ['203.0.113.0/24'] }, addresses, steps: [
      inspect, { action: 'save', values: { RemoteIPFilter: [] } }, inspect,
      { action: 'save', values: { RemoteIPFilter: [' ', '198.51.100.0/24'] } }, inspect,
      { action: 'mutate', values: { IsRemoteIPFilterBlacklist: true } }, inspect,
      { action: 'mutate', values: { EnableRemoteAccess: false } }, inspect,
      { action: 'mutate', values: { EnableRemoteAccess: true } },
      { action: 'save', key: 'Network', values: { RemoteIPFilter: ['198.51.100.0/24'] } }, inspect,
      { action: 'save', values: { RemoteIPFilter: ['198.51.100.0/24'] } }, inspect,
    ] },
    { name: 'lan-exclusions-families-and-bind', initial: { EnableIPv6: true, LocalNetworkSubnets: networkValues.LocalNetworkSubnets }, addresses,
      steps: [inspect, { action: 'save', values: { EnableIPv6: true, LocalNetworkSubnets: ['192.0.2.0/24'], LocalNetworkAddresses: ['eth-test', 'wan-test'] } }, inspect,
        { action: 'mutate', values: { EnableIPv4: false, EnableIPv6: true } }, inspect] },
    { name: 'published-override-selection-and-update-case', initial: { EnableIPv6: true, PublishedServerUriBySubnet: ['external=198.51.100.44:8123', 'internal=http://inside.example/a/'] }, addresses,
      steps: [inspect, { action: 'save', key: 'Network', values: { PublishedServerUriBySubnet: ['all=http://mixed.example/'] } }, inspect,
        { action: 'save', values: { PublishedServerUriBySubnet: ['all=http://canonical.example/'] } }, inspect] },
    { name: 'failed-bind-update-keeps-adopted-interfaces-and-current-families', prepareInterfaceFamilies: true, initial: { RemoteIPFilter: ['203.0.113.0/24'] }, addresses,
      steps: [inspect, { action: 'save', values: { EnableIPv4: false, EnableIPv6: true, LocalNetworkAddresses: null,
        LocalNetworkSubnets: ['2001:db8:1::/64'], RemoteIPFilter: ['198.51.100.0/24'] } }, inspect] },
    { name: 'failed-virtual-update-keeps-actual-lan-remote-interface-prefix', prepareInterfaceFamilies: true, initial: { EnableIPv6: true, RemoteIPFilter: ['203.0.113.0/24'] }, addresses,
      steps: [inspect, { action: 'save', values: { EnableIPv4: true, EnableIPv6: false, LocalNetworkSubnets: ['192.0.2.0/24'],
        RemoteIPFilter: ['198.51.100.0/24'], IgnoreVirtualInterfaces: true, VirtualInterfaceNames: null } }, inspect] },
    { name: 'failed-remote-update-keeps-new-lan-old-remote-and-interfaces', prepareInterfaceFamilies: true, initial: { RemoteIPFilter: ['203.0.113.0/24'] }, addresses,
      steps: [inspect, { action: 'save', values: { EnableIPv4: false, EnableIPv6: true, LocalNetworkSubnets: ['192.0.2.0/24'], RemoteIPFilter: null } }, inspect] },
    { name: 'NetUtils-hostbits-unspecified-and-mapped-addresses',
      initial: { EnableIPv6: true, LocalNetworkSubnets: ['10.3.4.5/16', '2001:db8::123/64'], RemoteIPFilter: ['203.0.113.5/24', '2001:db8::123/64'] },
      addresses: [...addresses, '10.3.7.9', '2001:db8::456', '0.0.0.0', '::'], steps: [inspect,
        { action: 'save', values: { EnableIPv6: true, LocalNetworkSubnets: ['0.0.0.0', '::'], RemoteIPFilter: ['0.0.0.0', '::'] } }, inspect,
        { action: 'save', values: { EnableIPv6: true, LocalNetworkSubnets: ['198.51.100.0/24'], RemoteIPFilter: ['0.0.0.0', '::'] } }, inspect] },
    { name: 'network-subnet-whitespace-public-access', addresses,
      initial: { LocalNetworkSubnets: ['\u0085198.51.100.0/24\u0085'], RemoteIPFilter: ['\u0085203.0.113.0/24\u0085'] },
      steps: [inspect, { action: 'save', values: { LocalNetworkSubnets: ['\ufeff198.51.100.0/24\ufeff'], RemoteIPFilter: ['\ufeff203.0.113.0/24\ufeff'] } }, inspect] },
  ],
  urls: [
    { name: 'captured-ports-current-base-and-request-mode', initial: { BaseUrl: 'first/', InternalHttpPort: 18096, InternalHttpsPort: 18920, EnableIPv6: true },
      requests: [{ host: 'request.example:80', scheme: 'http', remote: '203.0.113.9' }, { host: 'request.example:8443', scheme: 'https', remote: '10.20.0.12' }],
      localHosts: ['10.20.0.10', '2001:db8:1::10', 'https://published.example/prefix/'],
      steps: [inspect, { action: 'save', values: { BaseUrl: 'second/', InternalHttpPort: 30123, EnablePublishedServerUriByRequest: true } }, inspect,
        { action: 'mutate', values: { BaseUrl: 'late/' } }, inspect,
        { action: 'mutate', values: { BaseUrl: '中文/' } }, inspect] },
    { name: 'startup-published-url-before-live-overrides', publishedUrl: 'http://startup.example/prefix/',
      initial: { BaseUrl: '/base', InternalHttpPort: 18096, PublishedServerUriBySubnet: ['all=http://config.example/'] },
      requests: [{ host: 'request.example:443', scheme: 'https', remote: '203.0.113.9' }], localHosts: ['192.0.2.10'],
      steps: [inspect, { action: 'save', values: { BaseUrl: '/next', EnablePublishedServerUriByRequest: true } }, inspect] },
  ],
  http: [
    { name: 'unicode-base-url-public-http', key, method: 'GET', initial: { BaseUrl: '/中文' }, route: '/%E4%B8%AD%E6%96%87/System/Configuration/network' },
    { name: 'encoded-configuration-key-once', key, method: 'GET', route: '/System/Configuration/net%77ork' },
    { name: 'escaped-percent-key-is-not-decoded-twice', key: 'net%77ork', method: 'GET', route: '/System/Configuration/net%2577ork' },
    { name: 'encoded-slash-remains-in-key', key: 'network%2Fextra', method: 'GET', route: '/System/Configuration/network%2Fextra' },
    { name: 'raw-origin-form-system-path', key, method: 'GET', route: '///System/Info/Public' },
    { name: 'origin-form-preserves-leading-slashes', key, method: 'GET', initial: { BaseUrl: '///prefix' }, route: '///prefix/System/Configuration/network' },
    { name: 'ordinary-get-complete-json', key, method: 'GET', identity: 'regular' },
    { name: 'uppercase-route-camelcase-fields', key, route: '/System/Configuration/NETWORK', method: 'POST',
      body: '{"internalHttpPort":18123,"enableRemoteAccess":false,"certificatePath":null}' },
    { name: 'complete-manual-post', key, method: 'POST', body: JSON.stringify(networkValues) },
    { name: 'manual-default-object', key, method: 'POST', body: '{}' },
    { name: 'manual-case-sensitive-and-unknown', key, method: 'POST', body: '{"baseUrl":"ignored/","Future":{"n":1}}' },
    { name: 'base-url-duplicate-setter-token-order', key, method: 'POST', body: '{"BaseUrl":"///","BaseUrl":"second/","InternalHttpPort":"18123"}' },
    { name: 'base-url-null', key, method: 'POST', body: '{"BaseUrl":null}' },
    { name: 'manual-null-reference', key, method: 'POST', body: '{"KnownProxies":null}' },
    { name: 'manual-quoted-boolean-failure', key, method: 'POST', body: '{"EnableRemoteAccess":"false"}' },
    { name: 'manual-null-boolean-failure', key, method: 'POST', body: '{"EnableRemoteAccess":null}' },
    { name: 'manual-array-failure', key, method: 'POST', body: '[]' },
    { name: 'anonymous-before-ip-before-invalid-body', key, method: 'POST', identity: 'anonymous', remote: true, disabled: true, body: '{' },
    { name: 'regular-before-ip-before-invalid-body', key, method: 'POST', identity: 'regular', remote: true, disabled: true, body: '{' },
    { name: 'remote-ip-before-invalid-body', key, method: 'POST', remote: true, disabled: true, body: '{' },
    { name: 'lan-loopback-alias-remains-lan', key, method: 'GET', forwarded: '127.0.0.2', disabled: true },
    { name: 'allowed-remote-invalid-body-mvc', key, method: 'POST', remote: true, body: '{' },
    { name: 'cold-no-proxy-hot-add-does-not-enable-forwarding', key, method: 'POST', coldKnownProxies: [], afterForwarded: '203.0.113.9',
      body: '{"EnableRemoteAccess":false,"KnownProxies":["127.0.0.1"]}' },
    { name: 'missing-body-mvc', key, method: 'POST' },
    ...['updating', 'updated'].map(observer => ({ name: 'http-' + observer + '-real-prefix', key, method: 'POST', observer, body: '{"EnableRemoteAccess":false}' } as { name: string; key: string; method: string; observer: string; body: string } & {
      coldKnownProxies?: never;
      disabled?: never;
      initial?: never;
      physical?: never;
      route?: never;
      identity?: never;
      forwarded?: never;
      remote?: never;
      afterForwarded?: never;
    })),
    { name: 'startup-updating-fails-after-live-mutation', key, route: '/Startup/RemoteAccess', method: 'POST', observer: 'updating', body: '{"EnableRemoteAccess":false}' },
    { name: 'real-directory-target-failure', key, method: 'POST', physical: 'target-directory', body: '{"EnableRemoteAccess":false}' },
    { name: 'unknown-get', key: 'network-factory-not-registered', method: 'GET' },
    { name: 'unknown-post', key: 'network-factory-not-registered', method: 'POST', body: '{}' },
  ],
  lifecycle: { name: 'proxy-captured-map-captured-redirect-current-old-socket-retained', initial: { BaseUrl: '/a', KnownProxies: ['127.0.0.1'], EnableRemoteAccess: true },
    remote: '203.0.113.9', messages: ['before-update', 'after-reject-update'], nextBaseUrl: '/b' },
});
