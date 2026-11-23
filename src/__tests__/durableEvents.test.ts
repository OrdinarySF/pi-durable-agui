import { EventType, type ActivityDeltaEvent, type CustomEvent, type Event } from "@ag-ui/core";
import { enforceEvents, verifyEvents } from "@ag-ui/client";
import type { ConversationView, TaskGraph } from "@earendil-works/pi-durable";
import { from, lastValueFrom, toArray } from "rxjs";
import { describe, expect, it, vi } from "vitest";

import {
  PI_ACTIVITY_TYPES,
  PI_CUSTOM_EVENT_NAMES,
  diffJsonObjectToRfc6902,
} from "../durableEvents.js";
import { PiDurableAguiProjector } from "../projector.js";

function viewOf(docs: Record<string, unknown>): ConversationView {
  return {
    conversation: { id: 7 } as ConversationView["conversation"],
    entries: [],
    docs: docs as ConversationView["docs"],
  };
}

async function verifyStream(events: Event[]): Promise<void> {
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await lastValueFrom(from(events).pipe(enforceEvents(), verifyEvents(), toArray()));
    expect(warnSpy).not.toHaveBeenCalled();
  } finally {
    warnSpy.mockRestore();
  }
}

describe("durable-specific AG-UI events (Phase 5)", () => {
  it("generates valid RFC 6902 patches (escaping JSON Pointer ~ and /) rather than leaking Chord ops", () => {
    const patch = diffJsonObjectToRfc6902(
      { status: "running", "a/b": 1, obsolete: true },
      { status: "done", "a/b": 2, "c~d": "new" },
    );
    expect(patch).toEqual([
      { op: "remove", path: "/obsolete" },
      { op: "replace", path: "/status", value: "done" },
      { op: "replace", path: "/a~1b", value: 2 },
      { op: "add", path: "/c~0d", value: "new" },
    ]);
  });

  it("projects pi.live tools, nestedTools, retry, compaction, pi.inbox, pi.usage, and TaskGraph sleep/signals", async () => {
    const projector = new PiDurableAguiProjector({
      threadId: "thread-durable",
      runId: "run-durable",
    });

    const events: Event[] = [];

    events.push(
      ...projector.push({
        kind: "view",
        view: viewOf({
          "pi.live": {
            run: { taskId: 100, inputs: [1], turns: 0 },
            generation: {
              attempt: 1,
              retry: { at: 1_700_000_005_000, error: "rate_limited" },
            },
            tools: [{ callId: "tc-1", name: "bash", status: "running", output: "line 1\n" }],
            nestedTools: [
              {
                callId: "tc-1/sub1",
                parentCallId: "tc-1",
                parentTaskId: 101,
                taskId: 102,
                name: "read_file",
                status: "running",
                arguments: { path: "README.md" },
              },
            ],
            compactions: [{ taskId: 103, trigger: "threshold", blocking: false, attempt: 1 }],
          },
          "pi.inbox": {
            items: [{ id: 5, mode: "steer", content: "Focus on tests first" }],
          },
          "pi.usage": {
            models: {
              "anthropic/claude-sonnet-4-5": {
                input: 100,
                output: 50,
                cacheRead: 20,
                cacheWrite: 10,
                totalTokens: 180,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
            },
            tools: {},
          },
        }),
      }),
    );

    // Update tool output -> ACTIVITY_DELTA (RFC 6902)
    events.push(
      ...projector.push({
        kind: "view",
        view: viewOf({
          "pi.live": {
            run: { taskId: 100, inputs: [1], turns: 0 },
            tools: [{ callId: "tc-1", name: "bash", status: "done", output: "line 1\nline 2\n" }],
            compactionFailure: {
              taskId: 103,
              trigger: "threshold",
              error: "summary timeout",
            },
          },
          "pi.inbox": { items: [] },
        }),
      }),
    );

    // TaskGraph with sleeping signal task + background task
    const graph: TaskGraph = {
      tasks: {
        "201": {
          id: 201 as never,
          kind: "pi.tool",
          conversationId: 7 as never,
          background: false,
          abortRequested: false,
          conversations: [],
          state: {
            status: "sleeping",
            phase: "wait_approval",
            until: 1_700_000_060_000,
            signals: [{ signal: "approval", key: "tc-1" }],
          },
        },
        "202": {
          id: 202 as never,
          kind: "bg.sync",
          conversationId: 7 as never,
          background: true,
          abortRequested: false,
          conversations: [],
          state: {
            status: "running",
            phase: "sync",
          },
        },
      },
    };
    events.push(...projector.push({ kind: "task_graph", conversationId: 7, graph }));
    events.push(...projector.finish());

    await verifyStream(events);

    const activityTypes = events
      .filter((e) => e.type === EventType.ACTIVITY_SNAPSHOT)
      .map((e) => e.activityType);
    expect(activityTypes).toEqual(
      expect.arrayContaining([
        PI_ACTIVITY_TYPES.TOOL_PROGRESS,
        PI_ACTIVITY_TYPES.NESTED_TOOL,
        PI_ACTIVITY_TYPES.COMPACTION,
        PI_ACTIVITY_TYPES.TASK_GRAPH,
      ]),
    );

    const toolDelta = events.find(
      (e): e is ActivityDeltaEvent =>
        e.type === EventType.ACTIVITY_DELTA && e.activityType === PI_ACTIVITY_TYPES.TOOL_PROGRESS,
    );
    expect(toolDelta).toBeDefined();
    expect(toolDelta?.patch).toEqual(
      expect.arrayContaining([
        { op: "replace", path: "/status", value: "done" },
        { op: "replace", path: "/output", value: "line 1\nline 2\n" },
      ]),
    );

    const customNames = events
      .filter((e): e is CustomEvent => e.type === EventType.CUSTOM)
      .map((e) => e.name);
    expect(customNames).toEqual(
      expect.arrayContaining([
        PI_CUSTOM_EVENT_NAMES.GENERATION_RETRY,
        PI_CUSTOM_EVENT_NAMES.COMPACTION_FAILED,
        PI_CUSTOM_EVENT_NAMES.INBOX_UPDATED,
        PI_CUSTOM_EVENT_NAMES.USAGE_UPDATED,
        PI_CUSTOM_EVENT_NAMES.TASK_SLEEPING,
        PI_CUSTOM_EVENT_NAMES.BACKGROUND_STATUS,
      ]),
    );
  });

  it("projects subagent lifecycle and attributes subagent messages with subagentRunId", async () => {
    const projector = new PiDurableAguiProjector({
      threadId: "thread-sub",
      runId: "run-sub",
      durableEvents: false,
    });

    const events: Event[] = [
      ...projector.push({
        kind: "subagent_started",
        subagentRunId: "sub-1",
        name: "researcher",
        description: "Reads docs",
        parentToolCallId: "tc-delegate",
      }),
      ...projector.push({
        kind: "subagent_view",
        subagentRunId: "sub-1",
        view: {
          conversation: { id: 9 } as ConversationView["conversation"],
          entries: [
            {
              id: 1,
              kind: "pi.assistant",
              conversationId: 9,
              model: [
                {
                  role: "assistant",
                  content: [{ type: "text", text: "Subagent findings" }],
                  api: "stub",
                  provider: "stub",
                  model: "stub-1",
                  usage: {
                    input: 0,
                    output: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 0,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                  },
                  stopReason: "stop",
                  timestamp: 0,
                },
              ],
            } as unknown as ConversationView["entries"][number],
          ],
          docs: {},
        },
      }),
      ...projector.push({
        kind: "subagent_finished",
        subagentRunId: "sub-1",
        result: { summary: "ok" },
      }),
      ...projector.finish(),
    ];

    await verifyStream(events);

    expect(events.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.SUBAGENT_STARTED,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_END,
      EventType.SUBAGENT_FINISHED,
      EventType.RUN_FINISHED,
    ]);
    const textStart = events.find((e) => e.type === EventType.TEXT_MESSAGE_START);
    expect(textStart?.type === EventType.TEXT_MESSAGE_START && textStart.subagentRunId).toBe(
      "sub-1",
    );
  });
});
