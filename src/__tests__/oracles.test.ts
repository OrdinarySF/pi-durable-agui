import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  EventType,
  type BaseEvent,
  type Event,
  type Message as AguiMessage,
  type RunAgentInput,
} from "@ag-ui/core";
import { AbstractAgent, defaultApplyEvents, enforceEvents, verifyEvents } from "@ag-ui/client";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createAssistantMessageEventStream,
  createModels,
  createProvider,
  defaultProviderAuthContext,
  InMemoryCredentialStore,
  type AssistantMessage,
  type Model,
  type Usage,
} from "@earendil-works/pi-ai";
import {
  Harness,
  MemoryStorage,
  type ConversationView,
  type EntryId,
  type EntryRecord,
} from "@earendil-works/pi-durable";
import * as fc from "fast-check";
import { from, lastValueFrom, toArray } from "rxjs";
import { describe, expect, it, vi } from "vitest";

import { PiDurableAguiController } from "../controller.js";
import { MemoryEventLog, type StoredAguiEvent } from "../eventLog.js";
import { PiDurableAguiProjector, type PiDurableChange } from "../projector.js";
import { projectContextViewToAguiMessages } from "../snapshot.js";
import { parseSseFrames, toSseResponse } from "../sse.js";
import { instrumentStorage } from "./faultStorage.js";
import {
  ContinueSignal,
  TEST_API,
  TEST_MODEL_ID,
  TEST_PROVIDER,
  createTestDurableRuntime,
  createTestRegistry,
} from "./testHarness.js";

/**
 * Official `@ag-ui/client` reducer oracle: enforces wire schema, verifies AG-UI 1.0 state machine,
 * and applies every event through `defaultApplyEvents` to derive client-visible messages.
 */
async function reduceWithOfficialClient(
  events: Event[],
  initialMessages: AguiMessage[] = [],
): Promise<AguiMessage[]> {
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const validated = (await lastValueFrom(
      from(events as BaseEvent[]).pipe(enforceEvents(), verifyEvents(), toArray()),
    )) as BaseEvent[];

    const dummyAgent = {
      messages: structuredClone(initialMessages),
      state: {},
    } as unknown as AbstractAgent;
    const input: RunAgentInput = {
      threadId: "oracle-thread",
      runId: "oracle-run",
      messages: structuredClone(initialMessages),
      tools: [],
      context: [],
      state: {},
    };

    let currentMessages = structuredClone(initialMessages);
    await lastValueFrom(
      defaultApplyEvents(input, from(validated), dummyAgent, []).pipe(toArray()),
      { defaultValue: [] },
    ).then((mutations) => {
      for (const mut of mutations) {
        if (mut.messages !== undefined) {
          currentMessages = mut.messages;
        }
      }
    });

    expect(warnSpy).not.toHaveBeenCalled();
    return currentMessages;
  } finally {
    warnSpy.mockRestore();
  }
}

/** Strips transient activity messages and event metadata so durable transcript messages can be compared. */
function canonicalConversationMessages(messages: readonly AguiMessage[]): AguiMessage[] {
  return messages
    .filter((m) => m.role !== "activity")
    .map((m) => {
      const clone = structuredClone(m) as Record<string, unknown>;
      delete clone["metadata"];
      return clone as AguiMessage;
    });
}

async function collect(stream: AsyncIterable<StoredAguiEvent>): Promise<StoredAguiEvent[]> {
  const out: StoredAguiEvent[] = [];
  for await (const rec of stream) {
    out.push(rec);
  }
  return out;
}

describe("Independent Verification Oracles", () => {
  it("Oracle 1 & 2 (Bisimulation): defaultApplyEvents(Stream) === Conversation.context() snapshot with exact ID conservation", async () => {
    const runtime = createTestDurableRuntime({ behavior: { tokenGapMs: 0 } });
    const controller = new PiDurableAguiController({
      resolveThread: runtime.resolveThread,
      // Tiny window forces ConversationTranscript gap-filling across turns!
      conversationWindow: { min: 2, max: 3 },
    });

    try {
      let clientMessages: AguiMessage[] = [];

      const turns = [
        { runId: "r1", userId: "u-1", content: "Hello world" },
        { runId: "r2", userId: "u-2", content: "[think] explain bisimulation" },
        { runId: "r3", userId: "u-3", content: "[tool] add 20 and 22" },
      ];

      for (const turn of turns) {
        const userMsg: AguiMessage = { id: turn.userId, role: "user", content: turn.content };
        clientMessages = [...clientMessages, userMsg];

        const run = await controller.run({
          threadId: "thread-bisim",
          runId: turn.runId,
          messages: clientMessages,
        });
        const records = await collect(run.stream);
        clientMessages = await reduceWithOfficialClient(
          records.map((r) => r.event),
          clientMessages,
        );

        // Compare client reduced state against authoritative Pi Durable Conversation.context() snapshot!
        const handle = await runtime.resolveThread("thread-bisim");
        const authoritativeContext = await handle.conversation.context(BACKGROUND_CONTEXT);
        const authoritativeMessages = projectContextViewToAguiMessages(authoritativeContext);
        const snap = await controller.snapshot("thread-bisim");

        expect(snap.messages).toEqual(authoritativeMessages);
        expect(canonicalConversationMessages(clientMessages)).toEqual(authoritativeMessages);
      }

      // Apply a Pi Durable ContextEdit (omit first user+assistant) and verify snapshot matches Conversation.context()
      const handle = await runtime.resolveThread("thread-bisim");
      const firstTwo = await handle.conversation.entries({ order: "ascending" }, 2, undefined, BACKGROUND_CONTEXT);
      const targetId = firstTwo.items[0]!.id as EntryId;
      await handle.conversation.submit(
        {
          type: "write",
          entry: {
            kind: "test.edit",
            edits: [{ target: targetId, action: "omit" }],
          },
        },
        BACKGROUND_CONTEXT,
      );
      await handle.conversation.waitForIdle(BACKGROUND_CONTEXT);

      const postEditContext = await handle.conversation.context(BACKGROUND_CONTEXT);
      const postEditSnap = await controller.snapshot("thread-bisim");
      expect(postEditSnap.messages).toEqual(projectContextViewToAguiMessages(postEditContext));
      expect(postEditSnap.messages.some((m) => m.id === "u-1")).toBe(false);

      // Zero leaked watchers or subscribers
      expect(controller.activeWatcherCount()).toBe(0);
      expect(controller.eventLog.subscriberCount?.()).toBe(0);
    } finally {
      await controller.close();
      await runtime.close();
    }
  });

  it("Oracle 2b (Coalescing & followUp isolation): 0ms runs finish cleanly and queued followUps never bleed into run 1", async () => {
    let releaseSlow!: () => void;
    const slowPromise = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });

    const runtime = createTestDurableRuntime({
      behavior: { tokenGapMs: 0, slowGate: () => slowPromise },
    });
    const controller = new PiDurableAguiController({ resolveThread: runtime.resolveThread });

    try {
      const r1 = await controller.run({
        threadId: "thread-iso",
        runId: "run-1",
        messages: [{ id: "u-1", role: "user", content: "[slow] first run" }],
      });
      const r1Promise = collect(r1.stream);

      await new Promise((r) => setTimeout(r, 25));

      // Queue a followUp while run 1 is busy — Pi Durable starts run 2 immediately in the settling commit of run 1!
      await controller.control({
        action: "followUp",
        threadId: "thread-iso",
        messageId: "u-2",
        content: "second queued run",
      });

      releaseSlow();

      const r1Records = await r1Promise;
      const r1Messages = await reduceWithOfficialClient(
        r1Records.map((r) => r.event),
        [{ id: "u-1", role: "user", content: "[slow] first run" }],
      );

      // Run 1's stream MUST contain ONLY run 1's answer — zero bleed from "second queued run"!
      const r1AssistantTexts = r1Messages
        .filter((m) => m.role === "assistant")
        .map((m) => m.content);
      expect(r1AssistantTexts).toEqual(["Starting and finished."]);

      // Meanwhile, wait for Pi Durable to finish the followUp and verify authoritative snapshot has BOTH!
      const handle = await runtime.resolveThread("thread-iso");
      await handle.conversation.waitForIdle(BACKGROUND_CONTEXT);
      const snap = await controller.snapshot("thread-iso");
      expect(snap.messages.map((m) => m.content)).toEqual([
        "[slow] first run",
        "Starting and finished.",
        "second queued run",
        "Echo: second queued run",
      ]);
    } finally {
      await controller.close();
      await runtime.close();
    }
  });

  it("Oracle 3 (Native ToolPark HITL across process crash): approval wait consumes ZERO TaskRecord.restarts", async () => {
    const storageDir = mkdtempSync(join(tmpdir(), "pi-durable-agui-park-approval-"));
    try {
      // Process 1: trigger approval interrupt
      const runtime1 = createTestDurableRuntime({ storageDir, behavior: { tokenGapMs: 0 } });
      const controller1 = new PiDurableAguiController({ resolveThread: runtime1.resolveThread });
      const run1 = await controller1.run({
        threadId: "thread-park-hitl",
        runId: "r-hitl-1",
        messages: [{ id: "u-1", role: "user", content: "[approve] deploy" }],
      });
      const r1Records = await collect(run1.stream);
      const terminal1 = r1Records.at(-1)?.event;
      expect(terminal1?.type).toBe(EventType.RUN_FINISHED);
      if (terminal1?.type !== EventType.RUN_FINISHED || terminal1.outcome?.type !== "interrupt") {
        throw new Error("Expected interrupt");
      }
      const interruptId = terminal1.outcome.interrupts[0]!.id;

      // Shut down Process 1 while tool is sleeping on ApprovalSignal
      await controller1.close();
      await runtime1.close();

      // Process 2: reopen same JSONL storage
      const runtime2 = createTestDurableRuntime({ storageDir, behavior: { tokenGapMs: 0 } });
      const controller2 = new PiDurableAguiController({ resolveThread: runtime2.resolveThread });
      try {
        const handle2 = await runtime2.resolveThread("thread-park-hitl");
        const inspected = await handle2.harness.inspect(BACKGROUND_CONTEXT);
        const parkedToolTask = inspected.tasks.find((t) => t.record.kind === "pi.tool");
        expect(parkedToolTask).toBeDefined();
        expect(parkedToolTask?.state.kind).toBe("sleeping");
        // Native ToolPark holds zero invocation across restart -> restarts MUST be undefined (0)!
        expect(parkedToolTask?.record.restarts).toBeUndefined();

        // Resume via RunAgentInput.resume in Process 2
        const run2 = await controller2.run({
          threadId: "thread-park-hitl",
          runId: "r-hitl-2",
          messages: [],
          resume: [{ interruptId, status: "resolved", payload: { approved: true } }],
        });
        const r2Records = await collect(run2.stream);
        const reduced = await reduceWithOfficialClient(r2Records.map((r) => r.event));
        expect(
          reduced.some(
            (m) => m.role === "assistant" && m.content === "Tool finished with: Approved action on prod-db",
          ),
        ).toBe(true);
      } finally {
        await controller2.close();
        await runtime2.close();
      }
    } finally {
      rmSync(storageDir, { recursive: true, force: true });
    }
  });

  it("Oracle 3b (Three-Way Differential): Normal === Disconnect/Reconnect === Crash/Restart over persistent storage", async () => {
    const dirNormal = mkdtempSync(join(tmpdir(), "pi-agui-diff-normal-"));
    const dirCrash = mkdtempSync(join(tmpdir(), "pi-agui-diff-crash-"));
    try {
      // Path A: Normal unbroken run (park -> deliver signal in same process)
      const rtA = createTestDurableRuntime({ storageDir: dirNormal, behavior: { tokenGapMs: 0 } });
      const ctrlA = new PiDurableAguiController({
        resolveThread: rtA.resolveThread,
        signals: { "test.continue": ContinueSignal },
        conversationWindow: { min: 2, max: 3 },
      });
      let normalMessages: AguiMessage[];
      try {
        const runA = await ctrlA.run({
          threadId: "t-diff",
          runId: "r-diff",
          messages: [{ id: "u-1", role: "user", content: "[park] diff" }],
        });
        const recordsA: StoredAguiEvent[] = [];
        let delivered = false;
        for await (const rec of runA.stream) {
          recordsA.push(rec);
          if (
            !delivered &&
            rec.event.type === EventType.CUSTOM &&
            rec.event.name === "pi.task.sleeping"
          ) {
            delivered = true;
            const taskId = (rec.event.value as { taskId: number }).taskId;
            await ctrlA.control({
              action: "answer",
              threadId: "t-diff",
              signal: {
                name: "test.continue",
                taskId,
                key: "resume-key",
                value: { note: "same-result" },
              },
            });
          }
        }
        normalMessages = canonicalConversationMessages(
          await reduceWithOfficialClient(
            recordsA.map((r) => r.event),
            [{ id: "u-1", role: "user", content: "[park] diff" }],
          ),
        );
      } finally {
        await ctrlA.close();
        await rtA.close();
      }

      // Path B: Crash while parked -> Process 2 restarts on same JSONL storage -> reconnect via cursor -> deliver signal
      const rtB1 = createTestDurableRuntime({ storageDir: dirCrash, behavior: { tokenGapMs: 0 } });
      const ctrlB1 = new PiDurableAguiController({
        resolveThread: rtB1.resolveThread,
        signals: { "test.continue": ContinueSignal },
        conversationWindow: { min: 2, max: 3 },
      });
      const beforeCrash: StoredAguiEvent[] = [];
      let parkedTaskId = 0;
      try {
        const runB = await ctrlB1.run({
          threadId: "t-diff",
          runId: "r-diff",
          messages: [{ id: "u-1", role: "user", content: "[park] diff" }],
        });
        for await (const rec of runB.stream) {
          beforeCrash.push(rec);
          if (rec.event.type === EventType.CUSTOM && rec.event.name === "pi.task.sleeping") {
            parkedTaskId = (rec.event.value as { taskId: number }).taskId;
            break;
          }
        }
      } finally {
        await ctrlB1.close();
        await rtB1.close();
      }

      const rtB2 = createTestDurableRuntime({ storageDir: dirCrash, behavior: { tokenGapMs: 0 } });
      const ctrlB2 = new PiDurableAguiController({
        resolveThread: rtB2.resolveThread,
        signals: { "test.continue": ContinueSignal },
        conversationWindow: { min: 2, max: 3 },
      });
      let crashMessages: AguiMessage[];
      try {
        const cursorBeforeCrash = beforeCrash.at(-1)!.cursor;
        const streamAfter = await ctrlB2.events("t-diff", {
          fromCursor: cursorBeforeCrash,
          stopOnTerminal: true,
        });
        const afterPromise = collect(streamAfter);
        await ctrlB2.control({
          action: "answer",
          threadId: "t-diff",
          signal: {
            name: "test.continue",
            taskId: parkedTaskId,
            key: "resume-key",
            value: { note: "same-result" },
          },
        });
        const afterCrash = await afterPromise;
        crashMessages = canonicalConversationMessages(
          await reduceWithOfficialClient(
            [...beforeCrash, ...afterCrash].map((r) => r.event),
            [{ id: "u-1", role: "user", content: "[park] diff" }],
          ),
        );
      } finally {
        await ctrlB2.close();
        await rtB2.close();
      }

      // Exact semantic & ID equivalence between unbroken Normal path and Crash/Restart path!
      expect(crashMessages).toEqual(normalMessages);
    } finally {
      rmSync(dirNormal, { recursive: true, force: true });
      rmSync(dirCrash, { recursive: true, force: true });
    }
  });

  it("Oracle 4 (fast-check PBT): 100 randomized watch-folding/retry/tool/compaction traces satisfy AG-UI safety & bisimulation", async () => {
    const emptyUsage: Usage = {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };

    const makeAssistant = (
      content: AssistantMessage["content"],
      stopReason: AssistantMessage["stopReason"] = "stop",
    ): AssistantMessage => ({
      role: "assistant",
      content,
      api: "stub",
      provider: "stub",
      model: "stub-1",
      usage: emptyUsage,
      stopReason,
      timestamp: 0,
    });

    type Step =
      | { readonly kind: "text"; readonly chunks: string[] }
      | { readonly kind: "think_text"; readonly thinking: string; readonly text: string }
      | { readonly kind: "tool"; readonly name: string; readonly argVal: string; readonly result: string }
      | { readonly kind: "compact"; readonly summary: string };

    const stepArb: fc.Arbitrary<Step> = fc.oneof(
      fc.record({
        kind: fc.constant("text" as const),
        chunks: fc.array(fc.string({ minLength: 1, maxLength: 12 }), { minLength: 1, maxLength: 4 }),
      }),
      fc.record({
        kind: fc.constant("think_text" as const),
        thinking: fc.string({ minLength: 1, maxLength: 16 }),
        text: fc.string({ minLength: 1, maxLength: 16 }),
      }),
      fc.record({
        kind: fc.constant("tool" as const),
        name: fc.constantFrom("lookup", "search", "calc"),
        argVal: fc.string({ minLength: 1, maxLength: 10 }),
        result: fc.string({ minLength: 1, maxLength: 12 }),
      }),
      fc.record({
        kind: fc.constant("compact" as const),
        summary: fc.string({ minLength: 1, maxLength: 20 }),
      }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.array(stepArb, { minLength: 1, maxLength: 6 }),
        fc.boolean(),
        async (steps, foldLiveFrames) => {
          const projector = new PiDurableAguiProjector({
            threadId: "pbt-thread",
            runId: "pbt-run",
            durableEvents: false,
          });

          const entries: EntryRecord[] = [];
          let nextEntryId = 1;
          let nextTaskId = 10;
          let nextToolIdx = 1;
          const allEvents: Event[] = [];

          const makeView = (live: Record<string, unknown> = {}): ConversationView => ({
            conversation: { id: 1 } as ConversationView["conversation"],
            entries: [...entries],
            docs: { "pi.live": live } as unknown as ConversationView["docs"],
          });

          for (const step of steps) {
            if (step.kind === "text") {
              const taskId = nextTaskId++;
              let acc = "";
              if (!foldLiveFrames) {
                for (const chunk of step.chunks) {
                  acc += chunk;
                  allEvents.push(
                    ...projector.push({
                      kind: "view",
                      view: makeView({
                        run: { taskId, inputs: [], turns: 0 },
                        generation: {
                          attempt: 1,
                          message: makeAssistant([{ type: "text", text: acc }], "pending"),
                        },
                      }),
                    }),
                  );
                }
              } else {
                acc = step.chunks.join("");
              }
              entries.push({
                id: nextEntryId++,
                kind: "pi.assistant",
                conversationId: 1,
                byTaskId: taskId,
                model: [makeAssistant([{ type: "text", text: acc }])],
              } as unknown as EntryRecord);
              allEvents.push(...projector.push({ kind: "view", view: makeView() }));
            } else if (step.kind === "think_text") {
              const taskId = nextTaskId++;
              if (!foldLiveFrames) {
                allEvents.push(
                  ...projector.push({
                    kind: "view",
                    view: makeView({
                      run: { taskId, inputs: [], turns: 0 },
                      generation: {
                        attempt: 1,
                        message: makeAssistant(
                          [{ type: "thinking", thinking: step.thinking }],
                          "pending",
                        ),
                      },
                    }),
                  }),
                );
              }
              entries.push({
                id: nextEntryId++,
                kind: "pi.assistant",
                conversationId: 1,
                byTaskId: taskId,
                model: [
                  makeAssistant([
                    { type: "thinking", thinking: step.thinking },
                    { type: "text", text: step.text },
                  ]),
                ],
              } as unknown as EntryRecord);
              allEvents.push(...projector.push({ kind: "view", view: makeView() }));
            } else if (step.kind === "tool") {
              const taskId = nextTaskId++;
              const callId = `tc-${nextToolIdx++}`;
              const callBlock = {
                type: "toolCall" as const,
                id: callId,
                name: step.name,
                arguments: { q: step.argVal },
              };
              entries.push({
                id: nextEntryId++,
                kind: "pi.assistant",
                conversationId: 1,
                byTaskId: taskId,
                model: [makeAssistant([callBlock], "toolUse")],
              } as unknown as EntryRecord);
              entries.push({
                id: nextEntryId++,
                kind: "pi.toolResult",
                conversationId: 1,
                model: [
                  {
                    role: "toolResult",
                    toolCallId: callId,
                    toolName: step.name,
                    content: [{ type: "text", text: step.result }],
                    isError: false,
                    timestamp: 0,
                  },
                ],
              } as unknown as EntryRecord);
              allEvents.push(...projector.push({ kind: "view", view: makeView() }));
            } else if (step.kind === "compact" && entries.length > 0) {
              const keptId = entries.at(-1)!.id;
              entries.push({
                id: nextEntryId++,
                kind: "pi.compaction",
                conversationId: 1,
                head: keptId,
                model: [{ role: "user", content: step.summary, timestamp: 0 }],
              } as unknown as EntryRecord);
              const change: PiDurableChange = { kind: "view", view: makeView() };
              allEvents.push(...projector.push(change));
            }
          }

          allEvents.push(...projector.finish());

          // Invariant 1: Exactly one terminal event, and it is last.
          const terminals = allEvents.filter(
            (e) => e.type === EventType.RUN_FINISHED || e.type === EventType.RUN_ERROR,
          );
          expect(terminals).toHaveLength(1);
          expect(allEvents.at(-1)).toBe(terminals[0]);

          // Invariant 2: Official @ag-ui/client enforceEvents + verifyEvents + defaultApplyEvents passes with 0 warnings!
          await reduceWithOfficialClient(allEvents);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("Oracle 5a (Zero Write Amplification): 60-token stream adds zero per-token Storage.commit calls", async () => {
    const make60TokenModels = () => {
      const streamFn = (model: Model<string>) => {
        const stream = createAssistantMessageEventStream();
        const partial: AssistantMessage = {
          role: "assistant",
          content: [{ type: "text", text: "" }],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: {
            input: 10,
            output: 60,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 70,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "pending",
          timestamp: Date.now(),
        };
        void (async () => {
          stream.push({ type: "start", partial });
          stream.push({ type: "text_start", contentIndex: 0, partial });
          for (let i = 0; i < 60; i += 1) {
            const delta = `tok${i} `;
            const blk = partial.content[0];
            if (blk?.type === "text") {
              blk.text += delta;
            }
            stream.push({ type: "text_delta", contentIndex: 0, delta, partial });
            await new Promise((r) => setTimeout(r, 0));
          }
          const full = partial.content[0]?.type === "text" ? partial.content[0].text : "";
          stream.push({ type: "text_end", contentIndex: 0, content: full, partial });
          partial.stopReason = "stop";
          stream.push({ type: "done", reason: "stop", message: partial });
          stream.end(partial);
        })();
        return stream;
      };
      const provider = createProvider({
        id: TEST_PROVIDER,
        auth: {
          apiKey: { name: "none", resolve: () => Promise.resolve({ auth: {}, source: "test" }) },
        },
        models: [
          {
            id: TEST_MODEL_ID,
            name: TEST_MODEL_ID,
            api: TEST_API,
            provider: TEST_PROVIDER,
            baseUrl: "http://stub.invalid",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128_000,
            maxTokens: 16_000,
          },
        ],
        api: { stream: streamFn, streamSimple: streamFn },
      });
      const models = createModels({
        credentials: new InMemoryCredentialStore(),
        authContext: defaultProviderAuthContext(),
      });
      models.setProvider(provider);
      return models;
    };

    // Baseline: raw Pi Durable without AG-UI adapter
    const baseStorage = instrumentStorage(new MemoryStorage());
    const baseHarness = await Harness.open(
      baseStorage.storage,
      {
        models: make60TokenModels(),
        registry: createTestRegistry(),
        settings: { progress: { partialIntervalMs: 0, outputIntervalMs: 0 } },
      },
      BACKGROUND_CONTEXT,
    );
    const baseConv = await baseHarness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: TEST_PROVIDER, modelId: TEST_MODEL_ID }, thinkingLevel: "low" },
    });
    baseHarness.resume();
    const baseSub = await baseConv.submit({ type: "input", content: "60 tokens" }, BACKGROUND_CONTEXT);
    await baseSub.wait(BACKGROUND_CONTEXT);
    const baselineCommits = baseStorage.getCommitCount();
    await baseHarness.close(BACKGROUND_CONTEXT);

    // With PiDurableAguiController attached
    const aguiStorage = instrumentStorage(new MemoryStorage());
    const aguiHarness = await Harness.open(
      aguiStorage.storage,
      {
        models: make60TokenModels(),
        registry: createTestRegistry(),
        settings: { progress: { partialIntervalMs: 0, outputIntervalMs: 0 } },
      },
      BACKGROUND_CONTEXT,
    );
    const aguiConv = await aguiHarness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: TEST_PROVIDER, modelId: TEST_MODEL_ID }, thinkingLevel: "low" },
    });
    aguiHarness.resume();

    const controller = new PiDurableAguiController({
      resolveThread: async () => ({ harness: aguiHarness, conversation: aguiConv }),
    });
    try {
      const run = await controller.run({
        threadId: "t-write-amp",
        runId: "r-write-amp",
        messages: [{ id: "u-1", role: "user", content: "60 tokens" }],
      });
      const records = await collect(run.stream);
      const tokenDeltas = records.filter((r) => r.event.type === EventType.TEXT_MESSAGE_CONTENT);
      expect(tokenDeltas.length).toBeGreaterThanOrEqual(30);

      // Extra durable commits must be O(1) (RunMetaDoc + ApprovalsDoc), NOT O(tokens)!
      const overheadCommits = aguiStorage.getCommitCount() - baselineCommits;
      expect(overheadCommits).toBeLessThanOrEqual(3);
    } finally {
      await controller.close();
      await aguiHarness.close(BACKGROUND_CONTEXT);
    }
  });

  it("Oracle 5b (Backpressure & Handle Hygiene): slow SSE consumer triggers bounded resync and leaks zero handles on cancel", async () => {
    const log = new MemoryEventLog({ epoch: "bp", maxEventsPerThread: 500 });
    let resyncTriggered = false;

    const ac = new AbortController();
    const source = (async function* () {
      const { followEventLog } = await import("../eventLog.js");
      for await (const rec of followEventLog(log, "t-bp", {
        maxBufferedEvents: 5,
        signal: ac.signal,
        stopAfter: (r) => r.event.type === EventType.RUN_FINISHED,
        onResync: () => {
          resyncTriggered = true;
          return [
            {
              type: EventType.MESSAGES_SNAPSHOT,
              messages: [{ id: "m1", role: "assistant", content: "resynced" }],
            },
          ];
        },
      })) {
        yield rec;
      }
    })();

    const response = toSseResponse(source, {
      heartbeatMs: 50,
      onCancel: () => ac.abort(),
    });
    const reader = response.body!.getReader();

    // Start consuming 1 frame so followEventLog subscribes
    await log.append("t-bp", "r1", [{ type: EventType.RUN_STARTED, threadId: "t-bp", runId: "r1" }]);
    const firstRead = await reader.read();
    expect(firstRead.done).toBe(false);
    expect(log.subscriberCount("t-bp")).toBe(1);

    // Blast 50 events while slow consumer is paused (> maxBufferedEvents=5)
    const burst: Event[] = [];
    for (let i = 0; i < 50; i += 1) {
      burst.push({ type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m1", delta: `x${i}` });
    }
    await log.append("t-bp", "r1", burst);
    await log.append("t-bp", "r1", [
      { type: EventType.RUN_FINISHED, threadId: "t-bp", runId: "r1", outcome: { type: "success" } },
    ]);

    // Read remaining SSE frames and verify resync snapshot occurred instead of unbounded buffering
    const decoder = new TextDecoder();
    let payload = decoder.decode(firstRead.value);
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      payload += decoder.decode(value, { stream: true });
    }
    const frames = parseSseFrames(payload);
    expect(resyncTriggered).toBe(true);
    expect(frames.some((f) => f.event.type === EventType.MESSAGES_SNAPSHOT)).toBe(true);
    // Subscriber handle MUST be cleaned up immediately!
    expect(log.subscriberCount("t-bp")).toBe(0);
  });
});
