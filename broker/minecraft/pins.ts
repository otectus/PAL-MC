/**
 * Differences the user marked as intended. A mark is kept per project, operation and finding fingerprint, which covers
 * the rule, what the finding is about and the evidence it quotes: when that evidence changes, the finding returns.
 */
import type { Store } from '../store.ts';
import type { AnalysisReport, Finding } from './types.ts';

const perProject = 2000;
export class Pins {
  private readonly store: Store;
  constructor(store: Store) { this.store = store; }
  set(project: string, operation: string, finding: Finding, pinned: boolean) {
    if (!finding.fingerprint) throw new Error('This finding cannot be marked');
    if (!pinned) { this.store.db.prepare('DELETE FROM mc_pins WHERE project=? AND operation=? AND fingerprint=?').run(project, operation, finding.fingerprint); return; }
    this.store.db.prepare('INSERT INTO mc_pins(project,operation,fingerprint,rule,title,created) VALUES (?,?,?,?,?,?) ON CONFLICT DO NOTHING').run(project, operation, finding.fingerprint, finding.rule, finding.title.slice(0, 300), Date.now());
    this.store.db.prepare('DELETE FROM mc_pins WHERE project=? AND rowid NOT IN (SELECT rowid FROM mc_pins WHERE project=? ORDER BY created DESC LIMIT ?)').run(project, project, perProject);
  }
  /** Moves marked findings out of the way; they stay in the report under their own name. */
  apply<T extends Record<string, any>>(project: string, operation: string, result: T): T {
    if (!Array.isArray(result.findings) || !result.findings.length) return result;
    const marks = new Set(this.store.db.prepare('SELECT fingerprint FROM mc_pins WHERE project=? AND operation=?').all(project, operation).map(row => String(row.fingerprint)));
    if (!marks.size) return result;
    const report = result as unknown as AnalysisReport, intended = report.findings.filter(finding => finding.fingerprint && marks.has(finding.fingerprint));
    if (!intended.length) return result;
    return { ...result, findings: report.findings.filter(finding => !intended.includes(finding)), intended, summary: `${report.summary} ${intended.length} of these ${intended.length === 1 ? 'is' : 'are'} marked as intended.` };
  }
}
