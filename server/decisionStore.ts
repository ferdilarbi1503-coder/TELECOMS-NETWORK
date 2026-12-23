import fs from 'node:fs';
import path from 'node:path';
import type { DecisionHistoryItem, QosDecision } from '../shared/types.js';

/**
 * The team's decisions on QoS, energy and security proposals, kept in a local JSON
 * file so that they survive a restart. The file also keeps the history of every
 * decision and cancellation, for traceability. It is written atomically (temporary
 * file then rename), so a crash while writing never leaves it half written.
 */

export type DecisionHistoryEntry = DecisionHistoryItem;

interface DecisionFile {
  version: 1;
  decisions: Record<string, QosDecision>;
  history: DecisionHistoryEntry[];
}

/** Oldest history entries are dropped beyond this. */
export const MAX_HISTORY = 10_000;
const MAX_DECISIONS = 50_000;

function isDecision(v: unknown): v is QosDecision {
  const d = v as QosDecision;
  return (
    typeof d === 'object' &&
    d !== null &&
    (d.status === 'validée' || d.status === 'rejetée') &&
    typeof d.at === 'string' &&
    typeof d.comment === 'string'
  );
}

function isHistoryEntry(v: unknown): v is DecisionHistoryEntry {
  const h = v as DecisionHistoryEntry;
  return (
    typeof h === 'object' &&
    h !== null &&
    typeof h.id === 'string' &&
    (h.status === null || h.status === 'validée' || h.status === 'rejetée') &&
    typeof h.at === 'string' &&
    typeof h.comment === 'string'
  );
}

export class DecisionStore {
  readonly filePath: string;
  /** Current decision of each proposal; read by the QoS, energy and security analyses. */
  readonly decisions = new Map<string, QosDecision>();
  private history: DecisionHistoryEntry[] = [];
  /** Set when the file could not be read or written; the decisions stay in memory. */
  lastError: string | null = null;
  /** Where an unreadable file was moved, if that happened at load. */
  setAside: string | null = null;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  /** Read the file if it exists; an unreadable file is renamed aside, never overwritten. */
  load(): void {
    this.decisions.clear();
    this.history = [];
    if (!fs.existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8').replace(/^\uFEFF/, '')) as Partial<DecisionFile>;
      if (typeof raw !== 'object' || raw === null || typeof raw.decisions !== 'object' || raw.decisions === null) {
        throw new Error('contenu inattendu (objet « decisions » absent)');
      }
      for (const [id, d] of Object.entries(raw.decisions)) {
        if (isDecision(d)) this.decisions.set(id, { status: d.status, at: d.at, comment: d.comment });
      }
      if (Array.isArray(raw.history)) this.history = raw.history.filter(isHistoryEntry).slice(-MAX_HISTORY);
      this.lastError = null;
    } catch (err) {
      const aside = `${this.filePath}.illisible-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      try {
        fs.renameSync(this.filePath, aside);
        this.setAside = aside;
      } catch {
        // Left in place; it will be replaced at the next decision
      }
      this.lastError = `Fichier des décisions illisible (${(err as Error).message})${this.setAside ? ` : mis de côté sous ${this.setAside}` : ''}.`;
      this.decisions.clear();
      this.history = [];
    }
  }

  /** Record a decision, or cancel it with status null; returns the stored decision. */
  set(id: string, status: QosDecision['status'] | null, comment: string, now: Date = new Date()): QosDecision | null {
    const at = now.toISOString();
    let decision: QosDecision | null = null;
    if (status === null) {
      if (!this.decisions.has(id)) return null;
      this.decisions.delete(id);
    } else {
      decision = { status, at, comment };
      // Re-inserted so that the most recent decisions are kept if the limit is reached
      this.decisions.delete(id);
      this.decisions.set(id, decision);
      if (this.decisions.size > MAX_DECISIONS) this.decisions.delete(this.decisions.keys().next().value as string);
    }
    this.history.push({ id, status, at, comment });
    if (this.history.length > MAX_HISTORY) this.history.splice(0, this.history.length - MAX_HISTORY);
    this.save();
    return decision;
  }

  /** Most recent first. */
  recentHistory(limit = 200): DecisionHistoryEntry[] {
    return this.history.slice(-limit).reverse();
  }

  get historyLength(): number {
    return this.history.length;
  }

  private save(): void {
    const data: DecisionFile = { version: 1, decisions: Object.fromEntries(this.decisions), history: this.history };
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(data, null, 1), 'utf8');
      fs.renameSync(tmp, this.filePath);
      this.lastError = null;
    } catch (err) {
      this.lastError = `Décisions non enregistrées dans ${this.filePath} : ${(err as Error).message}. Elles restent en mémoire jusqu’au redémarrage.`;
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // nothing to clean
      }
    }
  }
}
