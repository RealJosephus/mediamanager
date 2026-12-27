import assert from 'node:assert/strict';
import { EOL } from 'node:os';
import test, { type TestContext } from 'node:test';
import { parseInvariantDate, parseLegacyPlayedDateValue } from '../../src/core/invariant-date-parse.js';
import { clrWhitespaceCharacters } from '../../src/metadata/whitespace.js';
import { readSamiCues } from '../../src/playback/subtitle-sami.js';

function measure<T>(t: TestContext, scenario: string, input: string, parse: (text: string) => T) {
  const bytes = Buffer.byteLength(input, 'utf8');
  const cpu = process.cpuUsage(), start = performance.now();
  const result = parse(input);
  const elapsedMs = performance.now() - start, { user, system } = process.cpuUsage(cpu);
  t.diagnostic(JSON.stringify({ scenario, platform: process.platform, node: process.version, bytes,
    elapsedMs, cpuMicros: user + system, result: Array.isArray(result) ? result.length : result === undefined ? 'omitted' : result }));
  return result;
}

test('long SAMI input retains every timestamp, entity, line break and end boundary', t => {
  const count = 7200;
  const dialogue = 'The evening train &amp; the last ferry<br>Arrival at platform twenty-seven.';
  const lines = Array.from({ length: count }, (_, index) =>
    '<SYNC Start="' + (index * 1500) + '"><P Class=ENCC>' + index + ' ' + dialogue + '</P>');
  const document = ['<SAMI>', '<BODY>', ...lines, '<SYNC Start="' + count * 1500 + '"><P>&nbsp;', '</BODY>', '</SAMI>'].join('\r\n');
  const cues = measure(t, 'sami-timed', document, readSamiCues);
  assert.equal(cues.length, count);
  for (const [index, cue] of cues.entries()) {
    assert.equal(cue.Id, String(index + 1));
    assert.equal(cue.StartPositionTicks, BigInt(index) * 15000000n);
    assert.equal(cue.EndPositionTicks, BigInt(index + 1) * 15000000n);
    assert.equal(cue.Text, index + ' The evening train & the last ferry' + EOL + 'Arrival at platform twenty-seven.');
  }
});

test('long unmarked SAMI input stays empty and a late first timestamp begins a clean cue', t => {
  const prefix = '<SAMI><BODY>\r\n' + '<P Class=ENCC>Untimed text &amp; a line break<br>more text</P>\r\n'.repeat(16384);
  const end = '</BODY></SAMI>';
  assert.deepEqual(measure(t, 'sami-untimed', prefix + end, readSamiCues), []);
  const last = '<SYNC Start=3500><P>Last line</P><SYNC Start=5300><P>&nbsp;';
  assert.deepEqual(measure(t, 'sami-late-marker', prefix + last + end, readSamiCues), [
    { Id: '1', Text: 'Last line', StartPositionTicks: 35000000n, EndPositionTicks: 53000000n },
  ]);
});

test('long date inputs distinguish omitted values from invalid text without losing precision at the parser boundary', t => {
  const iso = '2026-09-26T12:34:56.1234567Z';
  const boundary = iso.padEnd(512, '\u2009');
  assert.equal(parseInvariantDate(boundary), iso);
  assert.equal(parseLegacyPlayedDateValue(boundary), iso);
  assert.equal(parseLegacyPlayedDateValue(boundary + ' '), null);
  const blank = clrWhitespaceCharacters.repeat(32768);
  assert.equal(measure(t, 'date-blank', blank, parseLegacyPlayedDateValue), undefined);
  assert.equal(measure(t, 'date-bom', blank + '\uFEFF', parseLegacyPlayedDateValue), null);
  const date = '2026-09-26' + blank + '12:34:56Z';
  assert.equal(measure(t, 'date-legacy', date, parseLegacyPlayedDateValue), null);
  assert.equal(measure(t, 'date-invariant', date, parseInvariantDate), null);
});
