import { EventType, type Event } from "@ag-ui/core";
import { describe, expect, it } from "vitest";

import {
  MemoryEventLog,
  followEventLog,
  formatCursor,
  parseCursor,
  parseCursorDetails,
  type StoredAguiEvent,
} from "../eventLog.js";
import { extractReplayCursor, formatSseEvent, parseSseFrames, toSseResponse } from "../sse.js";

describe("EventLog & SSE cursor replay", () => {
  it("persists before notifying subscribers and replays strictly after epoch cursor with zero duplicates or gaps", async () => {
    const log = new MemoryEventLog({ epoch: "ep1" });
    const observedDuringNotify: number[] = [];

    const unsub = log.subscribe("t1", (rec) => {
      observedDuringNotify.push(rec.seq);
    });

    await log.append("t1", "r1", [
      { type: EventType.RUN_STARTED, threadId: "t1", runId: "r1" },
      { type: EventType.TEXT_MESSAGE_START, messageId: "m1", role: "assistant" },
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m1", delta: "Hello" },
    ]);
    unsub();

    expect(observedDuringNotify).toEqual([1, 2, 3]);
    expect(await log.latestCursor("t1")).toBe("v1.ep1.3");
    expect(log.subscriberCount("t1")).toBe(0);

    // Reconnect from cursor "v1.ep1.2": should receive seq 3 (historical) + seq 4,5 (live).
    const replayed: StoredAguiEvent[] = [];
    const followPromise = (async () => {
      for await (const rec of followEventLog(log, "t1", {
        fromCursor: "v1.ep1.2",
        stopAfter: (r) => r.event.type === EventType.RUN_FINISHED,
      })) {
        replayed.push(rec);
      }
    })();

    await log.append("t1", "r1", [
      { type: EventType.TEXT_MESSAGE_END, messageId: "m1" },
      { type: EventType.RUN_FINISHED, threadId: "t1", runId: "r1", outcome: { type: "success" } },
    ]);

    await followPromise;

    expect(replayed.map((r) => r.seq)).toEqual([3, 4, 5]);
    expect(log.subscriberCount("t1")).toBe(0);
  });

  it("detects cross-epoch (restart) and ring-eviction cursors and triggers onResync cleanly", async () => {
    const log = new MemoryEventLog({ epoch: "ep2", maxEventsPerThread: 3 });

    await log.append("t1", "r1", [
      { type: EventType.RUN_STARTED, threadId: "t1", runId: "r1" },
      { type: EventType.TEXT_MESSAGE_START, messageId: "m1", role: "assistant" },
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m1", delta: "a" },
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m1", delta: "b" },
      { type: EventType.TEXT_MESSAGE_END, messageId: "m1" },
    ]);

    // Old epoch cursor -> epoch_mismatch
    expect(await log.readAfterChecked("t1", formatCursor(2, "ep1"))).toEqual({
      kind: "resync_required",
      reason: "epoch_mismatch",
      latestCursor: "v1.ep2.5",
    });

    // Evicted cursor in same epoch -> evicted (only seq 3,4,5 retained)
    expect(await log.readAfterChecked("t1", formatCursor(1, "ep2"))).toEqual({
      kind: "resync_required",
      reason: "evicted",
      latestCursor: "v1.ep2.5",
    });

    // Cursor right at eviction boundary (seq 2 -> next is 3) -> ok!
    const valid = await log.readAfterChecked("t1", formatCursor(2, "ep2"));
    expect(valid.kind).toBe("ok");
    if (valid.kind === "ok") {
      expect(valid.records.map((r) => r.seq)).toEqual([3, 4, 5]);
    }

    expect(parseCursorDetails("v1.ep2.5")).toEqual({ kind: "seq", epoch: "ep2", seq: 5 });
  });

  it("formats SSE frames with id: cursors, strips non-spec fields, and parses Last-Event-ID / ?from=", async () => {
    const raw = formatSseEvent(
      {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "m1",
        delta: "hi",
        internalLeak: "should-not-appear",
      } as unknown as Event,
      { id: "42", retryMs: 2000 },
    );

    expect(raw).toContain("id: 42\n");
    expect(raw).toContain("retry: 2000\n");
    expect(raw).not.toContain("internalLeak");

    const frames = parseSseFrames(raw);
    expect(frames).toEqual([
      {
        id: "42",
        event: {
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: "m1",
          delta: "hi",
        },
      },
    ]);

    const reqHeader = new Request("http://localhost/events?threadId=t1&from=10", {
      headers: { "Last-Event-ID": "25" },
    });
    expect(extractReplayCursor(reqHeader)).toBe("25");

    const reqQuery = new Request("http://localhost/events?threadId=t1&from=10");
    expect(extractReplayCursor(reqQuery)).toBe("10");

    expect(() => parseCursor("not-a-number")).toThrow(/Invalid AG-UI event cursor/);

    async function* storedEvents(): AsyncIterable<StoredAguiEvent> {
      yield {
        threadId: "t1",
        runId: "r1",
        seq: 1,
        cursor: "1",
        event: { type: EventType.RUN_STARTED, threadId: "t1", runId: "r1" },
      };
      yield {
        threadId: "t1",
        runId: "r1",
        seq: 2,
        cursor: "2",
        event: { type: EventType.RUN_FINISHED, threadId: "t1", runId: "r1" },
      };
    }

    const res = toSseResponse(storedEvents());
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const body = await res.text();
    const parsed = parseSseFrames(body);
    expect(parsed.map((f) => [f.id, f.event.type])).toEqual([
      ["1", EventType.RUN_STARTED],
      ["2", EventType.RUN_FINISHED],
    ]);
  });
});
