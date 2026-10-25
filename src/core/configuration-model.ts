import recordedModel from './resources/configuration-model.json' with { type: 'json' };
import type { ConfigurationModel } from './configuration-contract.js';

// The recorded XML schema is a sealed historical input. The current server
// model adds a persisted setting that is internal to the configuration manager.
const recorded = structuredClone(recordedModel);
const server = recorded.definitions.ServerConfiguration;
Object.assign(server.fields, {
  EnableObsoleteEndpoints: {
    type: { kind: 'boolean' }, element: 'EnableObsoleteEndpoints', nullable: false, defaultValue: null,
  },
});
server.order.push('EnableObsoleteEndpoints');
Object.assign(server.defaults, { EnableObsoleteEndpoints: true });
Object.assign(recorded.roots.server.defaults, { EnableObsoleteEndpoints: true });

const model: ConfigurationModel = recorded;
export default model;
