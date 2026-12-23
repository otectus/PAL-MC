import { MUTATION_PROPOSAL_JSON_SCHEMA } from './adapters/ollama.ts';
import { qualifierNames } from './ontology.ts';

type Schema = Record<string, any>;

// PAL's contracts carry bounds (lengths, numeric ranges, item counts). Claude's structured outputs reject those, and
// any object that is not closed ("JSON Schema limitations", platform.claude.com); the extraction contract also has a
// recursive JSON value and a record of qualifiers, which no provider's strict mode takes. A provider is sent a schema
// relaxed to what it accepts; every reply is still checked against the full contract locally.
const bounds = new Set(['minLength', 'maxLength', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'maxItems', 'uniqueItems', 'pattern', 'minProperties', 'maxProperties']);
const unused = new Set(['$schema', 'propertyNames', 'patternProperties', 'contains', 'minContains', 'maxContains']);
const formats = new Set(['date-time', 'time', 'date', 'duration', 'email', 'hostname', 'uri', 'ipv4', 'ipv6', 'uuid']);

/**
 * A copy of a JSON schema that Claude's structured outputs accept: bounds are moved into the description, as the
 * official SDKs do, `minItems` is kept only at 0 or 1, unsupported string formats are dropped and every object is
 * closed. A record becomes a closed object with no keys, so a schema that needs one must name its keys first.
 */
export function claudeSchema(schema: Schema): Schema {
  const visit = (node: any): any => {
    if (Array.isArray(node)) return node.map(visit);
    if (!node || typeof node !== 'object') return node;
    const result: Schema = {}, moved: Schema = {};
    for (const [key, value] of Object.entries(node)) {
      if (unused.has(key)) continue;
      if (bounds.has(key) || key === 'minItems' && Number(value) > 1 || key === 'format' && !formats.has(String(value))) moved[key] = value;
      else if (['properties', '$defs', 'definitions'].includes(key) && value && typeof value === 'object') result[key] = Object.fromEntries(Object.entries(value).map(([name, item]) => [name, visit(item)]));
      else if (!['enum', 'const', 'default', 'required', 'examples'].includes(key)) result[key] = visit(value);
      else result[key] = value;
    }
    if (result.type === 'object' || result.properties) result.additionalProperties = false;
    if (Object.keys(moved).length) result.description = [result.description, JSON.stringify(moved)].filter(Boolean).join(' ');
    return result;
  };
  return visit(schema);
}

/**
 * The extraction contract as every API provider's strict structured output takes it: no recursion, qualifiers as the
 * registered keys, each present and null when it does not apply, a literal as a string, number or boolean, and every
 * property required, as OpenAI's strict mode demands (statements are an empty list when there are none). It stays
 * within Claude's limits of 24 optional properties and 16 with union types. Replies are validated with
 * MutationProposalBatchSchema; extractionProposals drops qualifiers left null.
 */
function extractionSchema(): Schema {
  const schema = structuredClone(MUTATION_PROPOSAL_JSON_SCHEMA) as Schema;
  delete schema.$defs;
  schema.required = Object.keys(schema.properties);
  const assertion = schema.properties.assertions.items.properties;
  assertion.qualifiers = {
    type: 'object', description: 'Only the qualifiers the predicate registers; null for every other key.',
    properties: Object.fromEntries(qualifierNames.map((name) => [name, { anyOf: [{ type: 'string' }, { type: 'null' }] }])),
    required: [...qualifierNames], additionalProperties: false,
  };
  for (const branch of assertion.object.anyOf) if (branch.properties?.literal) branch.properties.literal = { anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }] };
  const result = claudeSchema(schema);
  if (JSON.stringify(result).includes('"$ref"')) throw new Error('The extraction output schema still refers to a definition');
  return result;
}
export const EXTRACTION_OUTPUT_SCHEMA = extractionSchema();
