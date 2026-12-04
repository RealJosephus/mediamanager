import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import inputs from '../../tests/sessions/fixtures/runtime-date-inputs.json' with { type: 'json' };
import { jsonDateTimeUtcTicks, parseJsonDateTime } from '../../src/http/json-date-time.js';

const zones = [
  ['Asia/Taipei', 'Taipei Standard Time'],
  ['Asia/Shanghai', 'China Standard Time'],
  ['America/New_York', 'Eastern Standard Time'],
  ['Europe/Berlin', 'W. Europe Standard Time'],
  ['Australia/Lord_Howe', 'Lord Howe Standard Time'],
  ['Europe/Dublin', 'GMT Standard Time'],
  ['Africa/Casablanca', 'Morocco Standard Time'],
  ['Pacific/Apia', 'Samoa Standard Time'],
  ['UTC', 'UTC'],
] as const;

interface NativeDateRecording {
  runtime: string;
  zone: string;
  rows: { input: string; ticks: string; kind: string; utc: string }[];
}

const [assembly, expectedZone] = process.argv.slice(2);
assert.ok(assembly, 'Pass the compiled TimeZoneOracle.dll.');
if (expectedZone) {
  const native: NativeDateRecording = JSON.parse(execFileSync('dotnet', [assembly], {
    input: JSON.stringify(inputs), encoding: 'utf8',
  }));
  assert.equal(native.zone, expectedZone);
  assert.deepEqual(native.rows.map(row => row.input), inputs);
  for (const { input, ...expected } of native.rows) {
    const value = parseJsonDateTime(input);
    assert.deepEqual({ ticks: String(value.ticks), kind: value.kind, utc: String(jsonDateTimeUtcTicks(value)) },
      expected, `${native.zone} ${input}`);
  }
  console.log(`${native.zone}: ${native.rows.length} dates match .NET ${native.runtime}.`);
} else {
  assert.equal(new Set(inputs).size, inputs.length);
  const windows = process.platform === 'win32';
  const original = windows ? execFileSync('tzutil', ['/g'], { encoding: 'utf8' }).trim() : undefined;
  try {
    for (const [iana, windowsId] of zones) {
      if (windows) execFileSync('tzutil', ['/s', windowsId]);
      // Both runtimes must initialize after the system zone has changed.
      execFileSync(process.execPath, [fileURLToPath(import.meta.url), assembly, windows ? windowsId : iana],
        { env: { ...process.env, TZ: iana }, stdio: 'inherit' });
    }
  } finally {
    if (original) execFileSync('tzutil', ['/s', original]);
  }
}
