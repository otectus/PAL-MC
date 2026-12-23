/**
 * Checks the installed AntiGravity CLI (`agy`) against the ACP protocol, model catalog,
 * and quota commands PAL's adapter uses, without starting a model turn or spending quota.
 *
 *   node tools/check-antigravity-protocol.ts    # exit 1 names any check that failed
 */
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { antigravityModels } from '../broker/antigravity.ts';
import { antigravityLimit } from '../broker/quota.ts';
import { RpcProcess } from '../broker/wire.ts';

const run = promisify(execFile);
const bin = process.env.PAL_ANTIGRAVITY_BIN || 'agy';

const version = (await run(bin, ['--version'], { timeout: 10_000 })).stdout.trim();
const acpHelp = await run(bin, ['acp', '--help'], { timeout: 10_000 });
const helpOk = (acpHelp.stdout + acpHelp.stderr).includes('--stdio') || (acpHelp.stdout + acpHelp.stderr).includes('Agent Client Protocol');
const modelsOut = (await run(bin, ['models'], { timeout: 20_000 })).stdout;
const models = antigravityModels(modelsOut);
const usageOut = (await run(bin, ['usage', '--json'], { timeout: 10_000 })).stdout;
const usageParsed = JSON.parse(usageOut);
antigravityLimit(usageParsed, models[0]?.id, '');

const proc = new RpcProcess(bin, ['acp'], homedir(), process.env, { jsonrpc: true });
proc.on('fault', () => {});
let initOk = false;
let listOk = false;
let missingCaps: string[] = [];

try {
  const init = await proc.request('initialize', {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: 'pal-agy-check', title: 'PAL', version: '0.1.0' },
  }, 20_000);
  const caps = init?.agentCapabilities || {};
  const checks: [string, boolean][] = [
    ['promptCapabilities.image', caps?.promptCapabilities?.image === true],
    ['sessionCapabilities.resume', !!caps?.sessionCapabilities?.resume],
    ['sessionCapabilities.fork', !!caps?.sessionCapabilities?.fork],
    ['sessionCapabilities.list', !!caps?.sessionCapabilities?.list],
    ['sessionCapabilities.close', !!caps?.sessionCapabilities?.close],
    ['_meta.antigravity.systemPrompt.append', caps?._meta?.antigravity?.systemPrompt?.append === true],
  ];
  missingCaps = checks.filter(([, ok]) => !ok).map(([name]) => name);
  initOk = missingCaps.length === 0;
  const listRes = await proc.request('session/list', {}, 20_000);
  listOk = Array.isArray(listRes?.sessions);
} finally {
  await proc.close().catch(() => {});
}

const report = {
  agy: version,
  acpHelp: helpOk,
  modelsCount: models.length,
  usageGroups: Array.isArray(usageParsed?.command?.data?.groups) ? usageParsed.command.data.groups.length : 0,
  initOk,
  missingCaps,
  listOk,
};
console.log(JSON.stringify(report));
if (!helpOk || models.length === 0 || !initOk || !listOk) process.exitCode = 1;
