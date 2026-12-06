import { tableDefinition } from '../../../../src/database/model.js';
import { projectProblemTrace } from '../../../helpers/http-body-projection.ts';

export const preferenceTables = ['DisplayPreferences', 'ItemDisplayPreferences', 'CustomItemDisplayPreferences', 'HomeSection'];
export function normalizePreferenceState(state: Record<string, Array<Record<string, string>>>) {
  return Object.fromEntries(preferenceTables.map(table => [table, state[table].map((row) => Object.fromEntries(
    tableDefinition(table).columns.map(column => {
      const value = row[column.name];
      if (value != null && column.clrType === 'bool') return [column.name, Boolean(value)] as const;
      if (value != null && column.clrType === 'Guid') return [column.name, value.toUpperCase()] as const;
      return [column.name, value] as const;
    })
  ))] as const));
}
export function projectPreferenceObservation(row: { name: unknown; before: Record<string, Array<Record<string, string>>>; after: Record<string, Array<Record<string, string>>>; observations: Array<{ json: unknown; status: unknown; contentType: unknown; allow: string; body: unknown; state: Record<string, Array<Record<string, string>>> }> }) {
  return { name: row.name, before: normalizePreferenceState(row.before), after: normalizePreferenceState(row.after),
    observations: row.observations.map((observation) => {
      const json = projectProblemTrace(observation.json && structuredClone(observation.json), observation.status);
      return { status: observation.status, contentType: observation.contentType,
        allow: observation.allow.split(',').map((value) => value.trim()).filter(Boolean).sort(),
        ...(json == null ? { body: observation.body } : { json }), state: normalizePreferenceState(observation.state) };
    }) };
}
