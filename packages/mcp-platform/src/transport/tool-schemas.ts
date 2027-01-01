import { Ajv, type ErrorObject, type ValidateFunction } from 'ajv';
import addFormats from 'ajv-formats';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { applyMcpDefaults, assertMcpJson, freezeMcpJson, McpJsonBudgetError, validateMcpLimits } from './tool-json.js';
import type { McpToolValidationLimits } from './tool-json.js';

export type { McpToolValidationLimits } from './tool-json.js';
export interface McpToolDiagnostic { readonly path: string; readonly message: string }
export type McpToolValidation =
  | { readonly valid: true; readonly data: Record<string, unknown> }
  | { readonly valid: false; readonly diagnostics: readonly McpToolDiagnostic[] };
export interface CompiledMcpToolSchemas {
  validate(name: string, args: unknown): McpToolValidation;
}

const keywords = new Set(['$schema', '$id', '$comment', 'title', 'description', 'default',
  'type', 'properties', 'required', 'additionalProperties', 'items', 'additionalItems',
  'minItems', 'maxItems', 'uniqueItems', 'minLength', 'maxLength', 'pattern', 'format',
  'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf',
  'enum', 'const', 'allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else',
  'minProperties', 'maxProperties', 'definitions', 'examples', 'readOnly', 'writeOnly']);
const formats = new Set(['date', 'time', 'date-time', 'duration', 'uri', 'uri-reference',
  'uri-template', 'url', 'email', 'hostname', 'ipv4', 'ipv6', 'regex', 'uuid', 'json-pointer',
  'relative-json-pointer', 'byte', 'int32', 'int64', 'float', 'double', 'password', 'binary']);

function checkSchema(schema: unknown, path: string): void {
  if (typeof schema === 'boolean') return;
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) {
    throw new TypeError(`${path}: schema must be an object or boolean`);
  }
  for (const [key, value] of Object.entries(schema)) {
    const at = `${path}/${key}`;
    if (!keywords.has(key)) throw new TypeError(`${at}: unsupported schema keyword`);
    if (key === 'format' && (typeof value !== 'string' || !formats.has(value))) {
      throw new TypeError(`${at}: unsupported schema format`);
    }
    if (key === '$schema' && value !== 'http://json-schema.org/draft-07/schema#'
      && value !== 'https://json-schema.org/draft-07/schema#') {
      throw new TypeError(`${at}: unsupported schema dialect`);
    }
    if (key === 'properties' || key === 'definitions') {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new TypeError(`${at}: expected schema map`);
      }
      for (const [name, child] of Object.entries(value)) checkSchema(child, `${at}/${name}`);
    } else if (['allOf', 'anyOf', 'oneOf'].includes(key) || (key === 'items' && Array.isArray(value))) {
      if (!Array.isArray(value)) throw new TypeError(`${at}: expected schemas`);
      value.forEach((child, i) => checkSchema(child, `${at}/${i}`));
    } else if (['items', 'additionalItems', 'additionalProperties', 'not', 'if', 'then', 'else'].includes(key)) {
      checkSchema(value, at);
    }
  }
}

const ruleMessages: Readonly<Record<string, string>> = {
  format: 'has the wrong format', pattern: 'has the wrong format',
  maxLength: 'is too long', minLength: 'is too short',
  maxItems: 'has too many items', minItems: 'has too few items', uniqueItems: 'must have distinct items',
  enum: 'must be a value in the allowed list', const: 'must be the required value',
  minimum: 'is below the minimum', maximum: 'is above the maximum',
  exclusiveMinimum: 'must be above the minimum', exclusiveMaximum: 'must be below the maximum',
  maxProperties: 'has too many arguments', minProperties: 'has too few arguments',
  multipleOf: 'must be a multiple of the specified step', additionalItems: 'has too many items',
  oneOf: 'must match exactly one allowed form', anyOf: 'must match an allowed form',
  not: 'matches a form that is disallowed', if: 'does not meet the conditional rule',
};
/** A refused choice reports the outermost choice, not the first form that failed inside it. */
function firstError(errors: readonly ErrorObject[]): ErrorObject {
  const choices = errors.filter(error => (error.keyword === 'anyOf' || error.keyword === 'oneOf')
    && errors[0].schemaPath.startsWith(`${error.schemaPath}/`));
  return choices.sort((a, b) => a.schemaPath.length - b.schemaPath.length)[0] ?? errors[0];
}
/** Build the path from the schema pointer. Only array positions come from the instance pointer. */
function diagnose(error: ErrorObject): McpToolDiagnostic {
  const schemaParts = error.schemaPath.split('/').slice(1, -1);
  const instanceParts = error.instancePath.split('/').slice(1);
  let path = '';
  let depth = 0;
  const field = (name: string) => {
    path += /^[a-zA-Z_$][\w$]*$/.test(name) ? (path ? '.' : '') + name : `[${JSON.stringify(name)}]`;
    depth += 1;
  };
  for (let i = 0; i < schemaParts.length; i++) {
    const part = schemaParts[i];
    if (part === 'properties') {
      field(decodeURIComponent(schemaParts[++i]).replaceAll('~1', '/').replaceAll('~0', '~'));
    } else if (part === 'items' || part === 'additionalItems') {
      const index = instanceParts[depth++];
      if (index === undefined || !/^\d+$/.test(index)) break;
      path += `[${index}]`;
    } else if (part === 'additionalProperties') {
      break;
    }
  }
  let message = ruleMessages[error.keyword] ?? 'does not meet the tool schema';
  if (error.keyword === 'required') {
    if (depth === instanceParts.length) field(error.params.missingProperty);
    message = 'is required';
  } else if (error.keyword === 'additionalProperties') {
    const accepted = Object.keys(error.parentSchema?.properties ?? {});
    message = `contains an argument that this tool does not accept. Accepted arguments: ${accepted.join(', ') || 'none'}.`;
  } else if (error.keyword === 'type') {
    const type = String(error.params.type);
    message = type.includes(',') ? `must be ${type.replaceAll(',', ' or ')}` : `must be ${/^[aeiou]/.test(type) ? 'an' : 'a'} ${type}`;
  }
  return { path: path || 'arguments', message };
}

/** Compile original draft-07 schemas once; never mutate discovery or caller values. */
export function compileMcpToolSchemas(
  tools: readonly Tool[], limits: McpToolValidationLimits,
): CompiledMcpToolSchemas {
  validateMcpLimits(limits);
  const budget = Object.freeze({ ...limits });
  const ajv = new Ajv({ strict: false, validateFormats: true, validateSchema: false, allErrors: false, verbose: true });
  addFormats.default(ajv);
  const entries = new Map<string, {
    schema: Tool['inputSchema'];
    validate: ValidateFunction<Record<string, unknown>>;
  }>();
  for (const tool of tools) {
    if (entries.has(tool.name)) throw new TypeError(`${tool.name}: duplicate tool`);
    assertMcpJson(tool.inputSchema, budget.maxSchemaBytes, budget.maxSchemaDepth);
    checkSchema(tool.inputSchema, tool.name);
    const schema = freezeMcpJson(structuredClone(tool.inputSchema));
    try {
      const validate = (typeof schema.$id === 'string' ? ajv.getSchema<Record<string, unknown>>(schema.$id) : undefined)
        ?? ajv.compile<Record<string, unknown>>(schema);
      entries.set(tool.name, { schema, validate });
    } catch {
      throw new TypeError(`${tool.name}/inputSchema: invalid draft-07 schema`);
    }
  }
  return Object.freeze({
    validate(name: string, args: unknown): McpToolValidation {
      const entry = entries.get(name);
      if (!entry) return { valid: false, diagnostics: [{ path: name, message: 'Unknown tool' }] };
      try {
        assertMcpJson(args, budget.maxArgumentBytes, budget.maxArgumentDepth);
        if (typeof args !== 'object' || args === null || Array.isArray(args)) {
          return { valid: false, diagnostics: [{ path: 'arguments', message: 'must be an object' }] };
        }
        const data = applyMcpDefaults(entry.schema, structuredClone(args));
        assertMcpJson(data, budget.maxArgumentBytes, budget.maxArgumentDepth);
        if (entry.validate(data)) return { valid: true, data };
        if (entry.validate.errors?.length) return { valid: false, diagnostics: [diagnose(firstError(entry.validate.errors))] };
      } catch (error) {
        if (error instanceof McpJsonBudgetError) {
          return { valid: false, diagnostics: [{ path: 'arguments', message: 'Arguments exceed the size or depth limit.' }] };
        }
      }
      return { valid: false, diagnostics: [{ path: 'arguments', message: 'Invalid tool arguments.' }] };
    },
  });
}
