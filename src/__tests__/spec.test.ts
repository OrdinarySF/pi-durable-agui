import { EventType, type Event } from "@ag-ui/core";
import { enforceEvents } from "@ag-ui/client";
import { from, lastValueFrom, toArray } from "rxjs";
import { describe, expect, it, vi } from "vitest";

import { PROTOCOL_VERSION, stripToSpec } from "../spec.js";

describe("stripToSpec", () => {
  it("strips Pi Durable, Chord, and TanStack internal fields while preserving spec fields", () => {
    const polluted = {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: "msg-1",
      delta: "hello",
      timestamp: 1_700_000_000_000,
      rawEvent: { chordOp: ["r", {}], piTaskId: 42 },
      model: "claude-sonnet-4-5",
      tanstackInternal: { chunkIndex: 3 },
      piEntryId: 99,
      subagentRunId: null,
    } as unknown as Event & Record<string, unknown>;

    const clean = stripToSpec(polluted);

    expect(clean).toEqual({
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: "msg-1",
      delta: "hello",
      timestamp: 1_700_000_000_000,
    });
    expect("rawEvent" in clean).toBe(false);
    expect("model" in clean).toBe(false);
    expect("tanstackInternal" in clean).toBe(false);
    expect("piEntryId" in clean).toBe(false);
    expect("subagentRunId" in clean).toBe(false);
  });

  it("can route unknown fields into legal metadata when preserveUnknownUnderMetadataKey is set", () => {
    const polluted = {
      type: EventType.TOOL_CALL_START,
      toolCallId: "tc-1",
      toolCallName: "lookup",
      parentMessageId: "msg-1",
      piTaskId: 7,
      customInternalFlag: true,
    } as unknown as Event & Record<string, unknown>;

    const clean = stripToSpec(polluted, {
      preserveUnknownUnderMetadataKey: "piInternal",
    });

    expect(clean).toEqual({
      type: EventType.TOOL_CALL_START,
      toolCallId: "tc-1",
      toolCallName: "lookup",
      parentMessageId: "msg-1",
      metadata: {
        piInternal: {
          piTaskId: 7,
          customInternalFlag: true,
        },
      },
    });
  });

  it("sanitizes RUN_FINISHED outcome, interrupts, and TokenUsage so @ag-ui/client enforceEvents emits zero warnings", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const events: Event[] = [
        stripToSpec({
          type: EventType.RUN_STARTED,
          threadId: "t1",
          runId: "r1",
          protocolVersion: PROTOCOL_VERSION,
          extraField: "drop-me",
        } as unknown as Event & Record<string, unknown>),
        stripToSpec({
          type: EventType.RUN_FINISHED,
          threadId: "t1",
          runId: "r1",
          outcome: {
            type: "interrupt",
            interrupts: [
              {
                id: "approval-tc-1",
                reason: "tool_call",
                toolCallId: "tc-1",
                subagentRunId: null,
                internalOnly: "strip-me",
              } as never,
            ],
          },
          usage: [
            {
              provider: "anthropic",
              model: "claude-sonnet-4-5",
              inputTokens: 100,
              outputTokens: 50,
              totalTokens: 150,
              reasoningTokens: null,
              costUsd: 0.01,
            } as never,
          ],
          internalRunSeq: 5,
        } as unknown as Event & Record<string, unknown>),
      ];

      const enforced = await lastValueFrom(from(events).pipe(enforceEvents(), toArray()));
      expect(enforced).toHaveLength(2);
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("rejects unknown event types", () => {
    expect(() =>
      stripToSpec({ type: "PI_PRIVATE_EVENT" } as unknown as Event & Record<string, unknown>),
    ).toThrow(/Unsupported AG-UI event type/);
  });
});
