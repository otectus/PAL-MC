/** Builds the one report shape every deeper analysis returns. Evidence is relative to a named target, never an absolute path. */
import { createHash } from 'node:crypto';
import type { Coverage } from './reader.ts';
import type { AnalysisReport, Finding, Span } from './types.ts';

export const reportLimits = { findings: 400, rows: 2000, evidence: 12, notes: 40 } as const;
const severities = { error: 0, warning: 1, info: 2 }, certainty = { verified: 0, likely: 1, possible: 2 };
/** Stable while the rule, its subject and the quoted evidence stay the same; line numbers alone do not change it. */
export const fingerprint = (rule: string, subject: string, evidence: Span[]) =>
  createHash('sha256').update(JSON.stringify([rule, subject, evidence.map(span => [span.target || '', span.path, span.member || '', span.digest || span.excerpt || ''])])).digest('hex').slice(0, 24);

type Draft = Omit<Finding, 'evidence' | 'fingerprint'> & { evidence?: (Span | null | undefined | false)[]; /** What the finding is about, for its fingerprint; the title when left out. */ subject?: string };
export class Report {
  readonly operation: string;
  private readonly found: Finding[] = []; private readonly tables: AnalysisReport['tables'] = []; private readonly notes = new Set<string>(); private readonly steps = new Set<string>(); private dropped = 0;
  data: Record<string, unknown> = {};
  constructor(operation: string) { this.operation = operation; }
  add({ subject, evidence, ...draft }: Draft) {
    const spans = (evidence || []).filter((span): span is Span => !!span).slice(0, reportLimits.evidence);
    if (this.found.length >= reportLimits.findings) { this.dropped++; return; }
    this.found.push({ ...draft, evidence: spans, fingerprint: fingerprint(draft.rule, subject ?? draft.title, spans) });
  }
  table(id: string, title: string, columns: string[], rows: (string | number | null | undefined)[][]) {
    if (rows.length) this.tables.push({ id, title, columns, rows: rows.slice(0, reportLimits.rows).map(row => row.map(cell => String(cell ?? '—').slice(0, 400))), total: rows.length });
  }
  limit(text: string | null | undefined | false) { if (text && this.notes.size < reportLimits.notes) this.notes.add(text); }
  next(text: string) { if (this.steps.size < 8) this.steps.add(text); }
  count(severity: Finding['severity']) { return this.found.filter(item => item.severity === severity).length; }
  has(rule: string) { return this.found.some(item => item.rule === rule); }
  get findings() { return this.found; }
  finish(value: { targets: { role: string; label: string }[]; verdict: string; summary: string; coverage?: Coverage; /** Force a lower confidence than the coverage alone would give. */ confidence?: AnalysisReport['confidence'] }): AnalysisReport {
    if (this.dropped) this.limit(`${this.dropped} further findings were left out.`);
    this.found.sort((a, b) => severities[a.severity] - severities[b.severity] || certainty[a.confidence] - certainty[b.confidence]);
    return {
      schema: 1, operation: this.operation, checkedAt: Date.now(), targets: value.targets, verdict: value.verdict, summary: value.summary,
      confidence: value.confidence ?? (value.coverage && !value.coverage.complete || this.notes.size ? 'partial' : 'verified'),
      findings: this.found, tables: this.tables, limitations: [...this.notes], next: [...this.steps], ...(value.coverage ? { coverage: value.coverage } : {}), ...(Object.keys(this.data).length ? { data: this.data } : {}),
    };
  }
}
export const plural = (count: number, one: string, many = one + 's') => `${count} ${count === 1 ? one : many}`;
/** The part of a text a finding quotes: one line, trimmed. */
export const quote = (text: string, limit = 200) => text.replace(/\s+/g, ' ').trim().slice(0, limit);
