/**
 * Writes protocol/mobile/v1/client.schema.json from the gateway's own schemas, or with `--check` fails when it, or
 * CONTRACT.json, no longer matches them. `--in FOLDER` checks another copy of the two files.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { helloSchema, pairResponseSchema, requestSchema, methods, mutations, needsProof, protocolFeatures } from '../broker/remote/schemas.ts';

const at = process.argv.indexOf('--in'), folder = at > 0 ? pathToFileURL(resolve(process.argv[at + 1]) + '/') : new URL('../protocol/mobile/v1/', import.meta.url);
const contractPath = new URL('CONTRACT.json', folder);
const contract = JSON.parse(readFileSync(contractPath, 'utf8'));
const drift = {
  undocumented: Object.keys(methods).filter(m => !(m in contract.operations)),
  removed: Object.keys(contract.operations).filter(m => !(m in methods)),
  undocumentedFeatures: protocolFeatures.filter(f => !(f in (contract.features || {}))),
  removedFeatures: Object.keys(contract.features || {}).filter(f => !(protocolFeatures as readonly string[]).includes(f)),
};
if (Object.values(drift).some(list => list.length)) {
  throw new Error('protocol/mobile/v1/CONTRACT.json is out of date: ' + JSON.stringify(drift));
}

const proofs = Object.keys(methods).filter(method => needsProof(method, {})).map(method => {
  if (method !== 'approvals.answer') return method;
  const exemptions = ['allow', 'deny', 'answer', 'cancel'].filter(choice => !needsProof(method, { choice }));
  return method + ' except ' + exemptions.join('/');
});
if (JSON.stringify(proofs.sort()) !== JSON.stringify([...contract.actions.signedMethods].sort())) {
  throw new Error('The documented mobile proof requirements differ from the gateway');
}
for (const method of ['sessions.create', 'providers.models', 'sessions.handoffCreate', 'owner.credentials.set']) {
  const params = z.toJSONSchema(methods[method]);
  const actual = (params.properties?.provider as { enum: string[] }).enum;
  if (JSON.stringify([...actual].sort()) !== JSON.stringify(contract.operations[method].params.provider.split('|').sort())) {
    throw new Error('The documented providers differ for ' + method);
  }
}

const requests = Object.entries(methods).map(([method, params]) => {
  const schema: any = z.toJSONSchema(requestSchema.extend({ method: z.literal(method), params, ...(mutations.has(method) ? { commandId: z.uuid() } : {}) }));
  if (needsProof(method, {})) schema.required = [...new Set([...schema.required, 'proof'])];
  if (method === 'approvals.answer') schema.required = schema.required.filter((key: string) => key !== 'proof');
  if (method === 'memory.save') schema.properties.params.dependentRequired = { id: ['expectedRevision'] };
  return schema;
});
const schema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://pal-mc.local/protocol/mobile/v1/client.schema.json',
  title: 'PMC Mobile v1 client frames',
  oneOf: [
    z.toJSONSchema(helloSchema),
    z.toJSONSchema(z.strictObject({ v: z.literal(1), type: z.literal('auth'), challengeId: z.uuid(), signature: z.string().max(100) })),
    z.toJSONSchema(pairResponseSchema),
    ...requests,
  ],
};
const output = JSON.stringify(schema, null, 2) + '\n', path = new URL('client.schema.json', folder);
if (process.argv.includes('--check')) {
  if (readFileSync(path, 'utf8') !== output) throw new Error('Mobile JSON Schema is stale. Run node tools/mobile-contract.ts.');
} else {
  writeFileSync(path, output);
}
