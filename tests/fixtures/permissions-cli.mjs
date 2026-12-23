#!/usr/bin/env node
// Captures CLI protocol and argv without authentication, inference or tool execution.
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
const log = value => appendFileSync(process.env.PAL_PERMISSION_TEST_LOG, JSON.stringify(value) + '\n');
const args = process.argv.slice(2);
log({ args });
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
if (args.includes('app-server')) {
  createInterface({ input: process.stdin }).on('line', line => {
    const m = JSON.parse(line); log(m);
    const reply = result => send({ id: m.id, result });
    if (m.method === 'initialize') reply({});
    if (m.method === 'config/read') reply({ config: { approval_policy: 'on-request', approvals_reviewer: 'user', sandbox_mode: 'workspace-write', developer_instructions: 'Existing project guidance must survive.' } });
    if (m.method === 'thread/start' || m.method === 'thread/resume') {
      const thread = { id: 'permission-thread' };
      if (m.method === 'thread/resume' && process.env.PAL_PERMISSION_TEST_HISTORY_BYTES) {
        thread.turns = m.params.excludeTurns ? [] : [{ id: 'old-turn', items: [{ type: 'agentMessage', id: 'old-message', text: 'x'.repeat(Number(process.env.PAL_PERMISSION_TEST_HISTORY_BYTES)) }] }];
      }
      reply({ thread, approvalPolicy: m.params.approvalPolicy, approvalsReviewer: m.params.approvalsReviewer, sandbox: { type: 'workspaceWrite', writableRoots: [process.cwd()], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false } });
    }
    if (m.method === 'turn/start' && process.env.PAL_FIXTURE_CODEX_SCENARIO) codexTurn(m, reply);
    else if (m.method === 'turn/start') { reply({ turn: { id: 'turn' } }); send({ method: 'turn/completed', params: { turn: { id: 'turn', status: 'completed' } } }); }
    if (m.method === 'account/rateLimits/read') reply({ rateLimits: JSON.parse(process.env.PAL_FIXTURE_CODEX_LIMITS || '{}') });
    // The thread's turns as this fixture recorded them (PAL_FIXTURE_STATE), newest first, for reconciliation after a restart.
    if (m.method === 'thread/turns/list') {
      const stateFile = process.env.PAL_FIXTURE_STATE, state = stateFile && existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {};
      reply({ data: [...(state['codex-turns:' + m.params.threadId] || [])].reverse().map((text, index) => ({ id: 'listed-' + index, status: 'completed', items: [{ type: 'userMessage', id: 'listed-user-' + index, content: [{ type: 'text', text }] }] })) });
    }
    // Anything else a client asks is refused at once, as an app-server answers an unknown method.
    else if (m.id !== undefined && !['initialize', 'config/read', 'thread/start', 'thread/resume', 'turn/start', 'thread/list', 'account/rateLimits/read'].includes(m.method)) send({ id: m.id, error: { code: -32601, message: `fixture: ${m.method} is not supported` } });
    if (m.method === 'thread/list') reply({ data: [{ id: 'fixture-history-thread', name: 'Fixture history', cwd: process.cwd() }] });
  });
} else if (args.includes('-p')) {
  log({ lifecycle: 'start', pid: process.pid });
  process.on('exit', () => log({ lifecycle: 'exit', pid: process.pid }));
  const promptIndex=args.indexOf('--append-system-prompt-file');
  if(promptIndex>=0){const path=args[promptIndex+1];log({personality:readFileSync(path,'utf8'),path,mode:statSync(path).mode&0o777});}
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => { input += chunk; });
  process.stdin.resume();
  process.stdin.on('end', () => {
    if (process.env.PAL_FIXTURE_CLAUDE_SCENARIO) { claudeScenario(input); return; }
    send({ type: 'result', session_id: 'claude-permission-thread', is_error: false });
    // A real CLI can take a moment to exit after its result.
    if (process.env.PAL_FIXTURE_LINGER_MS) setTimeout(() => {}, Number(process.env.PAL_FIXTURE_LINGER_MS));
  });
}

/**
 * A Claude Code run for the usage-limit tests (PAL_FIXTURE_CLAUDE_SCENARIO). Like the real CLI it records the prompt
 * in its own transcript under CLAUDE_CONFIG_DIR before calling the API, and names that user message on what it sends
 * (user_message_uuid; PAL_FIXTURE_NO_MESSAGE_UUID leaves it out, as older versions do). The first
 * PAL_FIXTURE_REJECT_RUNS runs of a native session are refused at the limit (PAL_FIXTURE_COMPLETE_RUNS instead lists
 * the runs that finish); the first of them first completes one tool action (one line appended to
 * PAL_FIXTURE_SIDE_EFFECTS). A later run continues: the action is already done, so it is checked, not repeated.
 * A run listed in PAL_FIXTURE_UNRECORDED_RUNS is refused before its prompt is recorded.
 */
function claudeScenario(input) {
  const scenario = process.env.PAL_FIXTURE_CLAUDE_SCENARIO, resumeAt = args.indexOf('--resume');
  // The test emits every event itself; the process only stays alive for a moment, then exits.
  if (scenario === 'silent') { setTimeout(() => {}, Number(process.env.PAL_FIXTURE_LINGER_MS || 1000)); return; }
  const session = resumeAt >= 0 ? args[resumeAt + 1] : process.env.PAL_FIXTURE_SESSION_ID || 'claude-' + randomUUID();
  const stateFile = process.env.PAL_FIXTURE_STATE, state = stateFile && existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {};
  const run = state[session] = (state[session] || 0) + 1;
  if (stateFile) writeFileSync(stateFile, JSON.stringify(state));
  log({ scenario, session, run, input, resumed: resumeAt >= 0, cwd: process.cwd() });
  const listed = name => JSON.parse(process.env[name] || '[]').includes(run);
  const recorded = !listed('PAL_FIXTURE_UNRECORDED_RUNS'), uuid = randomUUID();
  if (process.env.CLAUDE_CONFIG_DIR && !process.env.PAL_FIXTURE_NO_TRANSCRIPT && recorded) {
    const folder = join(process.env.CLAUDE_CONFIG_DIR, 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'));
    mkdirSync(folder, { recursive: true });
    appendFileSync(join(folder, session + '.jsonl'), JSON.stringify({ type: 'user', sessionId: session, uuid, timestamp: new Date().toISOString(), message: { role: 'user', content: input } }) + '\n');
  }
  send({ type: 'system', subtype: 'init', session_id: session });
  const named = recorded && !process.env.PAL_FIXTURE_NO_MESSAGE_UUID ? { user_message_uuid: uuid } : {};
  const main = { session_id: session, parent_tool_use_id: null, ...named };
  if (process.env.PAL_FIXTURE_COMPLETE_RUNS ? listed('PAL_FIXTURE_COMPLETE_RUNS') : run > Number(process.env.PAL_FIXTURE_REJECT_RUNS || 1) || scenario === 'complete') {
    send({ type: 'assistant', ...main, message: { id: 'final-' + run, content: [{ type: 'text', text: 'Checked the edit; the task is finished.' }] } });
    send({ type: 'result', subtype: 'success', session_id: session, is_error: false, result: 'Checked the edit; the task is finished.', ...named });
    return;
  }
  if (run === 1 && process.env.PAL_FIXTURE_SIDE_EFFECTS) {
    send({ type: 'assistant', ...main, message: { id: 'tool-call', content: [{ type: 'tool_use', id: 'tool-1', name: 'Edit', input: { file_path: 'notes.txt' } }] } });
    appendFileSync(process.env.PAL_FIXTURE_SIDE_EFFECTS, 'edited\n');
    send({ type: 'user', ...main, message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'The file was edited.' }] } });
    send({ type: 'assistant', ...main, message: { id: 'partial', content: [{ type: 'text', text: 'Edited the file; running the checks next.' }] } });
  }
  const resets = JSON.parse(process.env.PAL_FIXTURE_RESETS || '[]'), info = { status: 'rejected', rateLimitType: process.env.PAL_FIXTURE_LIMIT || 'five_hour', ...(resets[run - 1] ? { resetsAt: resets[run - 1] } : {}), ...JSON.parse(process.env.PAL_FIXTURE_LIMIT_INFO || '{}') };
  const text = process.env.PAL_FIXTURE_LIMIT_TEXT || 'You’ve hit your 5-hour limit · resets 3pm';
  // Repeated rejections are one outcome; the structured event comes first, then the CLI's error and result.
  if (scenario !== 'text') for (let n = 0; n < Number(process.env.PAL_FIXTURE_EVENTS || 1); n++) send({ type: 'rate_limit_event', session_id: session, uuid: randomUUID(), rate_limit_info: info });
  send({ type: 'assistant', ...main, error: 'rate_limit', message: { id: 'limit-' + run, content: [{ type: 'text', text }] } });
  send({ type: 'result', subtype: 'success', session_id: session, is_error: true, result: text, api_error_status: 429, ...named });
}

/**
 * A Codex turn for the usage-limit tests (PAL_FIXTURE_CODEX_SCENARIO): the thread's first PAL_FIXTURE_REJECT_RUNS turns
 * fail with usageLimitExceeded after a rate-limit update (the first one after one command); later turns complete.
 * PAL_FIXTURE_CODEX_UPDATE=0 leaves the windows to account/rateLimits/read.
 */
function codexTurn(m, reply) {
  const threadId = m.params.threadId, stateFile = process.env.PAL_FIXTURE_STATE;
  const state = stateFile && existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {}, key = 'codex:' + threadId;
  const run = state[key] = (state[key] || 0) + 1, turnId = 'turn-' + run;
  const text = m.params.input?.find(part => part.type === 'text')?.text || '';
  state['codex-turns:' + threadId] = [...(state['codex-turns:' + threadId] || []), text];
  if (stateFile) writeFileSync(stateFile, JSON.stringify(state));
  log({ codexScenario: process.env.PAL_FIXTURE_CODEX_SCENARIO, threadId, run, input: text });
  reply({ turn: { id: turnId, status: 'inProgress', items: [] } });
  send({ method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress', items: [] } } });
  send({ method: 'item/started', params: { threadId, turnId, item: { type: 'userMessage', id: 'user-' + run, content: m.params.input } } });
  if (run > Number(process.env.PAL_FIXTURE_REJECT_RUNS || 1)) {
    send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', id: 'reply-' + run, text: 'Checked the change; the task is finished.' } } });
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', items: [] } } });
    return;
  }
  if (run === 1 && process.env.PAL_FIXTURE_SIDE_EFFECTS) {
    appendFileSync(process.env.PAL_FIXTURE_SIDE_EFFECTS, 'edited\n');
    send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'commandExecution', id: 'command-1', command: 'apply the edit', status: 'completed', exitCode: 0, aggregatedOutput: 'done' } } });
  }
  if (process.env.PAL_FIXTURE_CODEX_UPDATE !== '0') send({ method: 'account/rateLimits/updated', params: { rateLimits: JSON.parse(process.env.PAL_FIXTURE_CODEX_LIMITS || '{}') } });
  const error = { message: 'You’ve hit your usage limit. Try again later.', codexErrorInfo: 'usageLimitExceeded' };
  send({ method: 'error', params: { threadId, turnId, willRetry: false, error } });
  send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'failed', error, items: [] } } });
}
