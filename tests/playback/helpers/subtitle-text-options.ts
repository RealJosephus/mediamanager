export interface SubtitleTextOptions {
  prefix: string;
  scenarios: {
    schemaVersion: number;
    sources: ReadonlyArray<{ name: string; format: string; text?: string; base64?: string }>;
    conversions: ReadonlyArray<{ name: string; source: string; format: string; start: string; end: string; copy: boolean }>;
  };
  fixtureFiles?: readonly URL[];
  generatedBodyProjection?: (text: string, format: string, writer: 'native' | 'node') => unknown;
  readGeneratedBody?: (text: string, format: string) => string | undefined;
}
