import { projectStartupObservation as projectState, type StartupObservation, type StartupSample } from './fixtures/startup/observations.mts';
import { parseLosslessJson } from '../../src/core/json.js';
import { projectProblemTrace } from '../helpers/http-body-projection.ts';
import { fixtureField, fixtureObject } from '../helpers/required-fixture.ts';

export { startupTables, type StartupObservation, type StartupState } from './fixtures/startup/observations.mts';

export async function projectStartupObservation(row: StartupObservation, sample: StartupSample, environmentUserName: string) {
  const observations = row.observations.map(observation => ({ ...observation,
    json: observation.json != null && typeof observation.body === 'string'
      ? parseLosslessJson(observation.body) : observation.json }));
  const projected = await projectState({ ...row, observations }, sample, environmentUserName);
  return { ...projected, observations: projected.observations.map((value, index) => {
    const observation = observations[index];
    let body = observation.json == null ? observation.body : projectProblemTrace(observation.json, observation.status);
    // The state projector already verified the initial OS user and response.
    // Reuse only its declared root Name binding, with the raw rest of the DTO.
    if (observation.status === 200 && fixtureField(value.body, 'Name') === '$environment-user') {
      body = { ...fixtureObject(body), Name: '$environment-user' };
    }
    return { ...value, body };
  }) };
}
