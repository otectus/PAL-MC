/**
 * Parses source away from the broker's loop, for every project at once. Requests carry their owner, so a project that
 * ends or is switched off takes back only its own; the few workers are shared and go away when nobody asked for a while.
 */
import { Worker } from 'node:worker_threads';
import type { Parsed } from './languages.ts';

type Task = { owner: string; path: string; text: string; tries: number; done(value: Parsed | undefined): void; fail(error: Error): void };
type Slot = { worker: Worker; task?: Task; timer?: NodeJS.Timeout };
/** The text is not at fault, so the file is read again at the next look instead of being remembered as unreadable. */
export class ParserUnavailable extends Error { code = 'PARSER_UNAVAILABLE'; }

export class Parsers {
  limits = { workers: 2, parseMs: 8000, idleMs: 30_000, tries: 2 };
  private readonly entry: URL; private slots: Slot[] = []; private queue: Task[] = []; private last = ''; private idle?: NodeJS.Timeout; private closed = false;
  constructor(entry = new URL('./worker.ts', import.meta.url)) { this.entry = entry; }
  get workers() { return this.slots.length; }
  parse(owner: string, path: string, text: string): Promise<Parsed | undefined> {
    if (this.closed) return Promise.reject(new ParserUnavailable('PAL is closing'));
    clearTimeout(this.idle);
    return new Promise((done, fail) => { this.queue.push({ owner, path, text, tries: 0, done, fail }); this.pump(); });
  }
  /** Takes back what one project still waits for. Work for other projects goes on untouched. */
  cancel(owner: string, reason = new Error('Stopped')) {
    const error = new ParserUnavailable(reason.message); this.queue = this.queue.filter(task => task.owner !== owner || (task.fail(error), false));
    // The worker finishes the file it is on; its answer has nobody waiting for it any more.
    for (const { task } of this.slots) if (task?.owner === owner) { task.fail(error); task.fail = task.done = () => {}; task.tries = this.limits.tries; }
    this.rest();
  }
  private pump() {
    while (this.queue.length) {
      let slot = this.slots.find(item => !item.task);
      if (!slot) { if (this.slots.length >= this.limits.workers) return; slot = this.start(); }
      // Two projects take turns, so a large one does not hold up an answer about a small one.
      const other = this.queue.findIndex(task => task.owner !== this.last), task = this.queue.splice(Math.max(0, other), 1)[0], at = slot;
      this.last = task.owner; task.tries++; slot.task = task;
      slot.timer = setTimeout(() => { this.drop(at); task.fail(new Error('It took too long to read')); this.pump(); }, this.limits.parseMs); slot.timer.unref();
      slot.worker.postMessage({ id: 0, path: task.path, text: task.text });
    }
  }
  private start(): Slot {
    const worker = new Worker(this.entry, { resourceLimits: { maxOldGenerationSizeMb: 256 } }), slot: Slot = { worker };
    worker.on('message', ({ parsed, error }) => {
      const task = slot.task; if (!task) return; clearTimeout(slot.timer); slot.task = undefined;
      if (error) task.fail(new Error(error)); else task.done(parsed); this.pump(); this.rest();
    });
    const lost = () => {
      if (!this.slots.includes(slot)) return; const task = slot.task; this.drop(slot);
      // A worker that died may have died of something else, so the file gets another one before it is given up.
      if (task) { if (task.tries < this.limits.tries) this.queue.unshift(task); else task.fail(new ParserUnavailable('The code reader stopped while reading it')); }
      this.pump(); this.rest();
    };
    worker.on('error', lost); worker.on('exit', lost); worker.unref(); this.slots.push(slot); return slot;
  }
  private drop(slot: Slot) { clearTimeout(slot.timer); slot.task = undefined; this.slots = this.slots.filter(item => item !== slot); void slot.worker.terminate(); }
  private rest() {
    clearTimeout(this.idle); if (this.queue.length || this.slots.some(slot => slot.task) || !this.slots.length) return;
    this.idle = setTimeout(() => { for (const slot of this.slots) this.drop(slot); }, this.limits.idleMs); this.idle.unref();
  }
  close() {
    this.closed = true; clearTimeout(this.idle); const error = new ParserUnavailable('PAL is closing'), left = [...this.queue, ...this.slots.flatMap(slot => slot.task || [])];
    this.queue = []; for (const slot of this.slots) this.drop(slot); for (const task of left) task.fail(error);
  }
}
