import { redact } from './telemetry/protocol.ts';

/** Bound bytes on the wire before decoding JSON, base64 or media. Never echo an upstream error body. */
export async function responseBytes(response: Response, limit: number): Promise<Buffer> {
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel().catch(() => {});
    throw new Error(response.ok ? 'Missing or oversized provider response' : 'Provider returned HTTP ' + response.status);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > limit) throw new Error('Provider response exceeded its size limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks,size);
}
export async function responseJson(response: Response, limit = 2 * 1024 * 1024) {
  const bytes = await responseBytes(response,limit);
  try { return JSON.parse(bytes.toString('utf8')); }
  catch { throw new Error('The provider returned invalid JSON'); }
}

/** Reads at most `limit` bytes and lets the rest go, for text that is only looked at, such as an error. */
export async function firstBytes(response: Response, limit: number): Promise<Buffer> {
  const chunks: Uint8Array[] = []; let size = 0;
  try { if (response.body) for await (const chunk of response.body) { chunks.push(chunk); size += chunk.byteLength; if (size >= limit) break; } } catch { /* What arrived is enough. */ }
  await response.body?.cancel().catch(() => {});
  return Buffer.concat(chunks, size).subarray(0, limit);
}
const secret = /((?:["']?)(?:[\w-]*(?:api[-_ ]?key|token|secret|password|credential|authorization)[\w-]*)["']?\s*(?:[:=]|\bis\b)\s*)(?:bearer\s+)?["']?[^\s"',;}]+/gi;
/**
 * One short line from the error a provider sent, or nothing. Only the shapes providers use are read: a text, an object
 * with a message, or a list of those. A page of HTML or other text is not repeated, credentials are taken out, and a
 * line that repeats part of what was sent is dropped as a whole.
 */
export function errorText(value: unknown, sent = '', known: string[] = []): string {
  let found: unknown = value;
  for (let depth = 0; depth < 4 && found && typeof found === 'object'; depth++) found = Array.isArray(found) ? found[0] : (found as any).message ?? (found as any).error ?? (found as any).detail;
  if (typeof found !== 'string') return '';
  let text = found.slice(0, 4000); for (const key of known) if (key.length >= 6) text = text.replaceAll(key, '[REDACTED]');
  text = redact(text.replace(secret, '$1[REDACTED]').replace(/\bbearer\s+\S+/gi, 'Bearer [REDACTED]')).replace(/\s+/g, ' ').trim();
  if (/<\/?[a-z!][^>]*>/i.test(text)) return '';
  if (sent) for (let at = 0; at + 24 <= text.length; at += 8) if (sent.includes(text.slice(at, at + 24)) || sent.includes(JSON.stringify(text.slice(at, at + 24)).slice(1, -1))) return '';
  return text.length > 300 ? text.slice(0, 299) + '…' : text;
}
/** What an unsuccessful response may say: its line, when it was JSON of a known shape, and the provider's own request ID. */
export async function errorDetail(response: Response, sent = '', known: string[] = []): Promise<string> {
  const bytes = await firstBytes(response, 65536), id = response.headers.get('x-request-id') || response.headers.get('request-id') || '';
  let text = ''; try { text = errorText(JSON.parse(bytes.toString('utf8')), sent, known); } catch { /* Not JSON: nothing of it is repeated. */ }
  return [text, /^[\w.:-]{4,80}$/.test(id) && !known.includes(id) ? `Request ${id}` : ''].filter(Boolean).join(' · ');
}
