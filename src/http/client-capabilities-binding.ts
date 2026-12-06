import { playbackBodySchema, playbackDeviceProfileRule } from './playback-binding.js';
import { bindJsonModel, type JsonModelObjectRule, type JsonModelRule, type JsonModelSchema } from './json-model-binding.js';
import { BindingError } from './binding.js';

const mediaTypes = ['Unknown', 'Video', 'Audio', 'Photo', 'Book'];
const generalCommands = ['MoveUp', 'MoveDown', 'MoveLeft', 'MoveRight', 'PageUp', 'PageDown', 'PreviousLetter', 'NextLetter', 'ToggleOsd', 'ToggleContextMenu', 'Select', 'Back', 'TakeScreenshot', 'SendKey', 'SendString', 'GoHome', 'GoToSettings', 'VolumeUp', 'VolumeDown', 'Mute', 'Unmute', 'ToggleMute', 'SetVolume', 'SetAudioStreamIndex', 'SetSubtitleStreamIndex', 'ToggleFullscreen', 'DisplayContent', 'GoToSearch', 'DisplayMessage', 'SetRepeatMode', 'ChannelUp', 'ChannelDown', 'Guide', 'ToggleStats', 'PlayMediaSource', 'PlayTrailers', 'SetShuffleQueue', 'PlayState', 'PlayNext', 'ToggleOsdMenu', 'Play', 'SetMaxStreamingBitrate', 'SetPlaybackOrder'];
const enumRule = (clrType: string, values: readonly string[]): JsonModelRule => ({ type: 'enum', nullable: false, clrType,
  values: Object.fromEntries(values.map((name, index) => [name, index])) });
const listRule = (clrType: string, item: JsonModelRule): JsonModelRule => ({ type: 'array', nullable: true, clrType, item,
  delimiter: ',', converterArrayRoot: true });
const reference = 'MediaBrowser.Model.Dto.ClientCapabilitiesDto';
const root = { type: 'object', nullable: true, clrType: reference, reference } satisfies JsonModelObjectRule;
const schema = {
  definitions: {
    ...playbackBodySchema.definitions,
    [reference]: {
      fields: {
        PlayableMediaTypes: listRule('System.Collections.Generic.IReadOnlyList`1[Jellyfin.Data.Enums.MediaType]', enumRule('Jellyfin.Data.Enums.MediaType', mediaTypes)),
        SupportedCommands: listRule('System.Collections.Generic.IReadOnlyList`1[MediaBrowser.Model.Session.GeneralCommandType]', enumRule('MediaBrowser.Model.Session.GeneralCommandType', generalCommands)),
        SupportsMediaControl: { type: 'boolean', nullable: false, clrType: 'System.Boolean' },
        SupportsPersistentIdentifier: { type: 'boolean', nullable: false, clrType: 'System.Boolean' },
        DeviceProfile: playbackDeviceProfileRule,
        AppStoreUrl: { type: 'string', nullable: true, clrType: 'System.String' },
        IconUrl: { type: 'string', nullable: true, clrType: 'System.String' }
      },
      defaults: {
        PlayableMediaTypes: [], SupportedCommands: [], SupportsMediaControl: false,
        SupportsPersistentIdentifier: false, DeviceProfile: null, AppStoreUrl: null, IconUrl: null
      },
      required: []
    }
  }
} satisfies JsonModelSchema;
// Emby ClientCapabilities declares string[] for both lists. Its command names
// include client and plugin extensions outside Jellyfin's closed enums.
const embySchema = { definitions: { ...schema.definitions, [reference]: {
  ...schema.definitions[reference], fields: { ...schema.definitions[reference].fields,
    ...Object.fromEntries(['PlayableMediaTypes', 'SupportedCommands'].map(name => [name, {
      type: 'array', nullable: true, clrType: 'System.String[]',
      item: { type: 'string', nullable: true, clrType: 'System.String' }
    } satisfies JsonModelRule]))
  }
} } } satisfies JsonModelSchema;

interface ClientCapabilitiesOptions {
  embyClient?: boolean;
}

export function bindClientCapabilitiesDto(body: unknown, source?: string | null, { embyClient = false }: ClientCapabilitiesOptions = {}) {
  return bindJsonModel(body, { schema: embyClient ? embySchema : schema, root, source });
}

export function validateClientCapabilitiesDto(body: unknown, source?: string | null, options?: ClientCapabilitiesOptions) {
  try {
    const result = bindClientCapabilitiesDto(body, source, options);
    if (result != null) return result;
    const error = new BindingError('capabilities', 'The capabilities field is required.');
    throw error;
  } catch (error) {
    if (!(error instanceof BindingError) || error.errors.capabilities) throw error;
    error.errors = { capabilities: ['The capabilities field is required.'], ...error.errors };
    throw error;
  }
}
