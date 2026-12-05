/**
 * Tool input schemas (FR-AI-08): plain JSON Schema objects, the one form both the chat (provider tool definitions)
 * and MCP (`tools/list`) send, plus a validator for the subset the tool set uses. The model's input is checked before
 * a tool runs; a mismatch comes back as a tool error the agent can act on (FR-AI-15), never as a crash.
 */

export type JsonSchema =
  | { readonly type: 'string'; readonly description?: string; readonly enum?: readonly string[]; readonly maxLength?: number; readonly minLength?: number }
  | { readonly type: 'integer' | 'number'; readonly description?: string; readonly minimum?: number; readonly maximum?: number }
  | { readonly type: 'boolean'; readonly description?: string }
  | { readonly type: 'array'; readonly description?: string; readonly items: JsonSchema; readonly maxItems?: number; readonly minItems?: number }
  | ObjectSchema
  | { readonly type: ['string', 'null'] | ['object', 'null']; readonly description?: string };

export interface ObjectSchema {
  readonly type: 'object';
  readonly description?: string;
  readonly properties: Readonly<Record<string, JsonSchema>>;
  readonly required?: readonly string[];
  /** `false` everywhere except free-form maps (front matter fields). */
  readonly additionalProperties?: boolean;
}

/** Helpers that keep the definitions short. */
export const s = {
  string: (description: string, o: { enum?: readonly string[]; maxLength?: number; minLength?: number } = {}): JsonSchema => ({
    type: 'string',
    description,
    ...o,
  }),
  integer: (description: string, o: { minimum?: number; maximum?: number } = {}): JsonSchema => ({ type: 'integer', description, ...o }),
  boolean: (description: string): JsonSchema => ({ type: 'boolean', description }),
  array: (description: string, items: JsonSchema, o: { minItems?: number; maxItems?: number } = {}): JsonSchema => ({
    type: 'array',
    description,
    items,
    ...o,
  }),
  object: (properties: Record<string, JsonSchema>, required: readonly string[] = [], description?: string): ObjectSchema => ({
    type: 'object',
    ...(description ? { description } : {}),
    properties,
    ...(required.length ? { required } : {}),
    additionalProperties: false,
  }),
  map: (description: string): JsonSchema => ({ type: 'object', description, properties: {}, additionalProperties: true }),
};

/** Checks `value` against `schema`; returns the problems in words (empty when valid). */
export function validate(schema: JsonSchema, value: unknown, at = 'input'): string[] {
  const problems: string[] = [];
  check(schema, value, at, problems);
  return problems;
}

function check(schema: JsonSchema, value: unknown, at: string, out: string[]): void {
  if (Array.isArray(schema.type)) {
    if (value === null) return;
    const inner = schema.type[0] === 'string' ? { type: 'string' as const } : { type: 'object' as const, properties: {}, additionalProperties: true };
    check(inner, value, at, out);
    return;
  }
  switch (schema.type) {
    case 'string':
      if (typeof value !== 'string') return void out.push(`${at} must be a string.`);
      if (schema.enum && !schema.enum.includes(value)) out.push(`${at} must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(', ')}.`);
      if (schema.maxLength !== undefined && value.length > schema.maxLength) out.push(`${at} must be at most ${schema.maxLength} characters long.`);
      if (schema.minLength !== undefined && value.length < schema.minLength) out.push(`${at} must not be empty.`);
      return;
    case 'integer':
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value) || (schema.type === 'integer' && !Number.isInteger(value)))
        return void out.push(`${at} must be ${schema.type === 'integer' ? 'a whole number' : 'a number'}.`);
      if (schema.minimum !== undefined && value < schema.minimum) out.push(`${at} must be at least ${schema.minimum}.`);
      if (schema.maximum !== undefined && value > schema.maximum) out.push(`${at} must be at most ${schema.maximum}.`);
      return;
    case 'boolean':
      if (typeof value !== 'boolean') out.push(`${at} must be true or false.`);
      return;
    case 'array':
      if (!Array.isArray(value)) return void out.push(`${at} must be a list.`);
      if (schema.minItems !== undefined && value.length < schema.minItems) out.push(`${at} needs at least ${schema.minItems} item(s).`);
      if (schema.maxItems !== undefined && value.length > schema.maxItems) out.push(`${at} takes at most ${schema.maxItems} items.`);
      value.forEach((v, i) => check(schema.items, v, `${at}[${i}]`, out));
      return;
    case 'object': {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return void out.push(`${at} must be an object.`);
      const obj = value as Record<string, unknown>;
      for (const key of schema.required ?? []) if (obj[key] === undefined) out.push(`${at}.${key} is required.`);
      for (const [key, v] of Object.entries(obj)) {
        const prop = schema.properties[key];
        if (prop) {
          if (v !== undefined) check(prop, v, `${at}.${key}`, out);
        } else if (schema.additionalProperties === false) out.push(`${at}.${key} is not a known field.`);
      }
      return;
    }
  }
}
