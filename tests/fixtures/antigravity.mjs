#!/usr/bin/env node
import readline from 'node:readline';
import { appendFileSync } from 'node:fs';

const logPath = process.env.PAL_AGY_TEST_LOG;
const record = entry => {
  if (logPath) appendFileSync(logPath, JSON.stringify(entry) + '\n');
};

const args = process.argv.slice(2);
record({ argv: args });

if (args.includes('--version')) {
  console.log('1.5.24-fixture');
  process.exit(0);
}
if (args[0] === 'acp' && args.includes('--help')) {
  console.log('Start the Agent Client Protocol (ACP) stdio server\n  --stdio\n  --dangerously-skip-permissions');
  process.exit(0);
}
if (args.includes('--help')) {
  console.log('Usage: agy\n  acp\n  models\n  usage');
  process.exit(0);
}
if (args.includes('models')) {
  console.log([
    'Fetching available models...',
    'fixture-model\tFixture Model',
    'gemini-4-neon-high\tGemini 4 Neon (High)',
    'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)',
  ].join('\n'));
  process.exit(0);
}
if (args.includes('usage')) {
  const custom = process.env.PAL_AGY_TEST_USAGE;
  if (custom) {
    console.log(custom);
  } else {
    console.log(JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.95, reset_time: '2026-12-11T14:00:00Z' },
                { id: 'gemini-5h', window: '5h', remaining_fraction: 0.85, reset_time: '2026-12-04T19:00:00Z' },
              ],
            },
          ],
        },
      },
    }));
  }
  process.exit(0);
}
if (args[0] !== 'acp') {
  process.exit(1);
}

const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const update = (sessionId, data) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: data } });

let reqSeq = 0;
const pendingClientRequests = new Map();
const askClient = (method, params) => new Promise((resolve, reject) => {
  const id = `srv-${++reqSeq}`;
  pendingClientRequests.set(id, { resolve, reject });
  send({ jsonrpc: '2.0', id, method, params });
});

let currentSessionId = 'fixture-conversation';
let activePrompt = null;

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method && pendingClientRequests.has(String(msg.id))) {
    const p = pendingClientRequests.get(String(msg.id));
    pendingClientRequests.delete(String(msg.id));
    if (msg.error) p.reject(new Error(msg.error.message || 'Client error'));
    else p.resolve(msg.result);
    return;
  }
  void handleMessage(msg);
});

async function handleMessage(msg) {
  record({ method: msg.method, params: msg.params });

  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: false, embeddedContext: true },
          sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, fork: {} },
          _meta: { antigravity: { tier: true, systemPrompt: { append: true } } },
        },
      },
    });
  } else if (msg.method === 'session/list') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessions: [
          {
            sessionId: 'hist-agy-1',
            cwd: process.env.PAL_AGY_TEST_HISTORY_CWD || process.cwd(),
            title: 'Imported ACP session',
            updatedAt: '2026-12-04T18:00:00Z',
          },
        ],
      },
    });
  } else if (msg.method === 'session/new') {
    currentSessionId = 'fixture-conversation';
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: currentSessionId,
        models: { currentModelId: 'fixture-model' },
      },
    });
  } else if (msg.method === 'session/resume' || msg.method === 'session/load') {
    currentSessionId = msg.params?.sessionId || 'fixture-conversation';
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: currentSessionId } });
  } else if (msg.method === 'session/fork') {
    const forkedId = `${msg.params?.sessionId || currentSessionId}-fork`;
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: forkedId } });
  } else if (msg.method === 'session/set_model' || msg.method === 'session/set_config_option' || msg.method === 'session/set_mode' || msg.method === 'session/close') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  } else if (msg.method === 'session/cancel') {
    if (activePrompt) {
      activePrompt.cancelled = true;
      send({ jsonrpc: '2.0', id: activePrompt.id, result: { stopReason: 'cancelled' } });
      activePrompt = null;
    }
  } else if (msg.method === 'session/prompt') {
    const sid = msg.params?.sessionId || currentSessionId;
    const blocks = Array.isArray(msg.params?.prompt) ? msg.params.prompt : [];
    const textBlocks = blocks.filter(b => b?.type === 'text').map(b => b.text);
    const images = blocks.filter(b => b?.type === 'image');
    const firstText = textBlocks[0] || '';

    update(sid, { sessionUpdate: 'usage_update', used: 100, size: 1048576 });

    if (firstText.endsWith('hang') || firstText.endsWith('sigint-result')) {
      activePrompt = { id: msg.id, cancelled: false };
      return;
    }
    if (firstText.endsWith('fail')) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'provider failure' } });
      return;
    }
    if (firstText.endsWith('fail-details')) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32000, message: '\u001b[31mmodel conflicts with effort\u001b[0m; Bearer test-secret; api_key=test-key' },
      });
      return;
    }
    if (firstText.endsWith('fail-empty')) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: '' } });
      return;
    }
    if (firstText.endsWith('quota')) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'RESOURCE_EXHAUSTED: 5-hour limit reached' } });
      return;
    }
    if (firstText.includes('ask-perm')) {
      const toolCallId = 'call-perm-1';
      update(sid, {
        sessionUpdate: 'tool_call',
        toolCallId,
        name: 'run_command',
        args: { CommandLine: 'echo approved', toolSummary: 'Echo approved' },
        status: 'pending',
        kind: 'execute',
        title: 'echo approved',
      });
      const perm = await askClient('session/request_permission', {
        sessionId: sid,
        toolCall: {
          toolCallId,
          name: 'run_command',
          args: { CommandLine: 'echo approved', toolSummary: 'Echo approved' },
          status: 'pending',
          kind: 'execute',
          title: 'echo approved',
        },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      });
      const chosen = perm?.outcome?.optionId || perm?.outcome?.outcome || 'cancelled';
      update(sid, {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        name: 'run_command',
        status: chosen === 'allow' ? 'completed' : 'cancelled',
        rawOutput: { output: chosen === 'allow' ? 'approved' : 'denied', exit_code: chosen === 'allow' ? 0 : 1 },
      });
      update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `perm:${chosen}` } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (firstText.includes('ask-clock')) {
      const r1 = await askClient('session/request_permission', {
        sessionId: sid,
        toolCall: { toolCallId: 'call-clock-1', name: 'mcp_pal_time_now', args: { toolSummary: 'Get time' }, status: 'pending', kind: 'other', title: 'Run mcp_pal_time_now' },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
      });
      const r2 = await askClient('session/request_permission', {
        sessionId: sid,
        toolCall: { toolCallId: 'call-timer-1', name: 'mcp_pal_timer_start', args: { minutes: 1, label: 'x', toolSummary: 'Start timer' }, status: 'pending', kind: 'other', title: 'Run mcp_pal_timer_start' },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
      });
      update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `clock:${r1?.outcome?.optionId},timer:${r2?.outcome?.optionId}` } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (firstText.endsWith('subagents')) {
      update(sid, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Planning subagents' } });
      update(sid, { sessionUpdate: 'tool_call', toolCallId: 'call-steps', name: 'update_steps', args: { steps: [{ title: 'Inspect', status: 'in_progress' }] }, status: 'in_progress', kind: 'other' });
      update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'call-steps', name: 'update_steps', args: { steps: [{ title: 'Inspect', status: 'done' }] }, status: 'completed', kind: 'other' });
      update(sid, { sessionUpdate: 'tool_call', toolCallId: 'call-sub-a', name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Worker A', Prompt: 'Inspect A' }, status: 'in_progress', kind: 'other' });
      update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'call-sub-a', name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Worker A', Prompt: 'Inspect A' }, status: 'completed', rawOutput: { conversationId: 'sub-a' } });
      update(sid, { sessionUpdate: 'tool_call', toolCallId: 'call-sub-b', name: 'invoke_subagent', args: { TypeName: 'self', Role: 'Worker B', Prompt: 'Inspect B' }, status: 'in_progress', kind: 'other' });
      update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'call-sub-b', name: 'invoke_subagent', args: { TypeName: 'self', Role: 'Worker B', Prompt: 'Inspect B' }, status: 'completed', rawOutput: { conversationId: 'sub-b' } });
      update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Launched workers.' } });
      update(sid, { sessionUpdate: 'tool_call', toolCallId: 'call-cmd', name: 'run_command', args: { CommandLine: 'npm test' }, status: 'in_progress', kind: 'execute' });
      update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'call-cmd', name: 'run_command', args: { CommandLine: 'npm test' }, status: 'completed', durationMs: 250, rawOutput: { output: 'ok', exit_code: 0 } });
      update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'call-kill', name: 'manage_subagents', args: { Action: 'kill', ConversationIds: ['sub-a'] }, status: 'completed' });
      update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'All workers finished.' } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (firstText.endsWith('large-command')) {
      const cmd = "python3 - <<'PY'\n" + '# "Sincronización · 中文文本"\n'.repeat(400) + 'print("ok")\nPY\n';
      update(sid, { sessionUpdate: 'tool_call', toolCallId: 'call-large-cmd', name: 'run_command', args: { CommandLine: cmd }, status: 'in_progress', kind: 'execute' });
      update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'call-large-cmd', name: 'run_command', status: 'completed', rawOutput: { output: 'ok', exit_code: 0 } });
      update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Large command done' } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (images.length > 0) {
      update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Got ${images.length} image(s): ${images.map(i => i.mimeType).join(',')}` } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } });
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'there' } });
    update(sid, { sessionUpdate: 'tool_call', toolCallId: 'call-read-1', name: 'read_file', args: { Path: '/tmp/sample.txt' }, status: 'in_progress', kind: 'read' });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'call-read-1', name: 'read_file', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'done' } }] });
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Finished' } });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
}
