import { readFileSync } from 'node:fs';
import path from 'node:path';

const windowsTimeZoneApi = process.platform === 'win32' ? (await import('koffi')).default : undefined;

type Offset = { minutes: number; daylight: boolean };
type Zone = (milliseconds: number, wallTime?: boolean) => Offset;
const minute = 60_000, day = 86_400_000;
const standard = (minutes: number): Offset => ({ minutes, daylight: false });
const utc: Zone = () => standard(0);

function civilDate(year: number, month: number, date: number) {
  const result = new Date(0);
  result.setUTCFullYear(year, month - 1, date);
  return result.valueOf();
}

function weekdayInMonth(year: number, month: number, week: number, weekday: number) {
  const first = civilDate(year, month, 1);
  const occurrence = first + ((weekday - new Date(first).getUTCDay() + 7) % 7 + (week - 1) * 7) * day;
  return occurrence >= civilDate(year, month + 1, 1) ? occurrence - 7 * day : occurrence;
}

function recurringZone(offsetAt: (instant: number) => Offset): Zone {
  return (time, wallTime) => {
    if (!wallTime) return offsetAt(time);
    const before = offsetAt(time - 2 * day), after = offsetAt(time + 2 * day);
    if (before.minutes === after.minutes) return before;
    const choices = [before, after];
    const valid = choices.filter(offset => offsetAt(time - offset.minutes * minute).minutes === offset.minutes);
    const offsets = valid.length ? valid : choices;
    return offsets.find(offset => !offset.daylight) ?? offsets[offsets.length - 1];
  };
}

function seasonal(instant: number, start: number, end: number, winter: Offset, summer: Offset) {
  const active = start <= end ? instant >= start && instant < end : instant >= start || instant < end;
  return active ? summer : winter;
}

function clockSeconds(text: string) {
  const [hours, minutes = 0, seconds = 0] = text.replace(/^[+-]/u, '').split(':').map(Number);
  return (hours * 3600 + minutes * 60 + seconds) * (text.startsWith('-') ? -1 : 1);
}

// TZif files can end with a POSIX rule for years after the last stored transition.
function posixTransition(text: string) {
  const [date, clock = '2'] = text.split('/');
  const recurring = /^M(\d+)\.(\d+)\.(\d+)$/u.exec(date);
  const ordinal = /^(J?)(\d+)$/u.exec(date);
  const time = /^([+-]?\d+(?::\d+(?::\d+)?)?)([wsugz]?)$/u.exec(clock);
  if ((!recurring && !ordinal) || !time) throw new RangeError('Invalid time zone transition');
  return (year: number, winter: Offset, previous: Offset) => {
    let start: number;
    if (recurring) start = weekdayInMonth(year, Number(recurring[1]), Number(recurring[2]), Number(recurring[3]));
    else {
      const number = Number(ordinal![2]);
      const leap = civilDate(year, 3, 1) - civilDate(year, 2, 1) === 29 * day;
      const index = ordinal![1] ? number - 1 + Number(leap && number >= 60) : number;
      start = civilDate(year, 1, 1) + index * day;
    }
    const offset = time[2] === 's' ? winter.minutes : /^[ugz]$/u.test(time[2]) ? 0 : previous.minutes;
    return start + clockSeconds(time[1]) * 1000 - offset * minute;
  };
}

function posixZone(text: string): Zone | undefined {
  const format = /^(?:<[^>]+>|[A-Za-z]+)([+-]?\d+(?::\d+(?::\d+)?)?)(?:(?:<[^>]+>|[A-Za-z]+)([+-]?\d+(?::\d+(?::\d+)?)?)?,([^,]+),([^,]+))?$/u.exec(text);
  if (!format) return;
  const winter = standard(Math.trunc(-clockSeconds(format[1]) / 60));
  if (!format[3]) return () => winter;
  const summer = { minutes: format[2] ? Math.trunc(-clockSeconds(format[2]) / 60) : winter.minutes + 60, daylight: true };
  const starts = posixTransition(format[3]), ends = posixTransition(format[4]);
  return recurringZone(instant => {
    const year = new Date(instant + winter.minutes * minute).getUTCFullYear();
    return seasonal(instant, starts(year, winter, winter), ends(year, winter, summer), winter, summer);
  });
}

function tzFile(bytes: Buffer): Zone {
  function header(at: number, width: number) {
    if (bytes.toString('ascii', at, at + 4) !== 'TZif') throw new RangeError('Invalid time zone file');
    const [ut, std, leaps, times, types, names] = Array.from({ length: 6 }, (_, index) => bytes.readUInt32BE(at + 20 + index * 4));
    const transitions = at + 44, indexes = transitions + width * times, offsets = indexes + times;
    const end = offsets + types * 6 + names + leaps * (width + 4) + std + ut;
    if (end > bytes.length || !types || types > 256) throw new RangeError('Invalid time zone data');
    return { width, times, types, transitions, indexes, offsets, end };
  }
  const first = header(0, 4);
  const block = bytes[4] === 0 ? first : header(first.end, 8);
  const rules = Array.from({ length: block.types }, (_, i) => ({
    seconds: bytes.readInt32BE(block.offsets + i * 6), daylight: bytes[block.offsets + i * 6 + 4] !== 0,
  }));
  const transitions = Array.from({ length: block.times }, (_, i) => {
    const at = block.transitions + i * block.width;
    return block.width === 4 ? bytes.readInt32BE(at) : Number(bytes.readBigInt64BE(at));
  });
  const ruleAt = (index: number) => rules[bytes[block.indexes + index]];
  const now = Date.now() / 1000;
  let baseSeconds = 0;
  if (transitions.length) {
    for (let i = 0; i < transitions.length && transitions[i] <= now; i++) {
      const rule = ruleAt(i);
      if (!rule.daylight) baseSeconds = rule.seconds;
    }
  } else for (const rule of rules) if (!rule.daylight) baseSeconds = rule.seconds;
  const base = Math.trunc(baseSeconds / 60);
  if (!transitions.length) return () => standard(base);
  const offsets = rules.map(rule => {
    const delta = rule.seconds - base * 60;
    // Fractional-minute adjustments use TimeSpan's hour and minute components.
    const minutes = base + (delta % 60 ? Math.trunc((delta % 86400) / 60) : delta / 60);
    return { minutes: Math.max(-840, Math.min(840, minutes)), daylight: rule.daylight };
  });
  const early = offsets.find(offset => !offset.daylight) ?? offsets[0];
  const offsetBefore = (index: number) => index ? offsets[bytes[block.indexes + index - 1]] : early;
  const future = posixZone(bytes.toString('ascii', block.end).trim());
  return (time, wallTime) => {
    const boundary = (index: number) => transitions[index] * 1000 + (wallTime ? offsetBefore(index).minutes * minute : 0);
    if (future && time >= boundary(transitions.length - 1)) return future(time, wallTime);
    let left = 0, right = transitions.length;
    while (left < right) {
      const middle = Math.floor((left + right) / 2);
      if (boundary(middle) <= time) left = middle + 1;
      else right = middle;
    }
    const offset = offsetBefore(left);
    if (!wallTime || !offset.daylight) return offset;
    const daylightDelta = Math.max(0, offset.minutes - base) * minute;
    const start = left ? boundary(left - 1) : -Infinity;
    const end = left < transitions.length ? boundary(left) : Infinity;
    return time >= start + daylightDelta && time < end - daylightDelta ? offset : standard(base);
  };
}

function windowsZone(koffi: NonNullable<typeof windowsTimeZoneApi>): Zone {
  const kernel = koffi.load('kernel32.dll'), registry = koffi.load('advapi32.dll');
  const local: (data: Buffer) => number = kernel.func('uint32_t __stdcall GetDynamicTimeZoneInformation(void *data)');
  const effective: (data: Buffer, first: Buffer, last: Buffer) => number =
    registry.func('uint32_t __stdcall GetDynamicTimeZoneInformationEffectiveYears(void *data, void *first, void *last)');
  const forYear: (year: number, data: Buffer, result: Buffer) => number =
    kernel.func('int __stdcall GetTimeZoneInformationForYear(uint16_t year, void *data, void *result)');
  const dynamic = Buffer.alloc(432); // DYNAMIC_TIME_ZONE_INFORMATION begins with TIME_ZONE_INFORMATION.
  if (local(dynamic) === 0xffffffff) return utc;
  const base = standard(-dynamic.readInt32LE(0));
  if (dynamic[428]) return () => base;
  const first = Buffer.alloc(4), last = Buffer.alloc(4);
  const yearly = effective(dynamic, first, last) === 0;
  const rules = new Map<number, Buffer>();
  const transition = (rule: Buffer, at: number, year: number) => {
    const field = (index: number) => rule.readUInt16LE(at + index * 2);
    const date = field(0) ? civilDate(year, field(1), field(3)) : weekdayInMonth(year, field(1), field(3), field(2));
    return date + ((field(4) * 60 + field(5)) * 60 + field(6)) * 1000 + field(7);
  };
  return recurringZone(instant => {
    const year = new Date(instant + base.minutes * minute).getUTCFullYear();
    const key = yearly ? Math.max(first.readUInt32LE(), Math.min(last.readUInt32LE(), year)) : 0;
    let rule = rules.get(key);
    if (!rule) {
      rule = Buffer.alloc(172);
      if (!yearly || !forYear(key, dynamic, rule)) rule = dynamic;
      rules.set(key, rule);
    }
    const winter = standard(-rule.readInt32LE(0));
    if (!rule.readUInt16LE(70) || !rule.readUInt16LE(154)) return winter;
    const summer = { minutes: winter.minutes - rule.readInt32LE(168), daylight: true };
    const start = transition(rule, 152, year) - winter.minutes * minute;
    const end = transition(rule, 68, year) - summer.minutes * minute;
    return seasonal(instant, start, end, winter, summer);
  });
}

let cached: { key: string; zone: Zone } | undefined;
function localZone(): Zone {
  const name = process.env.TZ?.replace(/^:/u, '');
  const directory = process.env.TZDIR || '/usr/share/zoneinfo';
  const key = process.platform === 'win32' ? 'win32' : name === undefined ? '/etc/localtime' : path.resolve(directory, name);
  if (cached?.key === key) return cached.zone;
  let zone = utc;
  if (windowsTimeZoneApi) zone = windowsZone(windowsTimeZoneApi);
  else if (name !== '') {
    try { zone = tzFile(readFileSync(key)); }
    catch (error) {
      // Like the native local zone, an unavailable or invalid TZ file resolves to UTC.
      if (!(error instanceof RangeError) && !(error instanceof Error && 'code' in error)) throw error;
    }
  }
  cached = { key, zone };
  return zone;
}

export function localOffsetMinutes(instant: number) {
  return localZone()(instant).minutes;
}

export function wallOffsetMinutes(wallTime: number) {
  return localZone()(wallTime, true).minutes;
}
