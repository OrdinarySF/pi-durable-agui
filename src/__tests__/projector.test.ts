import { EventType, type Event, type MessagesSnapshotEvent } from "@ag-ui/core";
import { enforceEvents, verifyEvents } from "@ag-ui/client";
import type {
  AssistantMessage,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import type { ConversationView, EntryRecord, LiveState } from "@earendil-works/pi-durable";
import { from, lastValueFrom, toArray } from "rxjs";
import { describe, expect, it, vi } from "vitest";

import {
  PiDurableAguiProjector,
  projectPiDurable,
  type PiDurableChange,
} from "../projector.js";

function assistant(
  content: AssistantMessage["content"],
  overrides: Partial<AssistantMessage> = {},
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "stub",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    usage: {
      input: 10,
      output: 20,
      cacheRead: 5,
      cacheWrite: 0,
      totalTokens: 35,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 0,
    ...overrides,
  };
}

function user(content: UserMessage["content"]): UserMessage {
  return { role: "user", content, timestamp: 0 };
}

function toolResult(
  toolCallId: string,
  toolName: string,
  text: string,
  isError = false,
): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text }],
    isError,
    timestamp: 0,
  };
}

function entry(
  id: number,
  message: UserMessage | AssistantMessage | ToolResultMessage,
  extra: Partial<EntryRecord> = {},
): EntryRecord {
  const kind =
    message.role === "user"
      ? "pi.user"
      : message.role === "assistant"
        ? "pi.assistant"
        : "pi.toolResult";
  return {
    id,
    kind,
    conversationId: 1,
    model: [message],
    ...extra,
  } as unknown as EntryRecord;
}

function viewOf(input: {
  entries?: readonly EntryRecord[];
  live?: Record<string, unknown>;
  docs?: Record<string, unknown>;
}): ConversationView {
  const docs: Record<string, unknown> = { ...(input.docs ?? {}) };
  if (input.live !== undefined) {
    docs["pi.live"] = input.live as unknown as LiveState;
  }
  return {
    conversation: { id: 1 } as ConversationView["conversation"],
    entries: input.entries ?? [],
    docs: docs as ConversationView["docs"],
  };
}

async function assertValidAguiStream(events: Event[]): Promise<Event[]> {
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const validated = await lastValueFrom(
      from(events).pipe(enforceEvents(), verifyEvents(), toArray()),
    );
    expect(warnSpy).not.toHaveBeenCalled();
    return validated as Event[];
  } finally {
    warnSpy.mockRestore();
  }
}

describe("PiDurableAguiProjector", () => {
  it("projects a pure text turn with valid ordering and a unique terminal event", async () => {
    const changes: PiDurableChange[] = [
      {
        kind: "view",
        view: viewOf({
          live: {
            run: { taskId: 10 as never, inputs: [], turns: 0 },
            generation: { attempt: 1, message: assistant([{ type: "text", text: "Hello" }], { stopReason: "pending" }) },
          },
        }),
      },
      {
        kind: "view",
        view: viewOf({
          live: {
            run: { taskId: 10 as never, inputs: [], turns: 0 },
            generation: {
              attempt: 1,
              message: assistant([{ type: "text", text: "Hello, world!" }], { stopReason: "pending" }),
            },
          },
        }),
      },
      {
        kind: "view",
        view: viewOf({
          entries: [entry(1, assistant([{ type: "text", text: "Hello, world!" }]))],
          live: {},
        }),
      },
      { kind: "terminal", outcome: { type: "success" } },
      // Extra terminal after completion must be ignored (terminal uniqueness).
      { kind: "terminal", outcome: { type: "success" } },
    ];

    async function* gen() {
      for (const change of changes) {
        yield change;
      }
    }

    const events: Event[] = [];
    for await (const event of projectPiDurable(gen(), {
      threadId: "thread-1",
      runId: "run-1",
      durableEvents: false,
    })) {
      events.push(event);
    }

    await assertValidAguiStream(events);

    expect(events.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_END,
      EventType.RUN_FINISHED,
    ]);

    const text = events
      .filter((e) => e.type === EventType.TEXT_MESSAGE_CONTENT)
      .map((e) => e.delta)
      .join("");
    expect(text).toBe("Hello, world!");

    // Stable deterministic messageId derived from Pi Durable GenerationTask ID (taskId === 10).
    const start = events.find((e) => e.type === EventType.TEXT_MESSAGE_START);
    expect(start && "messageId" in start ? start.messageId : undefined).toBe("msg-task-10");

    // RUN_FINISHED carries aggregated AG-UI inclusive token usage.
    const finished = events.at(-1);
    expect(finished?.type).toBe(EventType.RUN_FINISHED);
    if (finished?.type === EventType.RUN_FINISHED) {
      expect(finished.usage).toEqual([
        {
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          inputTokens: 15,
          outputTokens: 20,
          totalTokens: 35,
          cachedInputTokens: 5,
        },
      ]);
    }
  });

  it("projects mixed reasoning + text blocks cleanly with matching reasoning spans", async () => {
    const projector = new PiDurableAguiProjector({
      threadId: "thread-2",
      runId: "run-2",
      durableEvents: false,
    });

    const events = [
      ...projector.push({
        kind: "view",
        view: viewOf({
          live: {
            run: { taskId: 1 as never, inputs: [], turns: 0 },
            generation: {
              attempt: 1,
              message: assistant([{ type: "thinking", thinking: "Step 1. " }], { stopReason: "pending" }),
            },
          },
        }),
      }),
      ...projector.push({
        kind: "view",
        view: viewOf({
          live: {
            run: { taskId: 1 as never, inputs: [], turns: 0 },
            generation: {
              attempt: 1,
              message: assistant(
                [
                  { type: "thinking", thinking: "Step 1. Step 2." },
                  { type: "text", text: "Final answer" },
                ],
                { stopReason: "pending" },
              ),
            },
          },
        }),
      }),
      ...projector.push({
        kind: "view",
        view: viewOf({
          entries: [
            entry(
              1,
              assistant([
                { type: "thinking", thinking: "Step 1. Step 2." },
                { type: "text", text: "Final answer." },
              ]),
            ),
          ],
        }),
      }),
      ...projector.finish(),
    ];

    await assertValidAguiStream(events);

    expect(events.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.REASONING_START,
      EventType.REASONING_MESSAGE_START,
      EventType.REASONING_MESSAGE_CONTENT,
      EventType.REASONING_MESSAGE_CONTENT,
      EventType.REASONING_MESSAGE_END,
      EventType.REASONING_END,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_END,
      EventType.RUN_FINISHED,
    ]);
  });

  it("projects streamed tool args, tool execution progress activities, and tool result", async () => {
    const projector = new PiDurableAguiProjector({
      threadId: "thread-3",
      runId: "run-3",
    });

    const partialTool1 = {
      type: "toolCall" as const,
      id: "call-1",
      name: "search_docs",
      arguments: {},
      partialJson: '{"query":"pi',
    };
    const partialTool2 = {
      type: "toolCall" as const,
      id: "call-1",
      name: "search_docs",
      arguments: {},
      partialJson: '{"query":"pi durable"}',
    };
    const finalTool = {
      type: "toolCall" as const,
      id: "call-1",
      name: "search_docs",
      arguments: { query: "pi durable" },
    };

    const events = [
      ...projector.push({
        kind: "view",
        view: viewOf({
          live: {
            run: { taskId: 1 as never, inputs: [], turns: 0 },
            generation: {
              attempt: 1,
              message: assistant([partialTool1 as never], { stopReason: "pending" }),
            },
          },
        }),
      }),
      ...projector.push({
        kind: "view",
        view: viewOf({
          live: {
            run: { taskId: 1 as never, inputs: [], turns: 0 },
            generation: {
              attempt: 1,
              message: assistant([partialTool2 as never], { stopReason: "pending" }),
            },
          },
        }),
      }),
      ...projector.push({
        kind: "view",
        view: viewOf({
          entries: [entry(1, assistant([finalTool], { stopReason: "toolUse" }))],
          live: {
            run: { taskId: 1 as never, inputs: [], turns: 0 },
            tools: [{ callId: "call-1", name: "search_docs", status: "running", output: "fetching..." }],
          },
        }),
      }),
      ...projector.push({
        kind: "view",
        view: viewOf({
          entries: [entry(1, assistant([finalTool], { stopReason: "toolUse" }))],
          live: {
            run: { taskId: 1 as never, inputs: [], turns: 0 },
            tools: [{ callId: "call-1", name: "search_docs", status: "done", output: "found 3 hits" }],
          },
        }),
      }),
      ...projector.push({
        kind: "view",
        view: viewOf({
          entries: [
            entry(1, assistant([finalTool], { stopReason: "toolUse" })),
            entry(2, toolResult("call-1", "search_docs", "3 hits")),
          ],
          live: { run: { taskId: 1 as never, inputs: [], turns: 1 } },
        }),
      }),
      ...projector.finish(),
    ];

    await assertValidAguiStream(events);

    const argsJoined = events
      .filter((e) => e.type === EventType.TOOL_CALL_ARGS)
      .map((e) => e.delta)
      .join("");
    expect(JSON.parse(argsJoined)).toEqual({ query: "pi durable" });

    expect(events.some((e) => e.type === EventType.ACTIVITY_SNAPSHOT)).toBe(true);
    expect(events.some((e) => e.type === EventType.ACTIVITY_DELTA)).toBe(true);
    expect(events.some((e) => e.type === EventType.TOOL_CALL_RESULT && e.content === "3 hits")).toBe(
      true,
    );
  });

  it("handles tool errors, model errors, and aborts cleanly", async () => {
    // 1) Tool error still completes turn normally with error metadata on TOOL_CALL_RESULT
    const toolErrProjector = new PiDurableAguiProjector({
      threadId: "t-err",
      runId: "r-tool-err",
      durableEvents: false,
    });
    const toolErrEvents = [
      ...toolErrProjector.push({
        kind: "view",
        view: viewOf({
          entries: [
            entry(
              1,
              assistant(
                [{ type: "toolCall", id: "c-err", name: "boom", arguments: { x: 1 } }],
                { stopReason: "toolUse" },
              ),
            ),
            entry(2, toolResult("c-err", "boom", "permission denied", true)),
          ],
        }),
      }),
      ...toolErrProjector.finish(),
    ];
    await assertValidAguiStream(toolErrEvents);
    const toolResultEvent = toolErrEvents.find((e) => e.type === EventType.TOOL_CALL_RESULT);
    expect(toolResultEvent?.type === EventType.TOOL_CALL_RESULT && toolResultEvent.metadata).toEqual(
      { isError: true },
    );

    // 2) Model error closes open spans and emits single RUN_ERROR
    const modelErrProjector = new PiDurableAguiProjector({
      threadId: "t-err",
      runId: "r-model-err",
      durableEvents: false,
    });
    const modelErrEvents = [
      ...modelErrProjector.push({
        kind: "view",
        view: viewOf({
          live: {
            run: { taskId: 1 as never, inputs: [], turns: 0 },
            generation: { attempt: 1, message: assistant([{ type: "text", text: "Partial" }], { stopReason: "pending" }) },
          },
        }),
      }),
      ...modelErrProjector.push({
        kind: "view",
        view: viewOf({
          live: {
            runFailure: {
              taskId: 1 as never,
              inputs: [],
              reason: "model_error",
              detail: "upstream 503",
            },
          },
        }),
      }),
      // Subsequent events must be dropped once RUN_ERROR is emitted.
      ...modelErrProjector.finish(),
    ];
    await assertValidAguiStream(modelErrEvents);
    expect(modelErrEvents.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_END,
      EventType.RUN_ERROR,
    ]);

    // 3) Abort configured as AG-UI 1.0 cancelled outcome
    const abortProjector = new PiDurableAguiProjector({
      threadId: "t-err",
      runId: "r-abort",
      abortTerminal: "cancelled",
      durableEvents: false,
    });
    const abortEvents = abortProjector.push({
      kind: "view",
      view: viewOf({
        live: {
          runFailure: {
            taskId: 2 as never,
            inputs: [],
            reason: "aborted",
            detail: "cancelled by user",
          },
        },
      }),
    });
    await assertValidAguiStream(abortEvents);
    const abortLast = abortEvents.at(-1);
    expect(abortLast?.type).toBe(EventType.RUN_FINISHED);
    if (abortLast?.type === EventType.RUN_FINISHED) {
      expect(abortLast.outcome).toEqual({ type: "cancelled" });
    }
  });

  it("interleaves initial MESSAGES_SNAPSHOT with incremental events and emits fresh snapshot after compaction", async () => {
    const projector = new PiDurableAguiProjector({
      threadId: "thread-compact",
      runId: "run-compact",
      durableEvents: false,
    });

    const e1 = entry(1, user("Old question 1"));
    const e2 = entry(2, assistant([{ type: "text", text: "Old answer 1" }]));
    const e3 = entry(3, user("Recent question 2"));

    // Initial snapshot primes e1..e3 and emits MESSAGES_SNAPSHOT
    const snapEvents = projector.push({
      kind: "snapshot",
      view: viewOf({ entries: [e1, e2, e3] }),
      emitMessagesSnapshot: true,
    });

    // Incremental assistant reply e4 arrives
    const e4 = entry(4, assistant([{ type: "text", text: "Recent answer 2" }]));
    const deltaEvents = projector.push({
      kind: "view",
      view: viewOf({ entries: [e1, e2, e3, e4] }),
    });

    // Compaction entry e5 summarizes e1..e2 and sets head=3 (keeps e3, e4)
    const e5 = entry(5, user("[Compaction Summary: discussed topic 1]"), {
      kind: "pi.compaction",
      head: 3 as never,
    });
    const compactedEvents = projector.push({
      kind: "view",
      view: viewOf({ entries: [e1, e2, e3, e4, e5] }),
    });

    const allEvents = [...snapEvents, ...deltaEvents, ...compactedEvents, ...projector.finish()];
    await assertValidAguiStream(allEvents);

    const snapshots = allEvents.filter(
      (e): e is MessagesSnapshotEvent => e.type === EventType.MESSAGES_SNAPSHOT,
    );
    expect(snapshots).toHaveLength(2);
    expect(snapshots[0]?.messages.map((m) => m.id)).toEqual(["entry-1", "entry-2", "entry-3"]);
    // After compaction: summary (entry-5) + kept entries (entry-3, entry-4), old e1/e2 dropped!
    expect(snapshots[1]?.messages.map((m) => m.id)).toEqual(["entry-5", "entry-3", "entry-4"]);
    expect(snapshots[1]?.messages[0]?.content).toBe("[Compaction Summary: discussed topic 1]");
  });

  it("handles retries by opening a new messageId for each generation attempt", async () => {
    const projector = new PiDurableAguiProjector({
      threadId: "t-retry",
      runId: "r-retry",
      durableEvents: false,
    });

    const events = [
      ...projector.push({
        kind: "view",
        view: viewOf({
          live: {
            run: { taskId: 1 as never, inputs: [], turns: 0 },
            generation: { attempt: 1, message: assistant([{ type: "text", text: "Attempt 1" }], { stopReason: "pending" }) },
          },
        }),
      }),
      ...projector.push({
        kind: "view",
        view: viewOf({
          live: {
            run: { taskId: 1 as never, inputs: [], turns: 0 },
            generation: { attempt: 2, message: assistant([{ type: "text", text: "Attempt 2" }], { stopReason: "pending" }) },
          },
        }),
      }),
      ...projector.finish(),
    ];

    await assertValidAguiStream(events);

    const starts = events.filter((e) => e.type === EventType.TEXT_MESSAGE_START);
    expect(starts.map((e) => e.messageId)).toEqual(["msg-task-1", "msg-task-1-a2"]);
  });
});
