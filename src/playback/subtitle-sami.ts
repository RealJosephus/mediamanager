import { EOL } from 'node:os';
import { XMLParser } from 'fast-xml-parser';
import { failureProperty } from '../core/operation-failure.js';
import type { SubtitleCue } from './subtitle-contracts.js';

const entities = new XMLParser({ parseTagValue: false, trimValues: false, processEntities: true, htmlEntities: true });
entities.addEntity('alpha', '\u03B1');
entities.addEntity('rarr', '\u2192');
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function decodeText(value: string) {
  // Decode dialogue, preserving entity spelling inside formatting attributes.
  const plain = (part: string) => String(failureProperty(
    entities.parse('<text>' + part.replaceAll('<', '&lt;').replaceAll('>', '&gt;') + '</text>'), 'text') ?? '');
  if (!value.includes('<') || !value.includes('>')) return plain(value);
  // The public SAMI reader limits formatted text before decoding its entities.
  return value.slice(0, 999).split(/(<(?:font|div|i|b|s)[^>]*>|<\/[^>]*>)/gu)
    .map((part, index) => index % 2 ? part : plain(part)).join('');
}

function samiText(value: string) {
  // A source paragraph is discarded before the following translated paragraph.
  const source = /<[pP]\b[^<>]*\bID=(?:"Source"|Source)[^<>]*>/u.exec(value);
  if (source) {
    const boundary = /<\/?[pP]>/gu;
    boundary.lastIndex = source.index + source[0].length;
    const end = boundary.exec(value);
    if (end) value = value.slice(0, source.index) + value.slice(end.index);
  }
  value = value.replace(/\r\n|\r|\n/gu, ' ').trimEnd()
    .replace(/<br {0,2}\/?>/giu, EOL).replace(/ {2,}/gu, ' ')
    .replace(/<\/(?:BODY|SAMI|body|sami)>/gu, '').trimEnd();
  const firstEnd = value.indexOf('>'), syncEnd = value.search(/<\/sync>/iu);
  if (firstEnd > 0 && (syncEnd < 0 || firstEnd < syncEnd)) value = value.slice(firstEnd + 1);
  value = value.trimEnd().replace(/<\/sync>$/iu, '').trimEnd().replace(/<\/p>$/iu, '').trimEnd()
    .replaceAll('&nbsp;', ' ').replaceAll('&NBSP;', ' ')
    .replace(/<\/(?:p|sync|body)>/gu, '');
  if (value.includes('<font color=') && !value.includes('</font>')) value += '</font>';
  if (value.startsWith('<FONT COLOR=') && !value.includes('</font>') && !value.includes('</FONT>')) value += '</FONT>';
  // Numeric NBSP references become ordinary spaces after dialogue whitespace
  // processing, so their distinct spacing remains visible in the public text.
  return decodeText(value).replace(/ {2,}/gu, ' ').replace(/ *(\r\n|\r|\n) */gu, '$1').trim()
    .replaceAll('\u00A0', ' ').replace(/\r\n|\r|\n/gu, EOL);
}

function finalCueDuration(text: string) {
  const visible = text.replace(/<\/?(?:[ibu]\/?|font\b[^<>]*)>/giu, '');
  let count = 0;
  for (const { segment } of graphemes.segment(visible)) {
    // A CRLF line break contributes one duration unit in the public SAMI reader.
    if (segment === '\r\n' || !/^[\p{Cc}\u200B\uFEFF\u200E\u200F\u202A-\u202E]$/u.test(segment)) count++;
    if (count === 125) return 80000000n;
  }
  let milliseconds = count / 15 * 1000;
  if (milliseconds < 1400) milliseconds *= 1.2;
  else if (milliseconds < 1680) milliseconds = 1680;
  else if (milliseconds > 2900) milliseconds = Math.max(2900, milliseconds * 0.96);
  return BigInt(Math.trunc(Math.min(8000, Math.max(1000, milliseconds)) * 10000));
}

/** Read SAMI synchronization blocks into subtitle cue values. */
export function readSamiCues(text: string): SubtitleCue[] {
  text = text.replaceAll('<SYNC Start= "', '<SYNC Start="').replaceAll('<SYNC Start = "', '<SYNC Start="')
    .replaceAll('<SYNC Start ="', '<SYNC Start="').replaceAll('<SYNC  Start="', '<SYNC Start="');
  const markerStart = text.includes('<sync encrypted="true" start=')
    ? /^<sync (?:encrypted="true" )?start=["']?(\d+)/iu
    : /^<sync start=["']?(\d+)/iu;
  const cues: SubtitleCue[] = [];
  let previous: { start: bigint; content: number } | undefined;
  const finish = (offset: number, end?: bigint) => {
    if (!previous) return;
    const value = samiText(text.slice(previous.content, offset));
    if (!value) return;
    cues.push({ Id: String(cues.length + 1), Text: value,
      StartPositionTicks: previous.start, EndPositionTicks: end ?? previous.start + finalCueDuration(value) });
  };
  for (const tag of text.matchAll(/<sync [^<>]*>/giu)) {
    const match = markerStart.exec(tag[0]);
    if (!match) continue;
    const digits = match[1].replace(/^0+/u, '') || '0';
    if (digits.length > 19) continue;
    const start = BigInt(digits) * 10000n;
    if (start > 9223372036854775807n) continue;
    finish(tag.index, start);
    previous = { start, content: tag.index + tag[0].length };
  }
  finish(text.length);
  return cues;
}
