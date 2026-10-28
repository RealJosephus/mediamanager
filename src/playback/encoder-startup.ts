interface EncoderStartupOptions<Value> {
  args?: readonly string[];
  environment?: Readonly<Record<string, Value>>;
}

export function readMediaEncoderStartupOptions<Value = string | undefined>({ args = [], environment = {} }: EncoderStartupOptions<Value> = {}) {
  const values = new Map<string, Value>();
  for (const [key, value] of Object.entries(environment)) {
    if (key.slice(0, 9).toLowerCase() === 'jellyfin_') values.set(key.slice(9).replaceAll('__', ':').toLowerCase(), value);
  }
  let startupFFmpegPath = values.get('ffmpeg') ?? '';
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--ffmpeg') {
      if (index + 1 === args.length || args[index + 1].startsWith('--')) throw new TypeError('The --ffmpeg option requires a value.');
      startupFFmpegPath = args[++index];
    } else if (args[index].startsWith('--ffmpeg=')) startupFFmpegPath = args[index].slice(9);
  }
  const raw = values.get('ffmpeg:novalidation');
  let skipValidation = false;
  if (raw !== undefined) {
    if (typeof raw !== 'string' || !/^(?:true|false)$/iu.test(raw.trim())) throw new TypeError('FFmpeg:novalidation must be true or false.');
    skipValidation = raw.trim().toLowerCase() === 'true';
  }
  return { startupFFmpegPath, skipValidation };
}
