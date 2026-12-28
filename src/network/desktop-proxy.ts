import koffi from 'koffi';

// Only static HTTP settings are read. Keep platform values typed until the
// selector decides which endpoints to use, including empty passwords and IPv6.
export type DesktopProperties = Record<string, string | number | boolean | string[] | undefined>;

export function macProxyProperties(): DesktopProperties {
  const sc = koffi.load('/System/Library/Frameworks/SystemConfiguration.framework/SystemConfiguration');
  const cf = koffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation');
  const release = cf.func('void CFRelease(void *value)');
  const lookup = cf.func('void *CFDictionaryGetValue(void *dict, void *key)');
  const type = cf.func('ulong CFGetTypeID(void *value)');
  const stringType = cf.func('ulong CFStringGetTypeID()')();
  const numberType = cf.func('ulong CFNumberGetTypeID()')();
  const arrayType = cf.func('ulong CFArrayGetTypeID()')();
  const length = cf.func('long CFStringGetLength(void *value)');
  const copy = cf.func('bool CFStringGetCString(void *value, _Out_ char *buffer, long size, uint32_t encoding)');
  const integer = cf.func('bool CFNumberGetValue(void *value, int type, _Out_ int32_t *result)');
  const count = cf.func('long CFArrayGetCount(void *array)');
  const at = cf.func('void *CFArrayGetValueAtIndex(void *array, long index)');
  function text(value: bigint): string | undefined {
    if (!value || type(value) !== stringType) return;
    const size = Number(length(value));
    if (size > 8192) return;
    const buffer = Buffer.alloc(size * 4 + 1);
    if (copy(value, buffer, buffer.length, 0x08000100)) return buffer.toString('utf8', 0, buffer.indexOf(0));
  }
  const dict = sc.func('void *SCDynamicStoreCopyProxies(void *store)')(null);
  const fields: DesktopProperties = {};
  if (!dict) return fields;
  try {
    for (const name of ['HTTPEnable', 'HTTPProxy', 'HTTPPort', 'HTTPSEnable', 'HTTPSProxy', 'HTTPSPort',
      'ExceptionsList', 'ExcludeSimpleHostnames']) {
      const key = koffi.decode(sc.symbol('kSCPropNetProxies' + name), 'void *');
      const value = lookup(dict, key);
      if (!value) continue;
      const kind = type(value);
      if (kind === stringType) fields[name] = text(value);
      else if (kind === numberType) {
        const result = [0];
        if (integer(value, 3 /* kCFNumberSInt32Type */, result)) fields[name] = result[0];
      } else if (name === 'ExceptionsList' && kind === arrayType) {
        const entries: string[] = [];
        const total = Number(count(value));
        for (let i = 0; i < total; i++) {
          const entry = text(at(value, i));
          if (entry) entries.push(entry);
        }
        fields[name] = entries;
      }
    }
    return fields;
  } finally { release(dict); }
}

export function gnomeProxyProperties(): DesktopProperties {
  const gio = koffi.load('libgio-2.0.so.0');
  const glib = koffi.load('libglib-2.0.so.0');
  const source = gio.func('void *g_settings_schema_source_get_default()')();
  if (!source) return {};
  const lookup = gio.func('void *g_settings_schema_source_lookup(void *source, const char *name, int recursive)');
  const path = gio.func('const char *g_settings_schema_get_path(void *schema)');
  const has = gio.func('int g_settings_schema_has_key(void *schema, const char *key)');
  const create = gio.func('void *g_settings_new_full(void *schema, void *backend, const char *path)');
  const get = gio.func('void *g_settings_get_value(void *settings, const char *key)');
  const freeSchema = gio.func('void g_settings_schema_unref(void *schema)');
  const unref = koffi.load('libgobject-2.0.so.0').func('void g_object_unref(void *object)');
  const release = glib.func('void g_variant_unref(void *value)');
  const type = glib.func('const char *g_variant_get_type_string(void *value)');
  const text = glib.func('const char *g_variant_get_string(void *value, size_t *length)');
  const boolean = glib.func('int g_variant_get_boolean(void *value)');
  const number = glib.func('int32_t g_variant_get_int32(void *value)');
  const count = glib.func('size_t g_variant_n_children(void *value)');
  const at = glib.func('void *g_variant_get_child_value(void *value, size_t index)');
  const fields: DesktopProperties = {};
  function read(group: string, keys: string[]) {
    const schema = lookup(source, 'org.gnome.system.proxy' + (group && '.' + group), 1);
    if (!schema) return;
    try {
      // GIO terminates the process on unknown keys and missing fixed paths.
      if (!path(schema)) return;
      const settings = create(schema, null, null);
      if (!settings) return;
      try {
        for (const key of keys) {
          if (!has(schema, key)) continue;
          const name = group ? group + '.' + key : key;
          const value = get(settings, key);
          if (!value) continue;
          try {
            switch (type(value)) {
              case 's': fields[name] = text(value, null); break;
              case 'b': fields[name] = !!boolean(value); break;
              case 'i': fields[name] = number(value); break;
              case 'as': {
                const entries: string[] = [], total = Number(count(value));
                for (let i = 0; i < total; i++) {
                  const item = at(value, i);
                  try { entries.push(text(item, null)); } finally { release(item); }
                }
                fields[name] = entries;
                break;
              }
            }
          } finally { release(value); }
        }
      } finally { unref(settings); }
    } finally { freeSchema(schema); }
  }
  read('', ['mode', 'ignore-hosts', 'use-same-proxy']);
  if (fields.mode === 'manual') {
    read('http', ['host', 'port', 'use-authentication', 'authentication-user', 'authentication-password']);
    if (fields['use-same-proxy'] !== true) read('https', ['host', 'port']);
  }
  return fields;
}
