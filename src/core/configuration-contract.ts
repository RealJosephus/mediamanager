export type ConfigurationValues = Record<string, unknown>;

export interface NativeEncodingConfiguration extends ConfigurationValues {
  EncodingThreadCount: number;
  EncoderAppPath?: string | null;
  EncoderAppPathDisplay?: string | null;
  HardwareAccelerationType?: string | null;
  VaapiDevice?: string | null;
  TranscodingTempPath?: string | null;
  FallbackFontPath: string | null;
  EnableFallbackFont: boolean;
  EnableSubtitleExtraction?: boolean;
  SubtitleExtractionTimeoutMinutes: number;
}

export interface XbmcMetadataConfiguration extends ConfigurationValues {
  ReleaseDateFormat?: string | null;
}

export interface ConfigurationEnumMember {
  readonly name: string;
  readonly xml: string;
  readonly value: number | string | bigint;
}

export interface ConfigurationType {
  readonly kind: string;
  readonly name?: string;
  readonly single?: boolean;
  readonly signed?: boolean;
  readonly bits?: number;
  readonly nullable?: boolean;
  readonly flags?: boolean;
  readonly reference?: string;
  readonly element?: string;
  readonly item?: ConfigurationType;
  readonly nullableItem?: boolean;
  readonly members?: readonly ConfigurationEnumMember[];
}

export interface ConfigurationField {
  readonly type: ConfigurationType;
  readonly element: string;
  readonly nullable?: boolean;
  readonly defaultValue?: unknown;
}

export interface ConfigurationDefinition {
  readonly xmlType: string;
  readonly fields: Readonly<Record<string, ConfigurationField>>;
  readonly order: readonly string[];
  readonly defaults: Readonly<ConfigurationValues>;
}

export interface ConfigurationRoot {
  readonly type: ConfigurationType & { reference: string };
  readonly element: string;
  readonly defaults: Readonly<ConfigurationValues>;
}

export interface ConfigurationModel {
  readonly roots: Readonly<Record<string, ConfigurationRoot>>;
  readonly definitions: Readonly<Record<string, ConfigurationDefinition>>;
  readonly hostDefaults?: Readonly<Record<string, Readonly<ConfigurationValues>>>;
}
