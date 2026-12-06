import { isJsonObject, projectResetObservation as projectState, type ResetObservation } from './fixtures/password-reset-http-current/observations.mts';
import { parseLosslessJson } from '../../src/core/json.js';
import { projectProblemTrace } from '../helpers/http-body-projection.ts';
import { fixtureObject } from '../helpers/required-fixture.ts';

export { allowedMethods, normalizeSnapshot, type ResetObservation } from './fixtures/password-reset-http-current/observations.mts';

export async function projectResetObservation(row: ResetObservation) {
  const observations = row.observations.map(observation => ({ ...observation,
    json: (observation.hasJson ?? observation.json !== null) && typeof observation.body === 'string'
      ? parseLosslessJson(observation.body) : observation.json }));
  const projected = await projectState({ ...row, observations: observations.map(observation => {
    if (!isJsonObject(observation.json)) return observation;
    // Hash, snapshot and PIN-file proofs keep their original inputs. The old
    // public trace rule is superseded by the actual HTTP role below.
    const { traceId: _trace, ...json } = observation.json;
    if (observation.status !== 200 && json.Action === 'PinCode') delete json.Action;
    return { ...observation, json };
  }) });
  return { ...projected, observations: projected.observations.map((value, index) => {
    const observation = observations[index], hasJson = observation.hasJson ?? observation.json !== null;
    let body = hasJson ? projectProblemTrace(observation.json, observation.status) : observation.body;
    if (observation.status === 200 && isJsonObject(body) && body.Action === 'PinCode') {
      const pin = fixtureObject(value.body);
      body = { ...body, PinFile: pin.PinFile, PinExpirationDate: pin.PinExpirationDate };
    }
    return { ...value, body };
  }) };
}
