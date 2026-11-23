import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { EventType, type Event, type RunFinishedEvent } from "@ag-ui/core";
import { enforceEvents, verifyEvents } from "@ag-ui/client";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { from, lastValueFrom, toArray } from "rxjs";
import { describe, expect, it, vi } from "vitest";

import { PiDurableAguiController } from "../controller.js";
import { parseCursor, type StoredAguiEvent } from "../eventLog.js";
import { createAguiFetchHandler } from "../http.js";
import { parseSseFrames } from "../sse.js";
import { ContinueSignal, createTestDurableRuntime } from "./testHarness.js";

async function collectRecords(
  stream: AsyncIterable<StoredAguiEvent>,
): Promise<StoredAguiEvent[]> {
  const out: StoredAguiEvent[] = [];
  for await (const rec of stream) {
    out.push(rec);
  }
  return out;
}

async function assertSpecValid(events: Event[]): Promise<void> {
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await lastValueFrom(from(events).pipe(enforceEvents(), verifyEvents(), toArray()));
    expect(warnSpy).not.toHaveBeenCalled();
  } finally {
    warnSpy.mockRestore();
  }
}

describe("PiDurableAguiController (real @earendil-works/pi-durable Harness)", () => {
  it("runs a real text + thinking + tool call turn and produces valid AG-UI events", async () => {
    const runtime = createTestDurableRuntime();
    const controller = new PiDurableAguiController({ resolveThread: runtime.resolveThread });

    try {
      // 1) Reasoning + text turn
      const thinkRun = await controller.run({
        threadId: "thread-real-1",
        runId: "run-think",
        messages: [{ id: "u1", role: "user", content: "[think] explain" }],
      });
      const thinkRecords = await collectRecords(thinkRun.stream);
      const thinkEvents = thinkRecords.map((r) => r.event);
      await assertSpecValid(thinkEvents);

      expect(thinkEvents.some((e) => e.type === EventType.REASONING_MESSAGE_CONTENT)).toBe(true);
      const thinkText = thinkEvents
        .filter((e) => e.type === EventType.TEXT_MESSAGE_CONTENT)
        .map((e) => e.delta)
        .join("");
      expect(thinkText).toBe("Here is the answer.");

      // 2) Tool execution turn (with progress activity + tool result + final answer)
      const toolRun = await controller.run({
        threadId: "thread-real-2",
        runId: "run-tool",
        messages: [{ id: "u2", role: "user", content: "[tool] add" }],
      });
      const toolRecords = await collectRecords(toolRun.stream);
      const toolEvents = toolRecords.map((r) => r.event);
      await assertSpecValid(toolEvents);

      expect(toolEvents.some((e) => e.type === EventType.TOOL_CALL_START)).toBe(true);
      expect(toolEvents.some((e) => e.type === EventType.TOOL_CALL_END)).toBe(true);
      expect(
        toolEvents.some((e) => e.type === EventType.TOOL_CALL_RESULT && e.content === "42"),
      ).toBe(true);
      const finalAnswer = toolEvents
        .filter((e) => e.type === EventType.TEXT_MESSAGE_CONTENT)
        .map((e) => e.delta)
        .join("");
      expect(finalAnswer).toBe("Tool finished with: 42");
    } finally {
      await controller.close();
      await runtime.close();
    }
  });

  it("handles browser disconnect without aborting the durable run and resumes cleanly from cursor", async () => {
    let releaseSlow!: () => void;
    const slowPromise = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });

    const runtime = createTestDurableRuntime({
      behavior: { slowGate: () => slowPromise },
    });
    const controller = new PiDurableAguiController({ resolveThread: runtime.resolveThread });
    const handler = createAguiFetchHandler(controller);

    try {
      const clientAbort = new AbortController();
      const response = await handler(
        new Request("http://localhost/run", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "text/event-stream" },
          signal: clientAbort.signal,
          body: JSON.stringify({
            threadId: "thread-disconnect",
            runId: "run-slow-1",
            messages: [{ id: "u1", role: "user", content: "[slow] keep running" }],
          }),
        }),
      );

      // Read first few SSE chunks (including first text delta) then simulate browser disconnect!
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let receivedText = "";
      let lastCursor = "0";
      const firstBatchEvents: Event[] = [];

      while (true) {
        const { value, done } = await reader.read();
        if (done) {
          break;
        }
        receivedText += decoder.decode(value, { stream: true });
        const frames = parseSseFrames(receivedText);
        if (frames.some((f) => f.event.type === EventType.TEXT_MESSAGE_CONTENT)) {
          for (const f of frames) {
            firstBatchEvents.push(f.event);
            if (f.id !== undefined) {
              lastCursor = f.id;
            }
          }
          clientAbort.abort();
          await reader.cancel();
          break;
        }
      }

      expect(lastCursor).not.toBe("0");

      // Release the slow model stream AFTER browser disconnected.
      releaseSlow();

      // Reconnect via GET /events using Last-Event-ID header — must NOT re-run or duplicate!
      const replayRes = await handler(
        new Request(
          "http://localhost/events?threadId=thread-disconnect&stopOnTerminal=true",
          {
            method: "GET",
            headers: { "Last-Event-ID": lastCursor },
          },
        ),
      );
      const replayBody = await replayRes.text();
      const replayFrames = parseSseFrames(replayBody);

      expect(replayFrames.length).toBeGreaterThan(0);
      expect(replayFrames.every((f) => parseCursor(f.id) > parseCursor(lastCursor))).toBe(true);

      const combinedEvents = [...firstBatchEvents, ...replayFrames.map((f) => f.event)];
      await assertSpecValid(combinedEvents);

      const combinedText = combinedEvents
        .filter((e) => e.type === EventType.TEXT_MESSAGE_CONTENT)
        .map((e) => e.delta)
        .join("");
      expect(combinedText).toBe("Starting and finished.");
    } finally {
      await controller.close();
      await runtime.close();
    }
  });

  it("enforces requestId idempotency so retries never create duplicate durable submissions", async () => {
    let providerCalls = 0;
    const runtime = createTestDurableRuntime({
      behavior: {
        onRequest: () => {
          providerCalls += 1;
        },
      },
    });
    const controller = new PiDurableAguiController({ resolveThread: runtime.resolveThread });

    try {
      const payload = {
        threadId: "thread-idemp",
        runId: "run-idemp-1",
        messages: [{ id: "u1", role: "user", content: "Only run once" }],
        forwardedProps: { requestId: "req-unique-42" },
      };

      const first = await controller.run(payload);
      const firstRecords = await collectRecords(first.stream);

      // Retry with same requestId (even with a different runId!) must deduplicate and replay.
      const second = await controller.run({
        ...payload,
        runId: "run-idemp-retry",
      });
      const secondRecords = await collectRecords(second.stream);

      expect(providerCalls).toBe(1);
      expect(second.runId).toBe("run-idemp-1");
      expect(secondRecords.map((r) => r.seq)).toEqual(firstRecords.map((r) => r.seq));
    } finally {
      await controller.close();
      await runtime.close();
    }
  });

  it("supports steer, followUp, and abort via control plane without losing queued input semantics", async () => {
    let releaseSlow!: () => void;
    const slowPromise = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });

    const runtime = createTestDurableRuntime({
      behavior: { slowGate: () => slowPromise },
    });
    const controller = new PiDurableAguiController({ resolveThread: runtime.resolveThread });

    try {
      // Start a slow run via control prompt
      const start = await controller.control({
        action: "prompt",
        threadId: "thread-ctrl",
        runId: "run-ctrl-1",
        requestId: "req-ctrl-1",
        content: "[slow] first task",
      });
      expect(start.ok).toBe(true);

      // Wait briefly until run is active in pi.live
      await new Promise((r) => setTimeout(r, 30));

      // Queue a steer and a followUp while busy
      const steerRes = await controller.control({
        action: "steer",
        threadId: "thread-ctrl",
        requestId: "req-steer-1",
        content: "steer note",
      });
      expect(steerRes.status).toBe("queued");

      const followRes = await controller.control({
        action: "followUp",
        threadId: "thread-ctrl",
        requestId: "req-follow-1",
        content: "follow up question",
      });
      expect(followRes.status).toBe("queued");

      // Snapshot exposes queued inbox items
      const midSnap = await controller.snapshot("thread-ctrl");
      expect(midSnap.inbox?.items.map((i) => i.mode)).toEqual(["steer", "followUp"]);

      // Now release and let durable conversation drain queued inputs
      releaseSlow();
      const handle = await runtime.resolveThread("thread-ctrl");
      await handle.conversation.waitForIdle(BACKGROUND_CONTEXT);

      const finalSnap = await controller.snapshot("thread-ctrl");
      expect(finalSnap.inbox?.items ?? []).toHaveLength(0);
      const userContents = finalSnap.messages
        .filter((m) => m.role === "user")
        .map((m) => m.content);
      expect(userContents).toEqual(["[slow] first task", "steer note", "follow up question"]);

      // Abort control on a second slow thread
      let neverResolve!: () => void;
      const abortRuntime = createTestDurableRuntime({
        behavior: {
          slowGate: () =>
            new Promise<void>((resolve) => {
              neverResolve = resolve;
            }),
        },
      });
      const abortController = new PiDurableAguiController({
        resolveThread: abortRuntime.resolveThread,
      });
      try {
        await abortController.control({
          action: "prompt",
          threadId: "thread-abort",
          runId: "run-abort-1",
          content: "[slow] abort me",
        });
        await new Promise((r) => setTimeout(r, 30));
        const abortRes = await abortController.control({
          action: "abort",
          threadId: "thread-abort",
        });
        expect(abortRes.status).toBe("aborted");
        const events = await abortController.eventLog.readAfter("thread-abort");
        expect(events.some((r) => r.event.type === EventType.RUN_ERROR)).toBe(true);
      } finally {
        neverResolve?.();
        await abortController.close();
        await abortRuntime.close();
      }
    } finally {
      await controller.close();
      await runtime.close();
    }
  });

  it("keeps snapshot consistent with real Pi Durable compaction", async () => {
    const runtime = createTestDurableRuntime({
      compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 100, backgroundTokens: 0 },
    });
    const controller = new PiDurableAguiController({ resolveThread: runtime.resolveThread });

    try {
      for (let i = 1; i <= 4; i += 1) {
        const r = await controller.run({
          threadId: "thread-compact-real",
          runId: `run-${i}`,
          messages: [{ id: `u-${i}`, role: "user", content: `Detailed message ${i} `.repeat(20) }],
        });
        await collectRecords(r.stream);
      }

      const handle = await runtime.resolveThread("thread-compact-real");
      await handle.conversation.compact("Keep latest context", BACKGROUND_CONTEXT);
      await handle.conversation.waitForIdle(BACKGROUND_CONTEXT);

      const durableContext = await handle.conversation.context(BACKGROUND_CONTEXT);
      const snap = await controller.snapshot("thread-compact-real");

      // Snapshot messages must match Pi Durable's authoritative active context entries
      expect(snap.messages.length).toBeGreaterThan(0);
      expect(snap.messages.length).toBeLessThanOrEqual(durableContext.messages.length);
      expect(
        snap.messages.some(
          (m) => typeof m.content === "string" && m.content.includes("Compacted summary"),
        ),
      ).toBe(true);
    } finally {
      await controller.close();
      await runtime.close();
    }
  });

  it("supports AG-UI interrupt/resume approval lifecycle end-to-end", async () => {
    const runtime = createTestDurableRuntime();
    const controller = new PiDurableAguiController({ resolveThread: runtime.resolveThread });

    try {
      const firstRun = await controller.run({
        threadId: "thread-approval",
        runId: "run-approve-1",
        messages: [{ id: "u1", role: "user", content: "[approve] deploy" }],
      });
      const firstRecords = await collectRecords(firstRun.stream);
      const firstEvents = firstRecords.map((r) => r.event);
      await assertSpecValid(firstEvents);

      const finished = firstEvents.at(-1) as RunFinishedEvent;
      expect(finished.type).toBe(EventType.RUN_FINISHED);
      expect(finished.outcome?.type).toBe("interrupt");
      if (finished.outcome?.type !== "interrupt") {
        throw new Error("Expected interrupt outcome");
      }
      expect(finished.outcome.interrupts).toHaveLength(1);
      const interruptId = finished.outcome.interrupts[0]!.id;

      // Attempting a fresh message while an interrupt is pending returns 409 Conflict
      await expect(
        controller.run({
          threadId: "thread-approval",
          runId: "run-conflict",
          messages: [{ id: "u2", role: "user", content: "unrelated" }],
        }),
      ).rejects.toThrow(/waiting on interrupt/);

      // Resume with approval
      const resumeRun = await controller.run({
        threadId: "thread-approval",
        runId: "run-approve-2",
        messages: [],
        resume: [{ interruptId, status: "resolved", payload: { approved: true } }],
      });
      const resumeRecords = await collectRecords(resumeRun.stream);
      const resumeEvents = resumeRecords.map((r) => r.event);
      await assertSpecValid(resumeEvents);

      expect(
        resumeEvents.some(
          (e) => e.type === EventType.TOOL_CALL_RESULT && e.content === "Approved action on prod-db",
        ),
      ).toBe(true);
      const finalText = resumeEvents
        .filter((e) => e.type === EventType.TEXT_MESSAGE_CONTENT)
        .map((e) => e.delta)
        .join("");
      expect(finalText).toBe("Tool finished with: Approved action on prod-db");
    } finally {
      await controller.close();
      await runtime.close();
    }
  });

  it("re-attaches and finishes streaming after a simulated process restart over persistent JSONL storage", async () => {
    const storageDir = mkdtempSync(join(tmpdir(), "pi-durable-agui-restart-"));
    try {
      // === PROCESS 1 ===
      const runtime1 = createTestDurableRuntime({ storageDir });
      const controller1 = new PiDurableAguiController({
        resolveThread: runtime1.resolveThread,
        signals: { "test.continue": ContinueSignal },
      });

      const run1 = await controller1.run({
        threadId: "thread-restart",
        runId: "run-restart-1",
        messages: [{ id: "u1", role: "user", content: "[park] wait for signal" }],
      });

      // Wait until the tool call parks (sleeping on ContinueSignal) and observe cursor
      const p1Records: StoredAguiEvent[] = [];
      const p1Abort = new AbortController();
      const readUntilParked = (async () => {
        for await (const rec of run1.stream) {
          p1Records.push(rec);
          if (
            rec.event.type === EventType.CUSTOM &&
            rec.event.name === "pi.task.sleeping"
          ) {
            p1Abort.abort();
            break;
          }
        }
      })();

      await readUntilParked;
      const cursorBeforeCrash = p1Records.at(-1)!.cursor;
      const sleepEvent = p1Records.find(
        (r) => r.event.type === EventType.CUSTOM && r.event.name === "pi.task.sleeping",
      )!;
      const parkedTaskId = (sleepEvent.event as { value: { taskId: number } }).value.taskId;

      // Simulate Process 1 shutting down cleanly (durable task stays sleeping on disk)
      await controller1.close();
      await runtime1.close();

      // === PROCESS 2 (brand new Harness + Controller on the same JSONL dir) ===
      const runtime2 = createTestDurableRuntime({ storageDir });
      const controller2 = new PiDurableAguiController({
        resolveThread: runtime2.resolveThread,
        signals: { "test.continue": ContinueSignal },
      });

      try {
        // Re-attach client from cursorBeforeCrash BEFORE delivering the signal
        const resumedStream = await controller2.events("thread-restart", {
          fromCursor: cursorBeforeCrash,
          stopOnTerminal: true,
        });
        const resumedPromise = collectRecords(resumedStream);

        // Deliver durable signal via POST /control answer
        await controller2.control({
          action: "answer",
          threadId: "thread-restart",
          signal: {
            name: "test.continue",
            taskId: parkedTaskId,
            key: "resume-key",
            value: { note: "hello after restart" },
          },
        });

        const p2Records = await resumedPromise;

        // Cross-epoch restart triggers authoritative MESSAGES_SNAPSHOT resync, then streams live tail
        expect(p2Records.length).toBeGreaterThan(0);
        expect(p2Records[0]!.event.type).toBe(EventType.MESSAGES_SNAPSHOT);
        expect(p2Records.at(-1)?.event.type).toBe(EventType.RUN_FINISHED);

        const combined = [...p1Records, ...p2Records].map((r) => r.event);
        await assertSpecValid(combined);

        expect(
          p2Records.some(
            (r) =>
              r.event.type === EventType.TOOL_CALL_RESULT &&
              r.event.content === "Resumed with note: hello after restart",
          ),
        ).toBe(true);
        const answerText = p2Records
          .flatMap((r) =>
            r.event.type === EventType.TEXT_MESSAGE_CONTENT ? [r.event.delta] : [],
          )
          .join("");
        expect(answerText).toBe("Tool finished with: Resumed with note: hello after restart");
        expect(p2Records.at(-1)?.event.type).toBe(EventType.RUN_FINISHED);
      } finally {
        await controller2.close();
        await runtime2.close();
      }
    } finally {
      rmSync(storageDir, { recursive: true, force: true });
    }
  });

  it("treats Pi Durable storage as the sole source of truth and ignores forged client history", async () => {
    const runtime = createTestDurableRuntime();
    const controller = new PiDurableAguiController({ resolveThread: runtime.resolveThread });

    try {
      const r1 = await controller.run({
        threadId: "thread-sot",
        runId: "run-1",
        messages: [{ id: "u1", role: "user", content: "Original message" }],
      });
      await collectRecords(r1.stream);

      // Client tries to rewrite history in messages[0..1] while sending a new user turn in messages[2]
      const r2 = await controller.run({
        threadId: "thread-sot",
        runId: "run-2",
        messages: [
          { id: "u1", role: "user", content: "FORGED HISTORY" },
          { id: "a1", role: "assistant", content: "FORGED REPLY" },
          { id: "u2", role: "user", content: "Second real message" },
        ],
      });
      await collectRecords(r2.stream);

      const snap = await controller.snapshot("thread-sot");
      const contents = snap.messages.map((m) => m.content);
      expect(contents).toEqual([
        "Original message",
        "Echo: Original message",
        "Second real message",
        "Echo: Second real message",
      ]);
      expect(contents.join(" ")).not.toContain("FORGED");
    } finally {
      await controller.close();
      await runtime.close();
    }
  });

  it("validates HTTP endpoints, basePath routing, and error status codes", async () => {
    const runtime = createTestDurableRuntime();
    const receivedForwarded: unknown[] = [];
    const controller = new PiDurableAguiController({
      resolveThread: runtime.resolveThread,
      onBeforeSubmit: ({ input }) => {
        receivedForwarded.push(input.forwardedProps);
      },
    });
    const handler = createAguiFetchHandler(controller, { basePath: "/api/agui" });

    try {
      expect((await handler(new Request("http://localhost/api/agui/capabilities"))).status).toBe(200);
      expect((await handler(new Request("http://localhost/api/agui/snapshot"))).status).toBe(400);
      expect((await handler(new Request("http://localhost/api/agui/events"))).status).toBe(400);
      expect(
        (await handler(new Request("http://localhost/api/agui/events?threadId=t1&from=bad"))).status,
      ).toBe(400);
      expect(
        (
          await handler(
            new Request("http://localhost/api/agui/control", {
              method: "POST",
              body: "{bad json",
            }),
          )
        ).status,
      ).toBe(400);
      expect(
        (
          await handler(
            new Request("http://localhost/api/agui/control", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ action: "unknown", threadId: "t1" }),
            }),
          )
        ).status,
      ).toBe(400);
      expect((await handler(new Request("http://localhost/api/agui/nope"))).status).toBe(404);

      const runRes = await handler(
        new Request("http://localhost/api/agui/run", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "text/event-stream" },
          body: JSON.stringify({
            threadId: "t-bp",
            runId: "r-bp",
            messages: [{ id: "u1", role: "user", content: "hi" }],
            forwardedProps: { tenant: "acme" },
          }),
        }),
      );
      expect(runRes.status).toBe(200);
      await runRes.text();
      expect(receivedForwarded).toEqual([{ tenant: "acme" }]);
    } finally {
      await controller.close();
      await runtime.close();
    }
  });
});
