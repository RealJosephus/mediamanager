const path = '/System/Configuration';
const post = (name: string, body: string, options: { identity?: string; contentType?: string; rejectReplacement?: boolean } = {}) => ({ name, method: 'POST', path, body, ...options });

// Explicit reference values exercise replacement independently of the native DTO initializer.
const complete = <Value extends object>(changes: Value) => JSON.stringify({
  MetadataPath: '', PreferredMetadataLanguage: 'en', MetadataCountryCode: 'US', ServerName: '', UICulture: '',
  SortReplaceCharacters: [], SortRemoveCharacters: [], SortRemoveWords: [], MetadataOptions: [], ContentTypes: [],
  CodecsUsed: [], PluginRepositories: [], PathSubstitutions: [], CorsHosts: [], CastReceiverApplications: [], TrickplayOptions: {},
  ...changes,
});

export function serverConfigurationBindingInput() {
  return [
    ...['anonymous', 'invalid', 'regular', 'admin', 'apiKey'].map(identity => ({ name: 'read-' + identity, method: 'GET', path, identity } as { name: string; method: string; path: string; identity: string } & {
      accept?: never;
      contentType?: unknown;
      body?: never;
      rejectReplacement?: unknown;
    })),
    ...['anonymous', 'regular', 'admin', 'apiKey'].map(identity => ({ name: 'metadata-default-' + identity, method: 'GET',
      path: path + '/MetadataOptions/Default', identity })),
    post('anonymous-before-binding', '{', { identity: 'anonymous' }),
    post('ordinary-before-binding', '{', { identity: 'regular' }),
    post('default-replacement', '{}'),
    post('api-key-replacement', '{"ServerName":"API key server"}', { identity: 'apiKey' }),
    post('case-and-repeated-fields', '{"ServerName":"first","serverNAME":"last","minRESUMEpct":"+7","SlowResponseThresholdMs":"9223372036854775807"}'),
    post('string-converter-scalars', '{"ServerName":42,"UICulture":true,"MetadataCountryCode":1.25}'),
    post('unknown-fields', '{"Unknown":{"nested":true},"NetworkConfiguration":{"BaseUrl":"/ignored"},"BaseUrl":"/ignored"}'),
    post('nested-metadata-options', '{"MetadataOptions":[{"ItemType":"Movie","MetadataFetcherOrder":["Tmdb",null],"DisabledImageFetchers":null}]}'),
    post('nested-name-values', '{"ContentTypes":[{"Name":null,"Value":"movies"},null],"PluginRepositories":[{"Name":null,"Url":"https://example.invalid/","Enabled":true}]}'),
    post('nested-full-types', '{"PathSubstitutions":[{"From":"/library","To":"/client"}],"CastReceiverApplications":[{"Id":"cast","Name":"Receiver"}],"TrickplayOptions":{"ScanBehavior":"NonBlocking","ProcessPriority":"Idle","WidthResolutions":[160,320],"Interval":"+10"}}'),
    post('enum-numeric-and-flags', '{"ImageSavingConvention":17,"ChapterImageResolution":"P720, P1080","TrickplayOptions":{"ProcessPriority":123}}'),
    post('nullable-integer-empty', '{"ActivityLogRetentionDays":""}'),
    post('nullable-integer-null', '{"ActivityLogRetentionDays":null}'),
    post('long-minimum', '{"SlowResponseThresholdMs":-9223372036854775808}'),
    post('long-overflow', '{"SlowResponseThresholdMs":"9223372036854775808"}'),
    post('integer-fraction', '{"MinResumePct":1.0}'),
    post('integer-exponent', '{"MinResumePct":1e0}'),
    post('integer-null', '{"MinResumePct":null}'),
    post('boolean-string', '{"EnableFolderView":"false"}'),
    post('boolean-null', '{"EnableFolderView":null}'),
    post('known-invalid-before-duplicate', '{"MinResumePct":{},"MinResumePct":5}'),
    post('string-object', '{"ServerName":{}}'),
    post('enum-invalid-name', '{"ImageSavingConvention":"invalid"}'),
    post('enum-fraction', '{"ImageSavingConvention":1.0}'),
    post('array-scalar', '{"SortRemoveWords":"the,a"}'),
    ...['MetadataPath', 'ServerName', 'UICulture', 'SortRemoveWords', 'MetadataOptions', 'TrickplayOptions', 'CastReceiverApplications']
      .map(name => post('required-' + name, JSON.stringify({ [name]: null }))),
    post('nested-nonnullable-path', '{"PathSubstitutions":[{"From":null,"To":"/target"}]}'),
    post('nested-required-cast-id', '{"CastReceiverApplications":[{"Name":"Receiver"}]}'),
    post('nested-required-cast-name', '{"CastReceiverApplications":[{"Id":"receiver"}]}'),
    post('nested-null-cast-id', '{"CastReceiverApplications":[{"Id":null,"Name":"Receiver"}]}'),
    post('nested-required-widths', '{"TrickplayOptions":{"WidthResolutions":null}}'),
    post('nested-null-integer', '{"TrickplayOptions":{"WidthResolutions":[null]}}'),
    post('version-value', '{"PreviousVersion":"01.002.3.4"}'),
    post('version-text-then-value', '{"PreviousVersionStr":"1.2.3","PreviousVersion":"4.5"}'),
    post('version-value-then-text', '{"PreviousVersion":"4.5","PreviousVersionStr":"1.2.3"}'),
    post('version-invalid-text-keeps-value', '{"PreviousVersion":"4.5","PreviousVersionStr":"invalid"}'),
    post('version-null-text-keeps-value', '{"PreviousVersion":"4.5","PreviousVersionStr":null}'),
    post('version-explicit-null-clears', '{"PreviousVersionStr":"4.5","PreviousVersion":null}'),
    post('version-whitespace-and-sign', '{"PreviousVersion":" +1. 2 "}'),
    post('version-negative-zero', '{"PreviousVersion":"-0.2"}'),
    post('version-numeric-whitespace', '{"PreviousVersion":"1.\\u000b+2\\u000c"}'),
    post('version-component-count', '{"PreviousVersion":"1"}'),
    post('version-negative-component', '{"PreviousVersion":"-1.2"}'),
    post('version-malformed-component', '{"PreviousVersion":"a.2"}'),
    post('version-overflow-component', '{"PreviousVersion":"2147483648.2"}'),
    post('version-negative-overflow-component', '{"PreviousVersion":"-2147483649.2"}'),
    post('version-nonstring', '{"PreviousVersion":42}'),
    post('version-object', '{"PreviousVersion":{}}'),
    post('version-invalid-before-duplicate', '{"PreviousVersion":"a.2","PreviousVersion":"1.2"}'),
    post('null-body', 'null'), post('array-body', '[]'), post('scalar-body', '42'), post('empty-body', ''),
    post('incomplete-body', '{"MinResumePct":'),
    post('wrong-content-type', '{}', { contentType: 'text/plain' }),
    post('complete-dto-inherited-defaults', complete({})),
    post('complete-dto-version-and-internal-fields', complete({ PreviousVersionStr: '01.002.3', PreviousVersion: '9.9', EnableObsoleteEndpoints: false })),
    post('complete-dto-invalid-version-text', complete({ PreviousVersionStr: 'invalid' })),
    post('complete-dto-nested-and-long', complete({ SlowResponseThresholdMs: '9223372036854775807',
      MetadataOptions: [{ ItemType: 'Movie' }], ImageSavingConvention: 17, CastReceiverApplications: [{ Id: 'cast', Name: 'Receiver' }] }), { identity: 'apiKey' }),
    post('actual-replacement-failure', complete({ ServerName: 'Rejected replacement' }), { rejectReplacement: true }),
    { name: 'camel-read', method: 'GET', path, accept: 'application/json; profile="CamelCase"' } as { name: string; method: string; path: string; accept: string } & {
      identity?: never;
      contentType?: unknown;
      body?: never;
      rejectReplacement?: unknown;
    },
  ];
}
