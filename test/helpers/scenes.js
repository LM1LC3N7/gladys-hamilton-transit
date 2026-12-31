// -----------------------------------------------------------------------------
// The "departure approaching" events, as the scenes of Gladys take them.
// -----------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { SCENE_TRIGGERS } from '../../src/scenes/triggers.js';

/** An event as "live:5"; those of the first trigger as "old:5". */
export const markOf = (key, { tracking, threshold }) =>
  `${key === SCENE_TRIGGERS.DEPARTURE_APPROACHING ? 'old' : tracking}:${threshold}`;

/**
 * The marks of the trigger with its choice of departures, sorted. The first
 * trigger, which the scenes made before that choice hold, always fires with
 * "live": checked here, for every read of every test.
 * @param {string[]} marks
 */
export function chosen(marks) {
  const of = (kind) => marks.filter((mark) => mark.startsWith(`${kind}:`)).sort();
  assert.deepEqual(
    of('old').map((mark) => mark.replace('old', 'live')),
    of('live'),
  );
  return marks.filter((mark) => !mark.startsWith('old:')).sort();
}

/** `isWildcardFilter` of the core: an empty field compares nothing. */
const isWildcard = (value) =>
  value === undefined ||
  value === null ||
  value === '' ||
  (Array.isArray(value) && value.length === 0);

/**
 * Whether an event starts a scene, by the rule of the core
 * (server/lib/scene/scene.triggers.js, `matchExternalIntegrationSceneEvent`):
 * only the fields stored in the scene are compared, so one the integration added
 * later matches everything.
 * @param {{ key: string, fields: Record<string, unknown> }} trigger as stored in the scene
 * @param {{ key: string, data: Record<string, unknown> }} event
 */
export function starts(trigger, event) {
  if (event.key !== trigger.key) return false;
  return Object.keys(trigger.fields).every((field) => {
    const expected = trigger.fields[field];
    const actual = event.data[field];
    if (actual === undefined || isWildcard(expected)) return true;
    if (actual === null) return false;
    return Array.isArray(expected) ? expected.includes(actual) : actual === expected;
  });
}
