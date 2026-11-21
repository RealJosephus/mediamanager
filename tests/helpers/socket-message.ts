import assert from 'node:assert/strict';
import { parseLosslessJson, type LosslessJsonObject } from '../../src/core/json.js';

export function parseSocketMessage(text: string): LosslessJsonObject {
  const value = parseLosslessJson(text);
  assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value));
  assert.equal(typeof value.MessageType, 'string', 'Expected a WebSocket message type');
  return value;
}
