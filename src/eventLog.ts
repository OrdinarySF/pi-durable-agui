import type { Event } from "@ag-ui/core";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  defineDoc,
  type Conversation,
  type Harness,
} from "@earendil-works/pi-durable";

import { stripToSpec, type StripToSpecOptions } from "./spec.js";

export type StoredAguiEvent = {
  readonly threadId: string;
  readonly runId: string;
  readonly seq: number;
  readonly cursor: string;
  readonly event: Event;
};

export type EventLogSubscriber = (record: StoredAguiEvent) => void;

export interface AguiEventLog {
  append(threadId: string, runId: string, events: readonly Event[]): Promise<StoredAguiEvent[]>;
  readAfter(threadId: string, fromCursor?: string): Promise<StoredAguiEvent[]>;
  latestCursor(threadId: string): Promise<string | undefined>;
  subscribe(threadId: string, listener: EventLogSubscriber): () => void;
}

export function formatCursor(seq: number): string {
  return String(seq);
}

export function parseCursor(cursor: string | undefined): number {
  if (cursor === undefined || cursor.trim() === "") {
    return 0;
  }
  const trimmed = cursor.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid AG-UI event cursor: ${JSON.stringify(cursor)}`);
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`AG-UI event cursor out of range: ${JSON.stringify(cursor)}`);
  }
  return value;
}

export type MemoryEventLogOptions = {
  /** Maximum events retained per thread before oldest entries are evicted. Default: Infinity. */
  readonly maxEventsPerThread?: number;
  readonly stripOptions?: StripToSpecOptions;
};

type ThreadBucket = {
  nextSeq: number;
  records: StoredAguiEvent[];
  subscribers: Set<EventLogSubscriber>;
};

export class MemoryEventLog implements AguiEventLog {
  private readonly threads = new Map<string, ThreadBucket>();
  private readonly maxEventsPerThread: number;
  private readonly stripOptions: StripToSpecOptions;

  constructor(options: MemoryEventLogOptions = {}) {
    this.maxEventsPerThread = options.maxEventsPerThread ?? Number.POSITIVE_INFINITY;
    this.stripOptions = options.stripOptions ?? {};
  }

  private bucket(threadId: string): ThreadBucket {
    let existing = this.threads.get(threadId);
    if (existing === undefined) {
      existing = { nextSeq: 1, records: [], subscribers: new Set() };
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
        cursor: formatCursor(seq),
        event,
      };
      bucket.records.push(record);
      persisted.push(record);
    }

    if (bucket.records.length > this.maxEventsPerThread) {
      bucket.records.splice(0, bucket.records.length - this.maxEventsPerThread);
    }

    // Deliver only after all events in this batch are durably stored in the bucket.
    for (const record of persisted) {
      for (const listener of [...bucket.subscribers]) {
        listener(record);
      }
    }

    return persisted;
  }

  async readAfter(threadId: string, fromCursor?: string): Promise<StoredAguiEvent[]> {
    const afterSeq = parseCursor(fromCursor);
    const bucket = this.threads.get(threadId);
    if (bucket === undefined) {
      return [];
    }
    return bucket.records.filter((record) => record.seq > afterSeq);
  }

  async latestCursor(threadId: string): Promise<string | undefined> {
    const bucket = this.threads.get(threadId);
    const last = bucket?.records.at(-1);
    return last?.cursor;
  }

  subscribe(threadId: string, listener: EventLogSubscriber): () => void {
    const bucket = this.bucket(threadId);
    bucket.subscribers.add(listener);
    return () => {
      bucket.subscribers.delete(listener);
    };
  }
}

type PersistedDocEvent = {
  readonly runId: string;
  readonly seq: number;
  readonly event: JsonValue;
};

type EventLogDocState = {
  nextSeq: number;
  events: PersistedDocEvent[];
};

export const AguiEventLogDoc = defineDoc<EventLogDocState>({
  kind: "pi-durable-agui.eventLog",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ nextSeq: 1, events: [] }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 32,
});

export type DurableConversationHandle = {
  readonly harness: Harness;
  readonly conversation: Conversation;
};

export type DurableDocEventLogOptions = {
  readonly resolveConversation: (threadId: string) => Promise<DurableConversationHandle>;
  readonly maxEventsPerThread?: number;
  readonly stripOptions?: StripToSpecOptions;
  readonly context?: Context;
};

/**
 * Persists AG-UI events inside a Pi Durable conversation document (`pi-durable-agui.eventLog`)
 * before notifying subscribers, so cursors and replay survive process restarts using Pi Durable's
 * own storage without adding a second database.
 */
export class DurableDocEventLog implements AguiEventLog {
  private readonly resolveConversation: (threadId: string) => Promise<DurableConversationHandle>;
  private readonly maxEventsPerThread: number;
  private readonly stripOptions: StripToSpecOptions;
  private readonly context: Context;
  private readonly subscribers = new Map<string, Set<EventLogSubscriber>>();

  constructor(options: DurableDocEventLogOptions) {
    this.resolveConversation = options.resolveConversation;
    this.maxEventsPerThread = options.maxEventsPerThread ?? 5_000;
    this.stripOptions = options.stripOptions ?? {};
    this.context = options.context ?? BACKGROUND_CONTEXT;
  }

  async append(
    threadId: string,
    runId: string,
    events: readonly Event[],
  ): Promise<StoredAguiEvent[]> {
    if (events.length === 0) {
      return [];
    }
    const { conversation } = await this.resolveConversation(threadId);
    const sanitized = events.map((event) => stripToSpec(event, this.stripOptions));

    const persisted = await conversation.commit(async (tx) => {
      const doc = await tx.doc(AguiEventLogDoc, conversation.id);
      const batch: StoredAguiEvent[] = [];
      for (const event of sanitized) {
        const seq = doc.nextSeq;
        doc.nextSeq += 1;
        doc.events.push({
          runId,
          seq,
          event: JSON.parse(JSON.stringify(event)) as JsonValue,
        });
        batch.push({
          threadId,
          runId,
          seq,
          cursor: formatCursor(seq),
          event,
        });
      }
      if (doc.events.length > this.maxEventsPerThread) {
        doc.events.splice(0, doc.events.length - this.maxEventsPerThread);
      }
      return batch;
    }, this.context);

    const listeners = this.subscribers.get(threadId);
    if (listeners !== undefined) {
      for (const record of persisted) {
        for (const listener of [...listeners]) {
          listener(record);
        }
      }
    }

    return persisted;
  }

  async readAfter(threadId: string, fromCursor?: string): Promise<StoredAguiEvent[]> {
    const afterSeq = parseCursor(fromCursor);
    const { harness, conversation } = await this.resolveConversation(threadId);
    const snapshot = await harness.snapshot(AguiEventLogDoc, conversation.id, this.context);
    if (snapshot === undefined) {
      return [];
    }
    const records: StoredAguiEvent[] = [];
    for (const item of snapshot.events) {
      if (item.seq <= afterSeq) {
        continue;
      }
      records.push({
        threadId,
        runId: item.runId,
        seq: item.seq,
        cursor: formatCursor(item.seq),
        event: item.event as unknown as Event,
      });
    }
    return records;
  }

  async latestCursor(threadId: string): Promise<string | undefined> {
    const { harness, conversation } = await this.resolveConversation(threadId);
    const snapshot = await harness.snapshot(AguiEventLogDoc, conversation.id, this.context);
    const last = snapshot?.events.at(-1);
    return last !== undefined ? formatCursor(last.seq) : undefined;
  }

  subscribe(threadId: string, listener: EventLogSubscriber): () => void {
    let set = this.subscribers.get(threadId);
    if (set === undefined) {
      set = new Set();
      this.subscribers.set(threadId, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) {
        this.subscribers.delete(threadId);
      }
    };
  }
}

export type FollowEventLogOptions = {
  readonly fromCursor?: string;
  readonly signal?: AbortSignal;
  /** Stop yielding once a record matching this predicate is emitted (inclusive). */
  readonly stopAfter?: (record: StoredAguiEvent) => boolean;
  /** Optional predicate to filter records (e.g. single runId). */
  readonly filter?: (record: StoredAguiEvent) => boolean;
};

/**
 * Race-free replay + live follow over an `AguiEventLog`.
 * Subscribes before reading persisted history and deduplicates by sequence number so reconnects
 * never miss or duplicate events.
 */
export async function* followEventLog(
  log: AguiEventLog,
  threadId: string,
  options: FollowEventLogOptions = {},
): AsyncIterable<StoredAguiEvent> {
  const buffered: StoredAguiEvent[] = [];
  let wake: (() => void) | undefined;
  let closed = false;

  const notify = (): void => {
    wake?.();
    wake = undefined;
  };

  const unsubscribe = log.subscribe(threadId, (record) => {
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
    let lastSeq = parseCursor(options.fromCursor);
    const historical = await log.readAfter(threadId, options.fromCursor);

    for (const record of historical) {
      if (record.seq <= lastSeq) {
        continue;
      }
      lastSeq = record.seq;
      if (options.filter !== undefined && !options.filter(record)) {
        continue;
      }
      yield record;
      if (options.stopAfter?.(record) === true) {
        return;
      }
      if (closed) {
        return;
      }
    }

    while (!closed) {
      if (buffered.length === 0) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
      while (buffered.length > 0) {
        const record = buffered.shift()!;
        if (record.seq <= lastSeq) {
          continue;
        }
        lastSeq = record.seq;
        if (options.filter !== undefined && !options.filter(record)) {
          continue;
        }
        yield record;
        if (options.stopAfter?.(record) === true) {
          return;
        }
        if (closed) {
          return;
        }
      }
    }
  } finally {
    unsubscribe();
    options.signal?.removeEventListener("abort", onAbort);
  }
}
