import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv-provider.js';
import type { JsonSchemaType } from '@modelcontextprotocol/sdk/validation/types.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { McpToolDiagnostic } from './tool-schemas.js';

type Schema = boolean | Rules;
interface Rules {
  type?: string | string[];
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: Schema;
  items?: Schema | Schema[];
  additionalItems?: Schema;
  allOf?: Schema[]; anyOf?: Schema[]; oneOf?: Schema[];
  not?: Schema; if?: Schema; then?: Schema; else?: Schema;
}

const messages = {
  const: 'must be the required value', enum: 'must be a value in the allowed list',
  maximum: 'is above the maximum', minimum: 'is below the minimum',
  exclusiveMaximum: 'must be below the maximum', exclusiveMinimum: 'must be above the minimum',
  multipleOf: 'must be a multiple of the specified step',
  maxLength: 'is too long', minLength: 'is too short',
  pattern: 'has the wrong format', format: 'has the wrong format',
  maxItems: 'has too many items', minItems: 'has too few items',
  maxProperties: 'has too many arguments', minProperties: 'has too few arguments',
};
const generic = 'does not meet the tool schema';
const field = (path: string, name: string) => /^[a-zA-Z_$][\w$]*$/.test(name)
  ? (path ? path + '.' : '') + name : path + '[' + JSON.stringify(name) + ']';

/** Run only after refusal. The SDK checks individual rules without walking child schemas. */
export function createToolDiagnostic() {
  let sdk: AjvJsonSchemaValidator | undefined;
  const rules = new WeakMap<object, Map<string, (value: unknown) => boolean>>();
  function fails(schema: Rules, rule: string, value: unknown): boolean {
    if (!Object.hasOwn(schema, rule)) return false;
    let checks = rules.get(schema);
    if (!checks) rules.set(schema, checks = new Map());
    let check = checks.get(rule);
    if (!check) {
      const items = rule === 'uniqueItems' && !Array.isArray(schema.items) && typeof schema.items === 'object'
        ? schema.items.type : undefined;
      const validate = (sdk ??= new AjvJsonSchemaValidator()).getValidator({
        [rule]: schema[rule as keyof typeof schema], ...(items === undefined ? {} : { items: { type: items } }),
      } as JsonSchemaType);
      checks.set(rule, check = input => !validate(input).valid);
    }
    return check(value);
  }

  return (schema: Tool['inputSchema'], data: unknown): McpToolDiagnostic => {
    let deepest = { path: 'arguments', depth: 0 };
    function walk(node: Schema, value: unknown, path = '', depth = 0, visible = true): McpToolDiagnostic | undefined {
      if (visible && depth > deepest.depth) deepest = { path, depth };
      // An undeclared name stays hidden: the message speaks of a value inside the declared path.
      const at = (message: string) => ({
        path: path || 'arguments', message: visible ? message : 'contains a value that ' + message,
      });
      if (typeof node === 'boolean') return node ? undefined : at(generic);
      if (fails(node, 'type', value)) {
        const type = String(node.type);
        return at(type.includes(',') ? 'must be ' + type.replaceAll(',', ' or ')
          : 'must be ' + (/^[aeiou]/.test(type) ? 'an ' : 'a ') + type);
      }
      for (const [rule, message] of Object.entries(messages)) {
        if (fails(node, rule, value)) return at(message);
      }
      const here = (child: Schema) => walk(child, value, path, depth, visible);
      if (node.not !== undefined && !here(node.not)) return at('matches a form that is disallowed');
      if (node.anyOf && !node.anyOf.some(child => !here(child))) return at('must match an allowed form');
      if (node.oneOf) {
        let matches = 0;
        for (const child of node.oneOf) {
          if (!here(child) && ++matches === 2) break;
        }
        if (matches !== 1) return at('must match exactly one allowed form');
      }
      for (const child of node.allOf ?? []) {
        const failure = here(child);
        if (failure) return failure;
      }
      if (node.if !== undefined) {
        const branch = here(node.if) ? node.else : node.then;
        const failure = branch === undefined ? undefined : here(branch);
        if (failure) return failure;
      }
      if (Array.isArray(value)) {
        const tuple = Array.isArray(node.items) ? node.items : undefined;
        if (tuple && node.additionalItems === false && value.length > tuple.length) return at('has too many items');
        const items = tuple ? node.additionalItems : node.items as Schema | undefined;
        for (let i = 0; (tuple || items !== undefined) && i < value.length; i++) {
          const child = tuple?.[i] ?? items;
          if (child === undefined) break;
          const failure = walk(child, value[i], visible ? path + '[' + i + ']' : path, depth + 1, visible);
          if (failure) return failure;
        }
        if (fails(node, 'uniqueItems', value)) return at('must have distinct items');
      } else if (typeof value === 'object' && value !== null) {
        const args = value as Record<string, unknown>;
        const props = node.properties ?? {};
        for (const name of node.required ?? []) {
          if (args[name] === undefined) return visible ? { path: field(path, name), message: 'is required' } : at('has a missing argument');
        }
        if (node.additionalProperties !== undefined && node.additionalProperties !== true) {
          for (const name in args) {
            if (!Object.hasOwn(args, name) || Object.hasOwn(props, name)) continue;
            if (node.additionalProperties === false) {
              return at('contains an argument that this tool does not accept. Accepted arguments: '
                + (Object.keys(props).join(', ') || 'none') + '.');
            }
            const failure = walk(node.additionalProperties, args[name], path, depth, false);
            if (failure) return failure;
          }
        }
        for (const [name, child] of Object.entries(props)) {
          if (!Object.hasOwn(args, name)) continue;
          const failure = walk(child, args[name], visible ? field(path, name) : path, depth + 1, visible);
          if (failure) return failure;
        }
      }
    }
    try { return walk(schema as Rules, data) ?? { path: deepest.path, message: generic }; }
    catch { return { path: deepest.path, message: generic }; }
  };
}
