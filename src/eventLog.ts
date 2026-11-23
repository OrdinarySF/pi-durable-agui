import { randomBytes } from "node:crypto";

import type { Event } from "@ag-ui/core";

import { stripToSpec, type StripToSpecOptions } from "./spec.js";

export type StoredAguiEvent = {
  readonly threadId: string;
  readonly runId: string;
  readonly seq: number;
  readonly cursor: string;
  readonly event: Event;
};

export type EventLogSubscriber = (record: StoredAguiEvent) => void;

export type ParsedCursor =
  | { readonly kind: "start" }
  | { readonly kind: "seq"; readonly seq: number; readonly epoch?: string };

export type EventReadResult =
  | { readonly kind: "ok"; readonly records: StoredAguiEvent[] }
  | {
      readonly kind: "resync_required";
      readonly reason: "epoch_mismatch" | "evicted";
      readonly latestCursor: string | undefined;
    };

export interface AguiEventLog {
  readonly epoch: string;
  append(threadId: string, runId: string, events: readonly Event[]): Promise<StoredAguiEvent[]>;
  readAfter(threadId: string, fromCursor?: string): Promise<StoredAguiEvent[]>;
  readAfterChecked(threadId: string, fromCursor?: string): Promise<EventReadResult>;
  latestCursor(threadId: string): Promise<string | undefined>;
  subscribe(threadId: string, listener: EventLogSubscriber): () => void;
  subscriberCount?(threadId?: string): number;
}

const EPOCH_CURSOR_RE = /^v1\.([A-Za-z0-9_-]+)\.(\d+)$/;
const PLAIN_SEQ_RE = /^(\d+)$/;

export function generateEpoch(): string {
  return randomBytes(6).toString("base64url");
}

export function formatCursor(seq: number, epoch?: string): string {
  return epoch !== undefined ? `v1.${epoch}.${seq}` : String(seq);
}

export function parseCursorDetails(cursor: string | undefined): ParsedCursor {
  if (cursor === undefined || cursor.trim() === "") {
    return { kind: "start" };
  }
  const trimmed = cursor.trim();
  const epochMatch = EPOCH_CURSOR_RE.exec(trimmed);
  if (epochMatch !== null) {
    const seq = Number.parseInt(epochMatch[2]!, 10);
    if (!Number.isSafeInteger(seq) || seq < 0) {
      throw new Error(`AG-UI event cursor out of range: ${JSON.stringify(cursor)}`);
    }
    return { kind: "seq", epoch: epochMatch[1]!, seq };
  }
  const plainMatch = PLAIN_SEQ_RE.exec(trimmed);
  if (plainMatch !== null) {
    const seq = Number.parseInt(plainMatch[1]!, 10);
    if (!Number.isSafeInteger(seq) || seq < 0) {
      throw new Error(`AG-UI event cursor out of range: ${JSON.stringify(cursor)}`);
    }
    return seq === 0 ? { kind: "start" } : { kind: "seq", seq };
  }
  throw new Error(`Invalid AG-UI event cursor: ${JSON.stringify(cursor)}`);
}

export function parseCursor(cursor: string | undefined): number {
  const parsed = parseCursorDetails(cursor);
  return parsed.kind === "start" ? 0 : parsed.seq;
}

export type MemoryEventLogOptions = {
  /** Maximum events retained per thread before oldest entries are evicted. Default: 4096. */
  readonly maxEventsPerThread?: number;
  /** Optional explicit epoch identifier (useful in tests simulating restarts). */
  readonly epoch?: string;
  readonly stripOptions?: StripToSpecOptions;
};

type ThreadBucket = {
  nextSeq: number;
  evictedUpToSeq: number;
  records: StoredAguiEvent[];
  subscribers: Set<EventLogSubscriber>;
};

/**
 * Bounded in-memory AG-UI event ring with epoch-stamped cursors (`v1.<epoch>.<seq>`).
 * Keeps zero per-token writes out of Pi Durable's primary storage commit line:
 * - Same-epoch reconnects within the retained ring get exact delta replay.
 * - Cross-epoch reconnects (process restart) or evicted slow cursors return `resync_required`
 *   so the controller reconciles cleanly from Pi Durable's authoritative `Conversation.context()`.
 */
export class MemoryEventLog implements AguiEventLog {
  readonly epoch: string;
  private readonly threads = new Map<string, ThreadBucket>();
  private readonly maxEventsPerThread: number;
  private readonly stripOptions: StripToSpecOptions;

  constructor(options: MemoryEventLogOptions = {}) {
    this.epoch = options.epoch ?? generateEpoch();
    this.maxEventsPerThread = options.maxEventsPerThread ?? 4096;
    this.stripOptions = options.stripOptions ?? {};
  }

  private bucket(threadId: string): ThreadBucket {
    let existing = this.threads.get(threadId);
    if (existing === undefined) {
      existing = { nextSeq: 1, evictedUpToSeq: 0, records: [], subscribers: new Set() };
      this.threads.set(threadId, existing);
    }
    return existing;
  }

  async append(
    threadId: string,
    runId: string,
    events: readonly Event[],
  ): Promise<StoredAguiEvent[]> {
    if (events.length === 0) {
      return [];
    }
    const bucket = this.bucket(threadId);
    const persisted: StoredAguiEvent[] = [];

    for (const rawEvent of events) {
      const event = stripToSpec(rawEvent, this.stripOptions);
      const seq = bucket.nextSeq;
      bucket.nextSeq += 1;
      const record: StoredAguiEvent = {
        threadId,
        runId,
        seq,
        cursor: formatCursor(seq, this.epoch),
        event,
      };
      bucket.records.push(record);
      persisted.push(record);
    }

    if (bucket.records.length > this.maxEventsPerThread) {
      const overflow = bucket.records.length - this.maxEventsPerThread;
      const dropped = bucket.records.splice(0, overflow);
      const lastDropped = dropped.at(-1);
      if (lastDropped !== undefined && lastDropped.seq > bucket.evictedUpToSeq) {
        bucket.evictedUpToSeq = lastDropped.seq;
      }
    }

    for (const record of persisted) {
      for (const listener of [...bucket.subscribers]) {
        listener(record);
      }
    }

    return persisted;
  }

  async readAfterChecked(threadId: string, fromCursor?: string): Promise<EventReadResult> {
    const parsed = parseCursorDetails(fromCursor);
    const bucket = this.threads.get(threadId);
    const latest = bucket?.records.at(-1)?.cursor;

    if (parsed.kind === "start") {
      if (bucket !== undefined && bucket.evictedUpToSeq > 0) {
        return { kind: "resync_required", reason: "evicted", latestCursor: latest };
      }
      return { kind: "ok", records: bucket ? [...bucket.records] : [] };
    }

    if (parsed.epoch !== undefined && parsed.epoch !== this.epoch) {
      return { kind: "resync_required", reason: "epoch_mismatch", latestCursor: latest };
    }

    if (bucket === undefined) {
      return parsed.seq > 0
        ? { kind: "resync_required", reason: "epoch_mismatch", latestCursor: undefined }
        : { kind: "ok", records: [] };
    }

    if (parsed.seq < bucket.evictedUpToSeq) {
      return { kind: "resync_required", reason: "evicted", latestCursor: latest };
    }

    return {
      kind: "ok",
      records: bucket.records.filter((record) => record.seq > parsed.seq),
    };
  }

  async readAfter(threadId: string, fromCursor?: string): Promise<StoredAguiEvent[]> {
    const res = await this.readAfterChecked(threadId, fromCursor);
    return res.kind === "ok" ? res.records : [];
  }

  async latestCursor(threadId: string): Promise<string | undefined> {
    return this.threads.get(threadId)?.records.at(-1)?.cursor;
  }

  subscribe(threadId: string, listener: EventLogSubscriber): () => void {
    const bucket = this.bucket(threadId);
    bucket.subscribers.add(listener);
    return () => {
      bucket.subscribers.delete(listener);
    };
  }

  subscriberCount(threadId?: string): number {
    if (threadId !== undefined) {
      return this.threads.get(threadId)?.subscribers.size ?? 0;
    }
    let total = 0;
    for (const bucket of this.threads.values()) {
      total += bucket.subscribers.size;
    }
    return total;
  }
}

export type FollowEventLogOptions = {
  readonly fromCursor?: string;
  readonly signal?: AbortSignal;
  /** Maximum live events buffered per slow consumer before triggering resync/overflow. Default: 512. */
  readonly maxBufferedEvents?: number;
  /** Stop yielding once a record matching this predicate is emitted (inclusive). */
  readonly stopAfter?: (record: StoredAguiEvent) => boolean;
  /** Optional predicate to filter records (e.g. single runId). */
  readonly filter?: (record: StoredAguiEvent) => boolean;
  /**
   * Produces a resync event batch (e.g. `MESSAGES_SNAPSHOT`) when the cursor is from a prior
   * epoch, was evicted from the ring, or a slow consumer overflowed its per-connection queue.
   */
  readonly onResync?: (
    reason: "epoch_mismatch" | "evicted" | "backpressure_overflow",
  ) => Promise<readonly Event[]> | readonly Event[];
};

/**
 * Race-free, bounded-memory replay + live follow over an `AguiEventLog`.
 * Subscribes before reading history, deduplicates by sequence number, and caps per-consumer
 * memory at `maxBufferedEvents` (switching to `onResync` snapshot reconciliation on overflow).
 */
export async function* followEventLog(
  log: AguiEventLog,
  threadId: string,
  options: FollowEventLogOptions = {},
): AsyncIterable<StoredAguiEvent> {
  const maxBuffered = options.maxBufferedEvents ?? 512;
  const buffered: StoredAguiEvent[] = [];
  let overflowed = false;
  let overflowSeq = 0;
  let overflowTerminal: StoredAguiEvent | undefined;
  let wake: (() => void) | undefined;
  let closed = false;

  const notify = (): void => {
    wake?.();
    wake = undefined;
  };

  const unsubscribe = log.subscribe(threadId, (record) => {
    if (overflowed || buffered.length >= maxBuffered) {
      overflowed = true;
      overflowSeq = record.seq;
      for (const dropped of buffered) {
        if (options.stopAfter?.(dropped) === true) {
          overflowTerminal = dropped;
        }
      }
      if (options.stopAfter?.(record) === true) {
        overflowTerminal = record;
      }
      buffered.length = 0;
      notify();
      return;
    }
    buffered.push(record);
    notify();
  });

  const onAbort = (): void => {
    closed = true;
    notify();
  };
  if (options.signal !== undefined) {
    if (options.signal.aborted) {
      unsubscribe();
      return;
    }
    options.signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    let lastSeq = 0;
    const read = await log.readAfterChecked(threadId, options.fromCursor);

    if (read.kind === "resync_required") {
      if (options.onResync !== undefined) {
        const resyncEvents = await options.onResync(read.reason);
        const latest = read.latestCursor ?? (await log.latestCursor(threadId));
        lastSeq = parseCursor(latest);
        for (const event of resyncEvents) {
          const synthetic: StoredAguiEvent = {
            threadId,
            runId: "resync",
            seq: lastSeq,
            cursor: latest ?? formatCursor(0, log.epoch),
            event,
          };
          yield synthetic;
          if (options.stopAfter?.(synthetic) === true || closed) {
            return;
          }
        }
      } else {
        lastSeq = parseCursor(read.latestCursor);
      }
    } else {
      lastSeq = parseCursor(options.fromCursor);
      for (const record of read.records) {
        if (record.seq <= lastSeq) {
          continue;
        }
        lastSeq = record.seq;
        if (options.filter !== undefined && !options.filter(record)) {
          continue;
        }
        yield record;
        if (options.stopAfter?.(record) === true || closed) {
          return;
        }
      }
    }

    while (!closed) {
      if (buffered.length === 0 && !overflowed) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
      if (closed) {
        return;
      }
      if (overflowed) {
        overflowed = false;
        const terminal = overflowTerminal;
        overflowTerminal = undefined;
        const latest = await log.latestCursor(threadId);
        lastSeq = Math.max(lastSeq, overflowSeq, parseCursor(latest));
        if (options.onResync !== undefined) {
          const resyncEvents = await options.onResync("backpressure_overflow");
          for (const event of resyncEvents) {
            const synthetic: StoredAguiEvent = {
              threadId,
              runId: "resync",
              seq: lastSeq,
              cursor: latest ?? formatCursor(lastSeq, log.epoch),
              event,
            };
            yield synthetic;
            if (options.stopAfter?.(synthetic) === true || closed) {
              return;
            }
          }
        }
        if (terminal !== undefined) {
          if (options.filter === undefined || options.filter(terminal)) {
            yield terminal;
          }
          return;
        }
        continue;
      }

      while (buffered.length > 0 && !closed) {
        const record = buffered.shift()!;
        if (record.seq <= lastSeq) {
          continue;
        }
        lastSeq = record.seq;
        if (options.filter !== undefined && !options.filter(record)) {
          continue;
        }
        yield record;
        if (options.stopAfter?.(record) === true || closed) {
          return;
        }
      }
    }
  } finally {
    unsubscribe();
    options.signal?.removeEventListener("abort", onAbort);
  }
}
