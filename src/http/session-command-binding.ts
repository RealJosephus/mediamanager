import { BindingError } from './binding.js';
import { bindJsonModel, type JsonModelSchema, type JsonModelObjectRule } from './json-model-binding.js';
import { generalCommands } from '../sessions/binding.js';

const enumValues = (names: readonly string[]) => Object.fromEntries(names.map((name, index) => [name, index]));
const emptyGuid = '00000000000000000000000000000000';
const schema = {
  definitions: {
    GeneralCommand: {
      defaults: { Name: 'MoveUp', ControllingUserId: emptyGuid, Arguments: new Map<string, string | null>() },
      fields: {
        Name: { type: 'enum', clrType: 'MediaBrowser.Model.Session.GeneralCommandType', values: enumValues(generalCommands) },
        ControllingUserId: { type: 'guid', clrType: 'System.Guid', nullAsDefault: emptyGuid, preserveEmptyGuid: true },
        Arguments: {
          type: 'dictionary',
          clrType: 'System.Collections.Generic.Dictionary`2[System.String,System.String]',
          item: { type: 'string', clrType: 'System.String', nullable: true },
          nullAsDefault: new Map<string, string | null>()
        }
      }
    },
    MessageCommand: {
      defaults: { Header: null, Text: null, TimeoutMs: null },
      fields: {
        Header: { type: 'string', clrType: 'System.String', nullable: true },
        Text: { type: 'string', clrType: 'System.String', nullable: true },
        TimeoutMs: { type: 'long', clrType: 'System.Int64', nullable: true }
      }
    }
  }
} satisfies JsonModelSchema;
const generalRoot = { type: 'object', clrType: 'MediaBrowser.Model.Session.GeneralCommand', reference: 'GeneralCommand', nullable: true } satisfies JsonModelObjectRule;
const embySchema = { definitions: { ...schema.definitions, GeneralCommand: {
  ...schema.definitions.GeneralCommand,
  defaults: { ...schema.definitions.GeneralCommand.defaults, Name: null },
  fields: { ...schema.definitions.GeneralCommand.fields, Name: { type: 'string', clrType: 'System.String', nullable: true } }
} } } satisfies JsonModelSchema;
const messageRoot = { type: 'object', clrType: 'MediaBrowser.Model.Session.MessageCommand', reference: 'MessageCommand', nullable: true } satisfies JsonModelObjectRule;

interface CommandOptions {
  embyClient?: boolean;
}

function bodyRequired(name: string) {
  const error = new BindingError('', 'A non-empty request body is required.');
  error.errors[name] = [`The ${name} field is required.`];
  return error;
}

function withRootRequired<Value>(name: string, bind: () => Value | null | undefined) {
  try {
    const value = bind();
    if (value == null) throw bodyRequired(name);
    return value;
  } catch (error) {
    if (error instanceof BindingError && !Object.hasOwn(error.errors, name)) error.errors[name] = [`The ${name} field is required.`];
    throw error;
  }
}

export function bindGeneralCommandDto(body: unknown, source?: string | null, { embyClient = false }: CommandOptions = {}) {
  return bindJsonModel(body, { schema: embyClient ? embySchema : schema, root: generalRoot, source });
}

export function validateGeneralCommandBody(body: unknown, source?: string | null, options?: CommandOptions) {
  return withRootRequired('command', () => bindGeneralCommandDto(body, source, options));
}

export function bindMessageCommandDto(body: unknown, source?: string | null) {
  return bindJsonModel(body, { schema, root: messageRoot, source });
}

export function validateMessageCommandBody(body: unknown, source?: string | null) {
  const value = withRootRequired('command', () => bindMessageCommandDto(body, source));
  if (typeof value.Text !== 'string' || !value.Text.trim()) throw new BindingError('Text', 'The Text field is required.');
  return value;
}
