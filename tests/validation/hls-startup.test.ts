import assert from 'node:assert/strict';
import test from 'node:test';
import { resolvedInitialWait, type MediaSample } from '../web/fixtures/hls-startup.mts';

test('HLS recovery requires a single initial wait and continuous progress on the same element', () => {
  const report = { start: 1200, raised: 1529, length: 6.021, resolved: 1630 };
  const events: MediaSample[] = ['loadstart', 'play', 'waiting', 'loadedmetadata', 'loadeddata', 'canplay', 'playing', 'timeupdate']
    .map((event, index) => ({
      event, id: 1, kind: 'video', ms: [1126, 1198, 1199, 1525, 1533, 1533, 1533, 1776][index],
      time: index === 7 ? 0.163 : 0, ready: index < 3 ? 0 : index === 3 ? 1 : 4, paused: !index, seeking: false,
      buffer: index < 3 ? [] : [[0, 6.021]], frames: index < 4 ? 0 : index === 7 ? 7 : 4, dropped: 0,
    }));
  assert.ok(resolvedInitialWait(events, report));
  assert.ok(resolvedInitialWait(events.map(entry => ({ ...entry, kind: 'audio', frames: undefined })), report));
  const change = (index: number, patch: Partial<MediaSample>) => events.map((entry, i) => i === index ? { ...entry, ...patch } : entry);
  for (const invalid of [
    change(2, { time: 1 }), change(2, { seeking: true }), change(2, { ms: 1210 }), change(3, { ready: 4 }),
    change(4, { buffer: [[0.001, 6.021]] }), change(5, { paused: true }), change(6, { dropped: 1 }),
    change(7, { id: 2 }), change(7, { frames: 4 }), change(7, { time: 0 }), change(7, { ms: 2100 }),
    change(7, { error: 3 }), change(7, { buffer: [[0, 0.1], [0.2, 6.021]] }),
    events.slice(0, 7), [...events, { ...events[2], ms: 2000, time: 0.5 }],
  ]) assert.equal(resolvedInitialWait(invalid, report), false);
  for (const patch of [{ raised: 1520 }, { raised: 1535 }, { resolved: undefined }, { resolved: 1780 },
    { resolved: 1410 }, { length: 0 }, { start: NaN }]) {
    assert.equal(resolvedInitialWait(events, { ...report, ...patch }), false);
  }
});
