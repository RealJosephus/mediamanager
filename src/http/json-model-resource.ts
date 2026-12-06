import type { JsonModelDefinition, JsonModelObjectRule, JsonModelRule, JsonModelSchema } from './json-model-binding.js';

export interface JsonRuleResource {
  type: string;
  clrType: string;
  nullable: boolean;
  reference?: string;
  item?: JsonRuleResource;
  key?: JsonRuleResource;
  values?: Readonly<Record<string, number>>;
}

type DefinitionsResource = Readonly<Record<string, Omit<JsonModelDefinition, 'fields'> & {
  fields: Readonly<Record<string, JsonRuleResource>>;
}>>;

function isResourceRule(rule: JsonRuleResource): rule is JsonRuleResource & JsonModelRule {
  switch (rule.type) {
    case 'object': return rule.reference !== undefined;
    case 'enum': return rule.values !== undefined;
    case 'array': return rule.item !== undefined && isResourceRule(rule.item);
    case 'dictionary': return rule.item !== undefined && isResourceRule(rule.item) && (rule.key === undefined || isResourceRule(rule.key));
    case 'string': case 'boolean': case 'datetime': case 'integer': case 'long': case 'double': case 'float': case 'guid':
      return true;
    default: return false;
  }
}

function areResourceDefinitions(definitions: DefinitionsResource): definitions is DefinitionsResource & JsonModelSchema['definitions'] {
  return Object.values(definitions).every(definition => Object.values(definition.fields).every(isResourceRule));
}

export function isJsonModelObjectRule(rule: JsonRuleResource | JsonModelRule | undefined): rule is JsonModelObjectRule {
  return rule?.type === 'object' && 'reference' in rule && typeof rule.reference === 'string'
    && !('read' in rule) && !('nullAsDefault' in rule);
}

// JSON imports widen the rule discriminants to strings. Check the rules once
// when loading a bundled model schema.
export function readJsonModelResource(definitions: DefinitionsResource, root: JsonRuleResource) {
  if (!isJsonModelObjectRule(root) || !areResourceDefinitions(definitions)) throw new TypeError('Invalid bundled JSON model schema.');
  return { definitions, root };
}
