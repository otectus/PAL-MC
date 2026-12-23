import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import { buildIdentity } from './build-info.ts';
import { actionDefinitions, exec } from './desktop.ts';
import { cliBypassArgs } from './permissions.ts';
import { defaultAssistantName, defaultPersonality, personalityInstructions } from './personality.ts';
import { AgentThrottle, mcpConfig, memoryInstructions, providerExecutable, type Hooks } from './providers.ts';
import { antigravityLimit, type QuotaOutcome } from './quota.ts';
import { toolCall } from './tool-activity.ts';
import type { Adapter, ModelOption, SendOptions, Session, ToolActivity } from './types.ts';
import { RpcProcess, RpcResponseError } from './wire.ts';

function pinnedEffort(model: string = '') {
  return /-(low|medium|high|xhigh|max)$/.exec(model)?.[1];
}

const terminalAgentStatuses = new Set(['completed', 'failed', 'interrupted', 'closed']);
const maxImageBytes = 20 * 1024 * 1024;
const maxPermissionDetailChars = 100_000;

function effortLabel(id: string) {
  return id === 'xhigh' ? 'Extra high' : id[0].toUpperCase() + id.slice(1);
}

export function antigravityModels(output: string): ModelOption[] {
  return output.split(/\r?\n/).flatMap(line => {
    const [id, label] = line.split('\t');
    const fixed = pinnedEffort(id);
    if (!id || !label || !/^[\w.:-]+$/.test(id)) return [];
    const efforts = (fixed ? [fixed] : ['low', 'medium', 'high']).map(value => ({
      id: value,
      displayName: effortLabel(value),
    }));
    return [{
      id,
      displayName: label.trim(),
      description: 'AntiGravity CLI',
      efforts,
      defaultEffort: fixed || '',
      isDefault: false,
      inputModalities: ['text', 'image'],
      capabilities: ['vision', 'tools'],
    }];
  });
}

function resultError(value: unknown) {
  let message = typeof value === 'string'
    ? value
    : value && typeof value === 'object' && 'message' in value && typeof (value as any).message === 'string'
      ? (value as any).message
      : '';
  if (message.startsWith('{')) {
    try {
      const parsed = JSON.parse(message);
      if (parsed && typeof parsed === 'object' && 'message' in parsed) {
        message = typeof parsed.message === 'string' ? parsed.message : '';
      }
    } catch {}
  }
  return message
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
    .replace(/\bBearer\s+[^\s,;"']+/gi, 'Bearer [redacted]')
    .replace(/\b((?:access_token|refresh_token|api_key|apiKey|authorization)["']?\s*[:=]\s*["']?)[^\s,;"'}]+/gi, '$1[redacted]')
    .trim()
    .slice(0, 2000);
}

function imageMimeType(bytes: Buffer): 'image/png' | 'image/jpeg' | 'image/webp' {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  throw new Error('Unsupported image attachment');
}

export function antigravityImageBlock(path: string): { type: 'image'; data: string; mimeType: string } {
  const bytes = readFileSync(path);
  if (bytes.length > maxImageBytes) throw new Error('Image attachment must be smaller than 20 MiB');
  const mimeType = imageMimeType(bytes);
  return { type: 'image', data: bytes.toString('base64'), mimeType };
}

function toolArgs(update: any): Record<string, any> {
  if (update?.args && typeof update.args === 'object' && !Array.isArray(update.args)) return update.args;
  if (update?.rawInput && typeof update.rawInput === 'object' && !Array.isArray(update.rawInput)) return update.rawInput;
  if (update?.tool_info?.parameters && typeof update.tool_info.parameters === 'object') return update.tool_info.parameters;
  if (update?.tool_info && typeof update.tool_info === 'object') return update.tool_info;
  return {};
}

function mapToolStatus(status: unknown, hasError: boolean): ToolActivity['status'] {
  if (hasError) return 'failed';
  switch (String(status || '').toLowerCase()) {
    case 'pending': return 'pending';
    case 'completed':
    case 'done': return 'completed';
    case 'failed':
    case 'error': return 'failed';
    case 'cancelled':
    case 'canceled':
    case 'declined': return 'declined';
    default: return 'started';
  }
}

export function antigravityToolActivity(update: any): ToolActivity {
  const raw = toolArgs(update);
  const locationPath = Array.isArray(update?.locations)
    ? update.locations.find((loc: any) => typeof loc?.path === 'string' && loc.path)?.path
    : undefined;
  const args = {
    ...raw,
    command: raw.command ?? raw.CommandLine,
    path: raw.path ?? raw.file_path ?? raw.Path ?? raw.AbsolutePath ?? raw.TargetFile ?? raw.DirectoryPath ?? raw.SearchPath ?? locationPath,
    query: raw.query ?? raw.Query ?? raw.Pattern,
    pattern: raw.pattern ?? raw.Pattern,
    url: raw.url ?? raw.Url ?? raw.URL,
    description: raw.description ?? raw.Description ?? raw.toolSummary ?? raw.Role ?? update?.title,
  };
  const name = update?.name || update?.tool_name || update?.title || 'Tool';
  const hasError = Boolean(update?.tool_info?.error || update?.rawOutput?.error || update?.status === 'failed' || update?.status === 'error');
  const info = toolCall(name, args, mapToolStatus(update?.status ?? update?.state, hasError));
  if (update?.kind === 'read') info.action = 'read';
  else if (update?.kind === 'search') info.action = 'search';
  if (Number.isSafeInteger(update?.rawOutput?.exit_code)) info.exitCode = update.rawOutput.exit_code;
  if (typeof update?.durationMs === 'number' && Number.isFinite(update.durationMs) && update.durationMs >= 0) {
    info.durationMs = Math.round(update.durationMs);
  } else if (typeof update?.duration_seconds === 'number' && Number.isFinite(update.duration_seconds) && update.duration_seconds >= 0) {
    info.durationMs = Math.round(update.duration_seconds * 1000);
  }
  return info;
}

function formatToolText(update: any): string {
  const name = String(update?.name || update?.tool_name || update?.title || 'Tool');
  const raw = toolArgs(update);
  if (name === 'update_steps' && Array.isArray(raw.steps)) {
    const lines = raw.steps.map((s: any) => {
      const mark = s?.status === 'done' ? '[x]' : s?.status === 'in_progress' ? '[>]' : s?.status === 'failed' ? '[!]' : s?.status === 'skipped' ? '[-]' : '[ ]';
      return `${mark} ${String(s?.title || '')}`;
    });
    return `${name}\n${lines.join('\n')}`;
  }
  const parts: string[] = [];
  if (Array.isArray(update?.content)) {
    for (const item of update.content) {
      if (item?.type === 'diff') {
        const path = item.path || raw.Path || raw.path || '';
        const oldText = typeof item.oldText === 'string' ? item.oldText : '';
        const newText = typeof item.newText === 'string' ? item.newText : '';
        parts.push([path ? `diff ${path}` : 'diff', oldText ? `- ${oldText.slice(0, 2000)}` : '', newText ? `+ ${newText.slice(0, 2000)}` : ''].filter(Boolean).join('\n'));
      } else if (item?.type === 'content' && item.content?.type === 'text' && typeof item.content.text === 'string') {
        parts.push(item.content.text);
      } else if (item?.type === 'text' && typeof item.text === 'string') {
        parts.push(item.text);
      }
    }
  }
  if (!parts.length && typeof update?.rawOutput?.output === 'string' && update.rawOutput.output.trim()) {
    parts.push(update.rawOutput.output);
  } else if (!parts.length && typeof update?.rawOutput === 'string' && update.rawOutput.trim()) {
    parts.push(update.rawOutput);
  }
  const body = parts.length ? parts.join('\n') : JSON.stringify(raw);
  return `${name}\n${body.slice(0, 16000)}`;
}

export function antigravityPermissionPrompt(params: any) {
  const tc = params?.toolCall || {};
  const name = String(tc.name || tc.title || 'tool');
  const raw = toolArgs(tc);
  const options: any[] = Array.isArray(params?.options) ? params.options : [];
  const allowOption = options.find(o => o?.kind === 'allow_once') || options.find(o => o?.kind === 'allow_always') || options.find(o => o?.optionId === 'allow');
  const denyOption = options.find(o => o?.kind === 'reject_once') || options.find(o => o?.kind === 'reject_always') || options.find(o => o?.optionId === 'deny');

  let kind: 'provider' | 'cli' | 'desktop' = 'provider';
  if (name.startsWith('mcp_pal_')) {
    const matched = actionDefinitions.find(d => `mcp_pal_${d.name.replaceAll('.', '_')}` === name);
    if (matched) kind = matched.category === 'scripts' ? 'cli' : 'desktop';
  }

  let title = `Allow AntiGravity to use ${name}?`;
  const lines: string[] = [];
  if (name === 'run_command' || tc.kind === 'execute') {
    title = 'Allow this command?';
    const cmd = raw.command ?? raw.CommandLine;
    const cwd = raw.cwd ?? raw.Cwd;
    const summary = raw.toolSummary ?? raw.description ?? raw.Description;
    if (cmd) lines.push(String(cmd));
    if (cwd) lines.push(String(cwd));
    if (summary && summary !== cmd) lines.push(String(summary));
  } else if (['edit_file', 'write_file', 'replace_file_content', 'multi_replace_file_content'].includes(name) || tc.kind === 'edit') {
    title = 'Allow file changes?';
    const target = raw.path ?? raw.file_path ?? raw.Path ?? raw.AbsolutePath ?? raw.TargetFile ?? tc.locations?.[0]?.path;
    if (target) lines.push(String(target));
    if (typeof raw.Target === 'string' || typeof raw.Replacement === 'string') {
      if (raw.Target) lines.push(`- ${String(raw.Target).slice(0, 8000)}`);
      if (raw.Replacement) lines.push(`+ ${String(raw.Replacement).slice(0, 8000)}`);
    } else if (typeof raw.CodeContent === 'string') {
      lines.push(raw.CodeContent.slice(0, 16000));
    } else if (typeof raw.Content === 'string') {
      lines.push(raw.Content.slice(0, 16000));
    } else if (Object.keys(raw).length) {
      lines.push(JSON.stringify(raw, null, 2));
    }
  } else {
    if (tc.title && tc.title !== name && !String(tc.title).startsWith('Run ')) lines.push(String(tc.title));
    if (Object.keys(raw).length) lines.push(JSON.stringify(raw, null, 2));
  }

  const detail = lines.join('\n').slice(0, maxPermissionDetailChars);
  const choices = [
    ...(allowOption ? ['allow'] : []),
    ...(denyOption ? ['deny'] : []),
    'cancel',
  ];
  return { kind, title, detail, choices, allowOption, denyOption, name };
}

function mcpServersForSession(hooks: Hooks, session: Session) {
  if (session.temporary) return [];
  const cfg = mcpConfig(hooks.token, session.id);
  const env = Object.entries({ ...cfg.env, PAL_MCP_NO_APPROVE: '1' }).map(([name, value]) => ({ name, value: String(value) }));
  return [{ name: 'pal', command: cfg.command, args: cfg.args, env }];
}

function extractConversationId(value: unknown): string | undefined {
  if (!value) return undefined;
  if (typeof value === 'string') {
    const match = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i.exec(value);
    return match?.[1];
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, any>;
    for (const key of ['conversationId', 'conversation_id', 'sessionId', 'session_id', 'id']) {
      if (typeof obj[key] === 'string' && obj[key].trim()) return obj[key].trim();
    }
    if (typeof obj.output === 'string') return extractConversationId(obj.output);
    if (Array.isArray(obj)) {
      for (const item of obj) {
        const found = extractConversationId(item);
        if (found) return found;
      }
    } else {
      for (const entry of Object.values(obj)) {
        const found = extractConversationId(entry);
        if (found) return found;
      }
    }
  }
  return undefined;
}

export async function antigravityHistory(signal?: AbortSignal) {
  signal?.throwIfAborted();
  const proc = new RpcProcess(providerExecutable('antigravity'), ['acp'], homedir(), process.env, { jsonrpc: true });
  proc.on('fault', () => {});
  const abort = () => { void proc.close().catch(() => {}); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    await proc.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'pal-history', title: 'PAL', version: buildIdentity().version },
    }, 20000);
    signal?.throwIfAborted();
    const res = await proc.request('session/list', {}, 20000);
    signal?.throwIfAborted();
    const list = Array.isArray(res?.sessions) ? res.sessions : [];
    return list
      .filter((s: any) => typeof s?.sessionId === 'string' && s.sessionId && typeof s?.cwd === 'string' && isAbsolute(s.cwd))
      .map((s: any) => ({
        provider: 'antigravity',
        nativeId: s.sessionId,
        cwd: s.cwd,
        title: String(s.title || s.sessionId).slice(0, 100),
        mode: 'historical',
      }));
  } finally {
    signal?.removeEventListener('abort', abort);
    await proc.close().catch(() => {});
  }
}

/** Persistent ACP adapter for AntiGravity (`agy acp`), supporting images, interactive approvals, MCP tools, and session reuse. */
export class AntigravityAdapter implements Adapter {
  process?: RpcProcess;
  sessionId = '';
  task?: Promise<void>;
  activeTurn = false;
  stopping = false;
  intentional = false;
  released = false;
  cleanupFailed = false;
  appliedSystemPrompt = '';
  appliedBypass = false;
  appliedModel = '';
  appliedEffort = '';
  supportsSystemPromptAppend = true;
  supportsImagePrompt = true;

  readonly session: Session;
  readonly hooks: Hooks;
  agents = new Map<string, { name: string; status: string; task?: string; detail?: string; parentId?: string }>();
  subagentAliases = new Map<string, string>();
  agentThrottle = new AgentThrottle((id, data) => this.hooks.event({ type: 'agent', id, data }));

  private turnState?: {
    accept: () => void;
    accepted: boolean;
    currentMsgId: string;
    replies: Map<string, string>;
    completedMsgIds: Set<string>;
    toolCalls: Map<string, any>;
    settled: boolean;
  };

  constructor(session: Session, hooks: Hooks) {
    this.session = session;
    this.hooks = hooks;
  }

  emitAgent(id: string, data: Partial<{ name: string; status: string; task: string; detail: string; parentId: string }>) {
    if (!id) return;
    const previous = this.agents.get(id);
    if (previous && terminalAgentStatuses.has(previous.status) && data.status && !terminalAgentStatuses.has(data.status)) return;
    const next = {
      name: data.name || previous?.name || `Agent ${id.slice(0, 8)}`,
      status: data.status || previous?.status || 'running',
      ...(data.task !== undefined || previous?.task !== undefined ? { task: data.task ?? previous?.task } : {}),
      ...(data.detail !== undefined || previous?.detail !== undefined ? { detail: data.detail ?? previous?.detail } : {}),
      ...(data.parentId !== undefined || previous?.parentId !== undefined ? { parentId: data.parentId ?? previous?.parentId } : {}),
    };
    this.agents.set(id, next);
    this.agentThrottle.push(id, previous, next, next);
  }

  finishLiveAgents(status: 'completed' | 'interrupted' | 'failed' | 'closed', detail?: string) {
    for (const [id, agent] of this.agents) {
      if (!terminalAgentStatuses.has(agent.status)) {
        this.emitAgent(id, { status, ...(detail !== undefined ? { detail } : {}) });
      }
    }
  }

  hasLiveAgents() {
    return [...this.agents.values()].some(agent => !terminalAgentStatuses.has(agent.status));
  }

  private systemPromptText() {
    const behavior = this.hooks.behavior?.() ?? personalityInstructions(this.hooks.personality?.() ?? defaultPersonality, this.hooks.assistantName?.() ?? defaultAssistantName);
    const memory = (this.hooks.memoryGuidance?.() ?? true) ? memoryInstructions : '';
    const temporal = this.hooks.temporalGuidance?.() || '';
    return [behavior, memory, temporal].filter(Boolean).join('\n\n');
  }

  private checkEffortConflict() {
    const fixed = pinnedEffort(this.session.model);
    if (fixed && this.session.effort && this.session.effort !== fixed) {
      throw new Error(`AntiGravity model ${this.session.model} selects ${fixed} effort and cannot use ${this.session.effort}. Open Model and choose Provider default or ${fixed} effort.`);
    }
    return fixed;
  }

  async preflight(images: string[]) {
    if (this.hooks.restrictive) {
      throw new Error('AntiGravity is available on the desktop and for full-access phones only; its CLI cannot confirm PAL’s limited-phone restricted execution policy');
    }
    this.checkEffortConflict();
    for (const path of images) antigravityImageBlock(path);
  }

  private flushOpenMessage() {
    const state = this.turnState;
    if (!state || !state.currentMsgId) return;
    const text = state.replies.get(state.currentMsgId);
    if (text && !state.completedMsgIds.has(state.currentMsgId)) {
      state.completedMsgIds.add(state.currentMsgId);
      this.hooks.event({ type: 'message', id: state.currentMsgId, text });
    }
    state.currentMsgId = '';
  }

  private handleUpdate(params: any) {
    const state = this.turnState;
    if (!state || state.settled) return;
    const update = params?.update;
    if (!update || typeof update !== 'object') return;
    state.accept();

    const kind = update.sessionUpdate;
    if (kind === 'agent_message_chunk') {
      const text = update.content?.type === 'text' ? update.content.text : typeof update.content === 'string' ? update.content : '';
      if (typeof text === 'string' && text) {
        if (!state.currentMsgId) state.currentMsgId = randomUUID();
        state.replies.set(state.currentMsgId, (state.replies.get(state.currentMsgId) || '') + text);
        this.hooks.event({ type: 'delta', id: state.currentMsgId, text });
      }
      return;
    }
    if (kind === 'agent_thought_chunk') {
      this.hooks.event({ type: 'activity', text: 'thinking' });
      return;
    }
    if (kind === 'plan') {
      this.hooks.event({ type: 'activity', text: 'planning' });
      return;
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      this.flushOpenMessage();
      const toolCallId = String(update.toolCallId || randomUUID());
      const prev = state.toolCalls.get(toolCallId) || {};
      const merged = {
        ...prev,
        ...update,
        args: update.args ?? prev.args,
        rawInput: update.rawInput ?? prev.rawInput,
        locations: update.locations ?? prev.locations,
      };
      state.toolCalls.set(toolCallId, merged);

      const toolName = String(merged.name || '');
      const raw = toolArgs(merged);
      const status = String(merged.status || '').toLowerCase();

      if (toolName === 'invoke_subagent') {
        const role = (typeof raw.Role === 'string' && raw.Role.trim()) || (typeof raw.TypeName === 'string' && raw.TypeName.trim()) || 'AntiGravity subagent';
        const task = typeof raw.Prompt === 'string' && raw.Prompt.trim() ? raw.Prompt.trim() : undefined;
        const typeNote = raw.Role && raw.TypeName && raw.Role !== raw.TypeName ? String(raw.TypeName) : undefined;
        const extractedId = extractConversationId(merged.rawOutput) || extractConversationId(merged.content);
        const mappedId = this.subagentAliases.get(toolCallId) || extractedId;
        if (extractedId) {
          this.subagentAliases.set(toolCallId, extractedId);
          this.subagentAliases.set(extractedId, extractedId);
        }

        if (status === 'completed' || status === 'done') {
          this.emitAgent(mappedId || toolCallId, { name: role, task, status: 'running', detail: typeNote });
        } else if (status === 'failed' || status === 'error') {
          this.emitAgent(mappedId || toolCallId, { name: role, task, status: 'failed', detail: resultError(merged.rawOutput) || typeNote });
        } else {
          if (mappedId) this.emitAgent(mappedId, { name: role, task, status: 'starting', detail: typeNote });
          this.hooks.event({ type: 'activity', text: 'delegating' });
        }
        return;
      }

      if (toolName === 'manage_subagents' && (status === 'completed' || status === 'done')) {
        if (raw.Action === 'kill_all') {
          this.finishLiveAgents('closed', 'Stopped by parent');
        } else if (raw.Action === 'kill' && Array.isArray(raw.ConversationIds)) {
          for (const target of raw.ConversationIds) {
            const resolved = typeof target === 'string' ? (this.subagentAliases.get(target) || target) : '';
            if (resolved && this.agents.has(resolved)) {
              this.emitAgent(resolved, { status: 'closed', detail: 'Stopped by parent' });
            }
          }
        }
        return;
      }

      if (toolName === 'send_message') {
        const recipient = typeof raw.Recipient === 'string' ? (this.subagentAliases.get(raw.Recipient) || raw.Recipient) : '';
        if (recipient && this.agents.has(recipient)) {
          this.emitAgent(recipient, { status: 'running' });
          this.hooks.event({ type: 'activity', text: 'delegating' });
        }
      }

      const activity = antigravityToolActivity(merged);
      const command = raw.CommandLine ?? raw.command;
      this.hooks.event({
        type: 'tool',
        id: toolCallId,
        text: formatToolText(merged),
        toolActivity: activity,
        data: {
          ...merged,
          ...(typeof command === 'string' && command ? { command } : {}),
          ...(activity.exitCode !== undefined ? { exitCode: activity.exitCode } : {}),
        },
      });
      if (toolName === 'update_steps') {
        this.hooks.event({ type: 'activity', text: 'planning' });
      }
    }
  }

  private async handleServerRequest(owner: RpcProcess, msg: any) {
    const reply = (payload: unknown) => {
      if (owner === this.process && !this.intentional && !owner.closed) {
        try { owner.write({ jsonrpc: '2.0', id: msg.id, ...(payload as object) }); } catch {}
      }
    };

    if (msg.method !== 'session/request_permission') {
      reply({ error: { code: -32601, message: `Unsupported ACP client request: ${msg.method}` } });
      return;
    }

    const state = this.turnState;
    if (state) state.accept();

    const prompt = antigravityPermissionPrompt(msg.params);
    if ((prompt.name === 'mcp_pal_time_now' || prompt.name === 'mcp_pal_time_elapsed') && this.hooks.allowClockTool) {
      const cleanArgs = { ...toolArgs(msg.params?.toolCall) };
      delete cleanArgs.toolSummary;
      if (this.hooks.allowClockTool(prompt.name, cleanArgs) && prompt.allowOption?.optionId) {
        reply({ result: { outcome: { outcome: 'selected', optionId: prompt.allowOption.optionId } } });
        return;
      }
    }

    let answer: any = { choice: 'deny' };
    try {
      answer = await this.hooks.approve({
        nativeRequestId: msg.id,
        nativeThreadId: this.sessionId || this.session.nativeId || undefined,
        kind: prompt.kind,
        title: prompt.title,
        detail: prompt.detail,
        choices: prompt.choices,
      });
    } catch {
      answer = { choice: 'deny' };
    }

    if (answer?.resolved || this.stopping || this.released || owner !== this.process || owner.closed) {
      reply({ result: { outcome: { outcome: 'cancelled' } } });
      return;
    }

    const allowGranted = answer?.choice === 'allow' && (!answer.automatic || this.hooks.automaticApprovalValid?.(prompt.kind) === true);
    if (allowGranted && prompt.allowOption?.optionId) {
      reply({ result: { outcome: { outcome: 'selected', optionId: prompt.allowOption.optionId } } });
    } else if (answer?.choice === 'cancel' || !prompt.denyOption?.optionId) {
      reply({ result: { outcome: { outcome: 'cancelled' } } });
    } else {
      reply({ result: { outcome: { outcome: 'selected', optionId: prompt.denyOption.optionId } } });
    }
  }

  private async closeCurrentProcess() {
    const old = this.process;
    if (!old) return;
    this.intentional = true;
    try {
      if (!old.closed && this.sessionId) {
        await old.request('session/close', { sessionId: this.sessionId }, 3000).catch(() => {});
      }
      await old.close();
      if (this.process === old) {
        this.process = undefined;
        this.sessionId = '';
        this.cleanupFailed = false;
      }
    } finally {
      if (!this.released) this.intentional = false;
    }
  }

  private async applyModelAndEffort(proc: RpcProcess, sessionId: string, fixedEffort?: string) {
    const model = this.session.model || '';
    const effort = fixedEffort ? '' : (this.session.effort || '');
    if (model && model !== this.appliedModel) {
      await proc.request('session/set_model', { sessionId, modelId: model }, 20000);
      this.appliedModel = model;
    }
    if (effort && effort !== this.appliedEffort) {
      await proc.request('session/set_config_option', { sessionId, configId: 'thought_level', value: effort }, 20000);
      this.appliedEffort = effort;
    } else if (!effort) {
      this.appliedEffort = '';
    }
  }

  private async ensureSession(systemPrompt: string, bypass: boolean, fixedEffort?: string) {
    if (this.process && !this.process.closed && this.sessionId && systemPrompt === this.appliedSystemPrompt && bypass === this.appliedBypass) {
      await this.applyModelAndEffort(this.process, this.sessionId, fixedEffort);
      return this.process;
    }

    if (this.process) await this.closeCurrentProcess();
    if (this.released) throw new Error('This AntiGravity session was closed; start the turn again');

    const args = ['acp', ...(bypass ? cliBypassArgs('antigravity') : [])];
    const proc = new RpcProcess(providerExecutable('antigravity'), args, this.session.cwd, process.env, { jsonrpc: true });
    this.process = proc;
    this.sessionId = '';
    this.appliedModel = '';
    this.appliedEffort = '';

    proc.on('message', msg => {
      if (this.process !== proc || this.intentional) return;
      if (msg.method === 'session/update') {
        this.handleUpdate(msg.params);
      } else if (msg.id !== undefined && msg.method) {
        void this.handleServerRequest(proc, msg);
      }
    });

    proc.on('fault', err => {
      if (this.process !== proc || this.intentional) return;
      if (!this.activeTurn) {
        if (!this.cleanupFailed) { this.process = undefined; this.sessionId = ''; }
        return;
      }
      this.onProcessDrop(proc, err);
    });

    proc.on('exit', () => {
      if (this.process !== proc || this.intentional) return;
      if (!this.activeTurn) {
        if (!this.cleanupFailed) { this.process = undefined; this.sessionId = ''; }
        return;
      }
      this.onProcessDrop(proc);
    });

    try {
      const init = await proc.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'pal', title: 'PAL', version: buildIdentity().version },
      }, 20000);
      const caps = init?.agentCapabilities || {};
      this.supportsSystemPromptAppend = Boolean(caps?._meta?.antigravity?.systemPrompt?.append);
      this.supportsImagePrompt = caps?.promptCapabilities?.image !== false;

      const mcpServers = mcpServersForSession(this.hooks, this.session);
      const sessionMeta = this.supportsSystemPromptAppend && systemPrompt
        ? { _meta: { antigravity: { systemPrompt: { append: systemPrompt } } } }
        : {};

      let res: any;
      if (this.session.nativeId) {
        const resumeParams = { sessionId: this.session.nativeId, cwd: this.session.cwd, mcpServers, ...sessionMeta };
        try {
          res = await proc.request('session/resume', resumeParams, 30000);
        } catch (err: any) {
          if (err instanceof RpcResponseError && /not found|unsupported|-32601/i.test(err.message)) {
            res = await proc.request('session/load', resumeParams, 30000);
          } else {
            throw err;
          }
        }
      } else {
        res = await proc.request('session/new', { cwd: this.session.cwd, mcpServers, ...sessionMeta }, 30000);
      }

      const sid = res?.sessionId || this.session.nativeId;
      if (typeof sid !== 'string' || !sid) throw new Error('AntiGravity ACP did not return a session ID');
      this.sessionId = sid;
      if (this.session.nativeId !== sid) {
        this.session.nativeId = sid;
        this.hooks.native(sid);
      }
      this.appliedSystemPrompt = systemPrompt;
      this.appliedBypass = bypass;
      await this.applyModelAndEffort(proc, sid, fixedEffort);
      return proc;
    } catch (error) {
      this.intentional = true;
      await proc.close().catch(() => {});
      if (this.process === proc) { this.process = undefined; this.sessionId = ''; }
      if (!this.released) this.intentional = false;
      throw error;
    }
  }

  private dropTurn?: (proc: RpcProcess, error?: unknown) => void;
  private onProcessDrop(proc: RpcProcess, error?: unknown) {
    this.dropTurn?.(proc, error);
  }

  async send(text: string, images: string[] = [], options: SendOptions = {}) {
    if (this.released) throw new Error('This AntiGravity session was closed; start the turn again');
    if (this.activeTurn || this.task) throw new Error('This AntiGravity session is busy');
    if (this.cleanupFailed && this.process) {
      throw new Error('The previous AntiGravity process needs to be stopped before starting another turn');
    }
    if (this.hooks.restrictive) {
      throw new Error('AntiGravity is available on the desktop and for full-access phones only; its CLI cannot confirm PAL’s limited-phone restricted execution policy');
    }

    const fixedEffort = this.checkEffortConflict();
    const imageBlocks = images.map(antigravityImageBlock);
    const systemPrompt = this.systemPromptText();
    const bypass = this.hooks.bypassCliPermissions?.() === true;

    options.beforeAccept?.();
    this.stopping = false;
    this.agents.clear();
    this.subagentAliases.clear();
    this.agentThrottle.clear();

    const proc = await this.ensureSession(systemPrompt, bypass, fixedEffort);
    if (imageBlocks.length && !this.supportsImagePrompt) {
      throw new Error('This AntiGravity CLI version does not advertise image prompt support');
    }

    const time = this.hooks.temporal?.(this.supportsSystemPromptAppend ? 'turn context' : 'prepended to the message');
    const mainText = this.supportsSystemPromptAppend
      ? text
      : [systemPrompt, text].filter(Boolean).join('\n\n');
    const prompt: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = [
      { type: 'text', text: mainText },
    ];
    if (time) prompt.push({ type: 'text', text: time });
    prompt.push(...imageBlocks);

    let resolveAccepted!: () => void;
    let rejectAccepted!: (error: unknown) => void;
    const acceptance = new Promise<void>((resolve, reject) => {
      resolveAccepted = resolve;
      rejectAccepted = reject;
    });
    void acceptance.catch(() => {});

    const state: NonNullable<AntigravityAdapter['turnState']> = this.turnState = {
      accepted: false,
      currentMsgId: '',
      replies: new Map<string, string>(),
      completedMsgIds: new Set<string>(),
      toolCalls: new Map<string, any>(),
      settled: false,
      accept: () => {
        if (state.accepted) return;
        state.accepted = true;
        options.onAccepted?.();
        options.acknowledged?.();
        resolveAccepted();
      },
    };

    this.activeTurn = true;
    let resolveTask!: () => void;
    this.task = new Promise<void>(resolve => { resolveTask = resolve; });

    const settle = (event: { type: string; text?: string; data?: any }, agentEndStatus?: 'completed' | 'interrupted' | 'failed' | 'closed', agentEndDetail?: string, dropProc = false) => {
      if (state.settled) return;
      state.settled = true;
      this.activeTurn = false;
      this.dropTurn = undefined;
      this.flushOpenMessage();

      const endStatus = event.type === 'complete' ? 'completed' : event.type === 'interrupted' ? 'interrupted' : (agentEndStatus ?? 'failed');
      const endDetail = event.type === 'interrupted' ? (agentEndDetail ?? 'Interrupted') : agentEndDetail;
      this.finishLiveAgents(endStatus, endDetail);
      this.agentThrottle.flushAll();

      if (!state.accepted) rejectAccepted(new Error(event.text || 'AntiGravity did not accept the turn'));

      void (async () => {
        let finalEvent = event;
        if (dropProc && this.process === proc) {
          this.intentional = true;
          try {
            await proc.close();
            if (this.process === proc) { this.process = undefined; this.sessionId = ''; this.cleanupFailed = false; }
          } catch (cleanupErr) {
            this.cleanupFailed = true;
            finalEvent = { type: 'error', text: `AntiGravity finished, but process cleanup could not be confirmed: ${resultError(cleanupErr) || 'unknown error'}` };
          } finally {
            if (!this.released) this.intentional = false;
          }
        }
        this.turnState = undefined;
        this.task = undefined;
        this.hooks.event(finalEvent);
        resolveTask();
      })();
    };

    this.dropTurn = (droppedProc, dropErr) => {
      if (droppedProc !== proc || state.settled) return;
      if (this.stopping) {
        settle({ type: 'interrupted', text: 'interrupted' }, 'interrupted', 'Interrupted', true);
        return;
      }
      const detail = resultError(dropErr instanceof Error ? dropErr.message : '') || resultError(proc.stderr);
      settle({
        type: 'error',
        text: detail ? `AntiGravity exited before completing its response: ${detail}` : 'AntiGravity exited before completing its response. Check agy authentication and permissions.',
      }, 'interrupted', 'Provider process ended before a final task status', true);
    };

    const promptPromise = proc.request('session/prompt', { sessionId: this.sessionId, prompt }, 0, () => {
      options.onDispatched?.();
    });

    void promptPromise.then(
      result => {
        if (state.settled) return;
        const stopReason = String(result?.stopReason || '').toLowerCase();
        if (this.stopping || ['cancelled', 'canceled', 'interrupted'].includes(stopReason)) {
          settle({ type: 'interrupted', text: 'interrupted' });
          return;
        }
        state.accept();
        settle({ type: 'complete' });
      },
      async error => {
        if (state.settled) return;
        if (this.stopping) {
          settle({ type: 'interrupted', text: 'interrupted' });
          return;
        }
        if (!state.accepted && error instanceof RpcResponseError) options.onRejected?.();
        const detail = resultError(error instanceof Error ? error.message : String(error)) || resultError(proc.stderr);
        if (/(?:resource_exhausted|rate[ _-]?limit|usage[ _-]?limit|quota|too many requests|\b429\b|5-?hour limit|weekly limit|spend|credits)/i.test(detail)) {
          let usageJson: unknown;
          try {
            const usageOut = await exec(providerExecutable('antigravity'), ['usage', '--json'], { timeout: 10000 });
            usageJson = JSON.parse(usageOut.stdout);
          } catch {}
          const parsed = antigravityLimit(usageJson, this.session.model, detail);
          if (parsed && 'windows' in parsed) {
            const outcome: QuotaOutcome = {
              provider: 'antigravity',
              windows: parsed.windows,
              source: usageJson ? 'structured' : 'text',
              acknowledged: state.accepted,
              recorded: state.accepted,
              ...(detail ? { message: detail } : {}),
            };
            settle({ type: 'quota', text: detail || 'AntiGravity usage limit reached', data: outcome }, 'interrupted', 'Usage limit reached');
            return;
          }
        }
        settle({
          type: 'error',
          text: detail ? `AntiGravity failed: ${detail}` : 'AntiGravity returned no error details.',
        }, 'failed', 'Parent task failed');
      },
    );

    if (options.onAccepted) await acceptance;
  }

  async interrupt() {
    this.stopping = true;
    const proc = this.process, task = this.task;
    if (this.activeTurn && proc && !proc.closed && this.sessionId) {
      try { proc.notify('session/cancel', { sessionId: this.sessionId }); } catch {}
      if (task) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          task,
          new Promise<void>(resolve => { timer = setTimeout(resolve, 5000); timer.unref(); }),
        ]);
        if (timer) clearTimeout(timer);
      }
    }
    if (this.activeTurn && proc) {
      await proc.close();
      if (this.process === proc) { this.process = undefined; this.sessionId = ''; this.cleanupFailed = false; }
      await this.task;
    } else if (proc && this.cleanupFailed) {
      await proc.close();
      if (this.process === proc) { this.process = undefined; this.sessionId = ''; this.cleanupFailed = false; }
    }
  }

  async close() {
    this.released = true;
    this.intentional = true;
    this.stopping = true;
    this.agentThrottle.clear();
    const proc = this.process;
    if (proc) {
      try {
        if (!proc.closed && !this.activeTurn && this.sessionId) {
          await proc.request('session/close', { sessionId: this.sessionId }, 2000).catch(() => {});
        }
        await proc.close();
        if (this.process === proc) {
          this.process = undefined;
          this.sessionId = '';
          this.cleanupFailed = false;
        }
      } catch (error) {
        this.cleanupFailed = true;
        throw error;
      }
    }
    await this.task;
  }
}
