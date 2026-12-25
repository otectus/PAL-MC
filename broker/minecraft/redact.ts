/**
 * Removes private text from log lines, script text and exception messages before they are cached, shown in a
 * shared view or handed to a model. Versions, ids, class names and causes are kept: they are the evidence.
 */
import { homedir, userInfo } from 'node:os';
import { redactSecrets } from '../telemetry/protocol.ts';

const account = (() => { try { return userInfo().username; } catch { return ''; } })();
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const home = homedir(), homePattern = home && home !== '/' ? new RegExp(escaped(home) + '(?=/|\\b|$)', 'g') : null;
/** A mod is often named after its author's account: `com.name.mod` is a package, and evidence; `github.com/name` is not. */
const accountPattern = account.length >= 4 && account !== 'root' ? new RegExp('(?<![\\w-])(?<!(?<![\\w.-])(?:com|net|org|dev|io|me|xyz|gg|info|co|eu|de|uk)[./])' + escaped(account) + '(?![\\w-])', 'gi') : null;

export function redactText(value: string, limit = 400): string {
  let text = value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/§./g, '').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ');
  text = redactSecrets(text).text
    .replace(/(\[CHAT\]|\bchat:)\s*.*$/i, '$1 [chat hidden]').replace(/(^|[\s\]])<[A-Za-z0-9_]{3,16}>\s.*$/, '$1<player> [chat hidden]')
    .replace(/\b(Setting user|UUID of player|Session ID is|Logging in as|User Authenticator[^:]*|(?:name|player)=)[:\s]*\S+.*$/i, '$1 [hidden]')
    .replace(/(--(?:username|uuid|accessToken|xuid|clientId|userType|gameDir|assetsDir))[=,\s]+[^\s,\]]+/gi, '$1 [hidden]')
    .replace(/((?:password|passwd|secret|token|api[_-]?key|session)["']?\s*[:=]\s*["']?)[^\s"',;}]+/gi, '$1[REDACTED]')
    .replace(/([?&][^\s=&]{1,40}=)[^\s&"']+/g, '$1[hidden]')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '[uuid]')
    .replace(/\b[\w.+-]+@[\w-]+\.[a-z]{2,}\b/gi, '[email]')
    // Four dotted numbers are also how loaders write versions, so an address needs a port or a leading slash.
    .replace(/\/(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g, '/[address]').replace(/\b(?:\d{1,3}\.){3}\d{1,3}:\d{1,5}\b/g, '[address]')
    .replace(/\b(Connecting to|joining server|server address is)\s+\S+/gi, '$1 [address]');
  if (homePattern) text = text.replace(homePattern, '~');
  text = text.replace(/(^|[\s"'(=:,])(?:\/home|\/Users|\/root)\/[^\s"',;)\]]*?([^/\s"',;)\]]+)(?=[\s"',;)\]]|$)/g, '$1…/$2').replace(/\b[A-Z]:\\(?:[^\\\s"']+\\)*([^\\\s"']+)/g, '…/$1');
  if (accountPattern) text = text.replace(accountPattern, '[user]');
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
}
/** A remote address without the account, query, fragment or token that may be written into it. */
export function redactRemote(value: string): string {
  const text = value.trim();
  try { const url = new URL(text); return (url.protocol + '//' + url.host + url.pathname).slice(0, 400); } catch {}
  return text.replace(/^[^@\s/]+@/, '').replace(/[?#].*$/, '').slice(0, 400);
}
