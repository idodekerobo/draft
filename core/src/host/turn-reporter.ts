import { closeSync, openSync, readSync, statSync } from "fs";

export type TurnOutcome = "completed" | "interrupted" | "failed";

export interface PendingTurn {
  turnKey: string;
  outcome: TurnOutcome;
}

const TAIL_BYTES = 512 * 1024;

/**
 * True when the last conversational line of a Claude transcript is an assistant message that ends in text. A turn that has
 * finished says its last words there; a turn whose last line is a user line (a tool result) or an assistant tool call has
 * more to write. System and attachment lines are skipped. A missing or unreadable file counts as ready, so a problem here
 * never holds a report back.
 */
export function transcriptEndsTurn(path: string): boolean {
  let tail: string;
  try {
    const size = statSync(path).size;
    const length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    const fd = openSync(path, "r");
    try {
      readSync(fd, buffer, 0, length, size - length);
    } finally {
      closeSync(fd);
    }
    tail = buffer.toString("utf8");
  } catch {
    return true;
  }
  const lines = tail.split("\n");
  // The first line of a tail read from the middle of the file can be cut, and the last can still be being written.
  for (let index = lines.length - 1; index >= 0; index--) {
    const text = lines[index]!.trim();
    if (!text) continue;
    let parsed: { type?: string; message?: { content?: unknown } };
    try {
      parsed = JSON.parse(text);
    } catch {
      continue;
    }
    if (parsed.type !== "assistant" && parsed.type !== "user") continue;
    if (parsed.type === "user") return false;
    const content = Array.isArray(parsed.message?.content) ? (parsed.message!.content as Array<{ type?: string }>) : [];
    const last = content[content.length - 1];
    return last?.type === "text";
  }
  return true;
}

export interface TurnReporterDeps {
  /** The turns recorded and not yet acknowledged by the server, oldest first. Kept with the session's saved state. */
  pending: () => PendingTurn[];
  counter: () => number;
  keyPrefix: () => string;
  /** Saves the list and the counter, so a restart reports the same turns with the same keys. */
  save: (pending: PendingTurn[], counter: number) => void;
  /** Sends everything written so far to the server. True when all of it arrived. */
  flush: () => Promise<boolean>;
  post: (turn: PendingTurn) => Promise<void>;
  /** Whether the transcript already holds the end of the turn that just finished. */
  endsTurn: () => boolean;
  sleep: (ms: number) => Promise<void>;
  isStopped: () => boolean;
  onError: (error: unknown) => void;
  /** The longest the last turn waits for its closing line. Without it a turn that ends without text would never be reported. */
  readyWaitMs?: number;
  pollMs?: number;
  now?: () => number;
}

/**
 * Reports each finished turn to the server, in order, after everything the turn wrote has been sent. Turns are kept in a
 * list, so a short turn that follows another is never dropped. A turn that completed waits only if the transcript does not
 * yet hold its closing line, and only until the file changes; the turns before the newest are already complete, since a
 * later turn has begun.
 */
export class TurnReporter {
  private running = false;

  constructor(private readonly deps: TurnReporterDeps) {}

  hasPending(): boolean {
    return this.deps.pending().length > 0;
  }

  /** A turn just ended. It is saved first, then reported in the background. */
  record(outcome: TurnOutcome): void {
    const counter = this.deps.counter() + 1;
    this.deps.save([...this.deps.pending(), { turnKey: `${this.deps.keyPrefix()}:${counter}`, outcome }], counter);
    void this.drain();
  }

  /** Reports what is pending. Safe to call at any time: one pass runs at once, and a failed report is tried again on the next call. */
  async drain(): Promise<void> {
    if (this.running || this.deps.isStopped()) return;
    this.running = true;
    try {
      for (let turn = this.deps.pending()[0]; turn; turn = this.deps.pending()[0]) {
        if (this.deps.isStopped()) return;
        const isNewest = this.deps.pending().length === 1;
        if (isNewest && turn.outcome === "completed") await this.waitForClosingLine();
        if (!(await this.deps.flush())) return;
        await this.deps.post(turn);
        this.deps.save(this.deps.pending().filter((candidate) => candidate.turnKey !== turn.turnKey), this.deps.counter());
      }
    } catch (error) {
      this.deps.onError(error);
    } finally {
      this.running = false;
    }
  }

  private async waitForClosingLine(): Promise<void> {
    const now = this.deps.now ?? Date.now;
    const started = now();
    const limit = this.deps.readyWaitMs ?? 3_000;
    while (!this.deps.endsTurn() && now() - started < limit && !this.deps.isStopped()) await this.deps.sleep(this.deps.pollMs ?? 100);
  }
}
