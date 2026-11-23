import {
  EventType,
  type Event,
  type Interrupt,
  type RunErrorEvent,
  type RunFinishedEvent,
  type RunFinishedOutcome,
  type RunStartedEvent,
  type SubagentErrorEvent,
  type SubagentFinishedEvent,
  type SubagentFinishedOutcome,
  type SubagentStartedEvent,
  type TokenUsage,
} from "@ag-ui/core";
import type { Op } from "@earendil-works/chord/delta";
import type {
  AssistantMessage as PiAssistantMessage,
  ToolResultMessage as PiToolResultMessage,
  Usage as PiUsage,
} from "@earendil-works/pi-ai";
import type {
  ContextView,
  ConversationView,
  EntryRecord,
  LiveState,
  TaskGraph,
} from "@earendil-works/pi-durable";

import {
  DurableEventsProjector,
  liveStateOf,
  type DurableEventOptions,
} from "./durableEvents.js";
import {
  assistantTaskMessageId,
  canonicalMessageIdForEntry,
  modelMessagesOf,
  piContentToAgui,
  piUsageToAguiTokenUsage,
  projectMessagesSnapshot,
  reasoningMessageId,
  resolveActiveEntries,
  toolResultMessageId,
} from "./snapshot.js";
import { PROTOCOL_VERSION, stripToSpec, type StripToSpecOptions } from "./spec.js";

type PiAssistantBlock = PiAssistantMessage["content"][number];

export type PiDurableChange =
  | {
      readonly kind: "snapshot";
      readonly view: ConversationView;
      readonly fullEntries?: readonly EntryRecord[];
      /** Authoritative ContextView from `conversation.context()`. Preferred over `fullEntries` when present. */
      readonly contextView?: ContextView;
      /** Emit `MESSAGES_SNAPSHOT` immediately from the snapshot. Default: true. */
      readonly emitMessagesSnapshot?: boolean;
    }
  | {
      readonly kind: "view";
      readonly view: ConversationView;
      /**
       * Optional Chord ops from `Conversation.watch()`. Never forwarded directly as AG-UI
       * `STATE_DELTA` because Chord ops are not RFC 6902 JSON Patch.
       */
      readonly ops?: readonly Op[];
      readonly fullEntries?: readonly EntryRecord[];
      /** Authoritative ContextView supplied when a `head` or `edits` rewrite is observed. */
      readonly contextView?: ContextView;
    }
  | {
      readonly kind: "context_snapshot";
      readonly contextView: ContextView;
    }
  | {
      readonly kind: "task_graph";
      readonly conversationId: number;
      readonly graph: TaskGraph;
    }
  | {
      readonly kind: "subagent_started";
      readonly subagentRunId: string;
      readonly name: string;
      readonly description?: string;
      readonly parentSubagentRunId?: string;
      readonly parentToolCallId?: string;
      readonly parentMessageId?: string;
    }
  | {
      readonly kind: "subagent_view";
      readonly subagentRunId: string;
      readonly view: ConversationView;
    }
  | {
      readonly kind: "subagent_finished";
      readonly subagentRunId: string;
      readonly result?: unknown;
      readonly outcome?: SubagentFinishedOutcome;
    }
  | {
      readonly kind: "subagent_error";
      readonly subagentRunId: string;
      readonly message: string;
      readonly code?: string;
    }
  | {
      readonly kind: "terminal";
      readonly outcome?: RunFinishedOutcome;
      readonly error?: { readonly message: string; readonly code?: string };
    };

export type ProjectorOptions = {
  readonly threadId: string;
  readonly runId: string;
  readonly parentRunId?: string;
  /** Emit `RUN_STARTED` automatically before the first event. Default: true. */
  readonly emitRunStarted?: boolean;
  /** Include reasoning messages in `MESSAGES_SNAPSHOT`. Default: true. */
  readonly includeReasoningInSnapshot?: boolean;
  /** Emit `RUN_FINISHED` automatically when a live run transitions from busy to idle. Default: false. */
  readonly autoFinishOnIdle?: boolean;
  /** How an aborted run terminates: `RUN_ERROR` (code: "aborted") or `RUN_FINISHED` (outcome: cancelled). Default: "run_error". */
  readonly abortTerminal?: "run_error" | "cancelled";
  /** Enable/configure Phase 5 durable-specific events. Pass `false` to disable all. */
  readonly durableEvents?: boolean | DurableEventOptions;
  /** Options passed to `stripToSpec` on every emitted event. */
  readonly stripOptions?: StripToSpecOptions;
  /** Clock used for event timestamps. Defaults to `Date.now`. */
  readonly now?: () => number;
};

type LaneState = {
  readonly subagentRunId?: string;
  readonly durable: DurableEventsProjector | undefined;
  readonly seenEntries: Set<number>;
  readonly knownEntries: Map<number, EntryRecord>;
  activeMessage: boolean;
  messageId: string;
  currentTurnKey: string | undefined;
  emittedMessageIds: Set<string>;
  syntheticTurn: number;
  textOpen: boolean;
  sentBlockText: Map<number, string>;
  openReasoning: Set<number>;
  startedToolCalls: Set<string>;
  endedToolCalls: Set<string>;
  sentToolArgs: Map<string, string>;
  reportedFailureTaskId: number | undefined;
  lastHeadEntryId: number | undefined;
  observedRun: boolean;
};

function createLaneState(
  subagentRunId: string | undefined,
  durableOptions: boolean | DurableEventOptions | undefined,
): LaneState {
  let durable: DurableEventsProjector | undefined;
  if (durableOptions !== false) {
    const resolvedOptions: DurableEventOptions =
      typeof durableOptions === "object" ? durableOptions : {};
    durable = new DurableEventsProjector({
      ...resolvedOptions,
      ...(subagentRunId !== undefined ? { subagentRunId } : {}),
    });
  }

  return {
    ...(subagentRunId !== undefined ? { subagentRunId } : {}),
    durable,
    seenEntries: new Set(),
    knownEntries: new Map(),
    activeMessage: false,
    messageId: "",
    currentTurnKey: undefined,
    emittedMessageIds: new Set(),
    syntheticTurn: 0,
    textOpen: false,
    sentBlockText: new Map(),
    openReasoning: new Set(),
    startedToolCalls: new Set(),
    endedToolCalls: new Set(),
    sentToolArgs: new Map(),
    reportedFailureTaskId: undefined,
    lastHeadEntryId: undefined,
    observedRun: false,
  };
}

function attachSubagent<E extends Event>(
  event: E,
  subagentRunId: string | undefined,
): E {
  if (subagentRunId === undefined) {
    return event;
  }
  return { ...event, subagentRunId };
}

function tryJsonEqual(raw: string, expected: unknown): boolean {
  try {
    return JSON.stringify(JSON.parse(raw)) === JSON.stringify(expected);
  } catch {
    return false;
  }
}

function aggregateRunUsage(usages: ReadonlyArray<TokenUsage>): TokenUsage[] {
  const byKey = new Map<string, TokenUsage>();
  for (const entry of usages) {
    const key = `${entry.provider ?? ""}\0${entry.model ?? ""}`;
    const existing = byKey.get(key);
    if (existing === undefined) {
      byKey.set(key, { ...entry });
      continue;
    }
    const addOpt = (a: number | undefined, b: number | undefined): number | undefined => {
      if (a === undefined && b === undefined) {
        return undefined;
      }
      return (a ?? 0) + (b ?? 0);
    };
    const merged: TokenUsage = {
      ...(existing.provider !== undefined ? { provider: existing.provider } : {}),
      ...(existing.model !== undefined ? { model: existing.model } : {}),
    };
    const inputTokens = addOpt(existing.inputTokens, entry.inputTokens);
    const outputTokens = addOpt(existing.outputTokens, entry.outputTokens);
    const totalTokens = addOpt(existing.totalTokens, entry.totalTokens);
    const reasoningTokens = addOpt(existing.reasoningTokens, entry.reasoningTokens);
    const cachedInputTokens = addOpt(existing.cachedInputTokens, entry.cachedInputTokens);
    const cacheWriteInputTokens = addOpt(
      existing.cacheWriteInputTokens,
      entry.cacheWriteInputTokens,
    );
    if (inputTokens !== undefined) {
      merged.inputTokens = inputTokens;
    }
    if (outputTokens !== undefined) {
      merged.outputTokens = outputTokens;
    }
    if (totalTokens !== undefined) {
      merged.totalTokens = totalTokens;
    }
    if (reasoningTokens !== undefined) {
      merged.reasoningTokens = reasoningTokens;
    }
    if (cachedInputTokens !== undefined) {
      merged.cachedInputTokens = cachedInputTokens;
    }
    if (cacheWriteInputTokens !== undefined) {
      merged.cacheWriteInputTokens = cacheWriteInputTokens;
    }
    byKey.set(key, merged);
  }
  return [...byKey.values()];
}

function hasUsableTokens(usage: PiUsage | undefined): usage is PiUsage {
  if (usage === undefined) {
    return false;
  }
  return (
    usage.input > 0 ||
    usage.output > 0 ||
    usage.cacheRead > 0 ||
    usage.cacheWrite > 0 ||
    usage.totalTokens > 0
  );
}

/**
 * Stateful source-to-event projector converting Pi Durable `ConversationView` / `TaskGraph`
 * observations into spec-compliant AG-UI 1.0 events with stable IDs and guaranteed terminal
 * lifecycle semantics.
 */
export class PiDurableAguiProjector {
  private readonly threadId: string;
  private readonly runId: string;
  private readonly parentRunId: string | undefined;
  private readonly emitRunStarted: boolean;
  private readonly includeReasoningInSnapshot: boolean;
  private readonly autoFinishOnIdle: boolean;
  private readonly abortTerminal: "run_error" | "cancelled";
  private readonly durableOptions: boolean | DurableEventOptions | undefined;
  private readonly stripOptions: StripToSpecOptions;
  private readonly now: () => number;

  private readonly rootLane: LaneState;
  private readonly subagentLanes = new Map<string, LaneState>();
  private readonly activeSubagents = new Set<string>();
  private readonly runUsageEntries: TokenUsage[] = [];

  private runStartedEmitted = false;
  private terminated = false;

  constructor(options: ProjectorOptions) {
    this.threadId = options.threadId;
    this.runId = options.runId;
    this.parentRunId = options.parentRunId;
    this.emitRunStarted = options.emitRunStarted ?? true;
    this.includeReasoningInSnapshot = options.includeReasoningInSnapshot ?? true;
    this.autoFinishOnIdle = options.autoFinishOnIdle ?? false;
    this.abortTerminal = options.abortTerminal ?? "run_error";
    this.durableOptions = options.durableEvents;
    this.stripOptions = options.stripOptions ?? {};
    this.now = options.now ?? Date.now;
    this.rootLane = createLaneState(undefined, this.durableOptions);
  }

  get isTerminated(): boolean {
    return this.terminated;
  }

  get hasStarted(): boolean {
    return this.runStartedEmitted;
  }

  private ensureRunStarted(out: Event[]): void {
    if (this.runStartedEmitted || !this.emitRunStarted) {
      return;
    }
    this.runStartedEmitted = true;
    const event: RunStartedEvent = {
      type: EventType.RUN_STARTED,
      threadId: this.threadId,
      runId: this.runId,
      protocolVersion: PROTOCOL_VERSION,
      timestamp: this.now(),
    };
    if (this.parentRunId !== undefined) {
      event.parentRunId = this.parentRunId;
    }
    out.push(event);
  }

  private closeText(lane: LaneState, out: Event[]): void {
    if (!lane.textOpen) {
      return;
    }
    lane.textOpen = false;
    out.push(
      attachSubagent(
        {
          type: EventType.TEXT_MESSAGE_END,
          messageId: lane.messageId,
        },
        lane.subagentRunId,
      ),
    );
  }

  private closeReasoning(lane: LaneState, out: Event[]): void {
    for (const contentIndex of lane.openReasoning) {
      const id = reasoningMessageId(lane.messageId, contentIndex);
      out.push(
        attachSubagent(
          {
            type: EventType.REASONING_MESSAGE_END,
            messageId: id,
          },
          lane.subagentRunId,
        ),
      );
      out.push(
        attachSubagent(
          {
            type: EventType.REASONING_END,
            messageId: id,
          },
          lane.subagentRunId,
        ),
      );
    }
    lane.openReasoning = new Set();
  }

  private closeOpenToolCalls(lane: LaneState, out: Event[]): void {
    for (const toolCallId of lane.startedToolCalls) {
      if (lane.endedToolCalls.has(toolCallId)) {
        continue;
      }
      lane.endedToolCalls.add(toolCallId);
      out.push(
        attachSubagent(
          {
            type: EventType.TOOL_CALL_END,
            toolCallId,
          },
          lane.subagentRunId,
        ),
      );
    }
  }

  private closeLaneOpenSpans(lane: LaneState, out: Event[]): void {
    this.closeReasoning(lane, out);
    this.closeText(lane, out);
    this.closeOpenToolCalls(lane, out);
    lane.activeMessage = false;
    lane.currentTurnKey = undefined;
  }

  private closeAllOpenSpans(out: Event[]): void {
    this.closeLaneOpenSpans(this.rootLane, out);
    for (const subagentRunId of [...this.activeSubagents]) {
      const subLane = this.subagentLanes.get(subagentRunId);
      if (subLane !== undefined) {
        this.closeLaneOpenSpans(subLane, out);
      }
      this.activeSubagents.delete(subagentRunId);
      const finished: SubagentFinishedEvent = {
        type: EventType.SUBAGENT_FINISHED,
        subagentRunId,
        outcome: { type: "success" },
      };
      out.push(finished);
    }
  }

  private sendText(lane: LaneState, out: Event[], contentIndex: number, delta: string): void {
    if (delta.length === 0) {
      return;
    }
    this.closeReasoning(lane, out);
    if (!lane.textOpen) {
      lane.textOpen = true;
      lane.emittedMessageIds.add(lane.messageId);
      out.push(
        attachSubagent(
          {
            type: EventType.TEXT_MESSAGE_START,
            messageId: lane.messageId,
            role: "assistant",
          },
          lane.subagentRunId,
        ),
      );
    }
    lane.sentBlockText.set(contentIndex, (lane.sentBlockText.get(contentIndex) ?? "") + delta);
    out.push(
      attachSubagent(
        {
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: lane.messageId,
          delta,
        },
        lane.subagentRunId,
      ),
    );
  }

  private sendThinking(lane: LaneState, out: Event[], contentIndex: number, delta: string): void {
    if (delta.length === 0) {
      return;
    }
    const id = reasoningMessageId(lane.messageId, contentIndex);
    if (!lane.openReasoning.has(contentIndex)) {
      if (lane.sentBlockText.has(contentIndex)) {
        return;
      }
      this.closeText(lane, out);
      lane.openReasoning.add(contentIndex);
      lane.emittedMessageIds.add(lane.messageId);
      out.push(
        attachSubagent(
          {
            type: EventType.REASONING_START,
            messageId: id,
          },
          lane.subagentRunId,
        ),
      );
      out.push(
        attachSubagent(
          {
            type: EventType.REASONING_MESSAGE_START,
            messageId: id,
            role: "reasoning",
          },
          lane.subagentRunId,
        ),
      );
    }
    lane.sentBlockText.set(contentIndex, (lane.sentBlockText.get(contentIndex) ?? "") + delta);
    out.push(
      attachSubagent(
        {
          type: EventType.REASONING_MESSAGE_CONTENT,
          messageId: id,
          delta,
        },
        lane.subagentRunId,
      ),
    );
  }

  private startToolCall(
    lane: LaneState,
    out: Event[],
    toolCallId: string,
    toolCallName: string,
  ): void {
    if (lane.startedToolCalls.has(toolCallId)) {
      return;
    }
    lane.startedToolCalls.add(toolCallId);
    lane.emittedMessageIds.add(lane.messageId);
    this.closeReasoning(lane, out);
    this.closeText(lane, out);
    out.push(
      attachSubagent(
        {
          type: EventType.TOOL_CALL_START,
          toolCallId,
          toolCallName,
          parentMessageId: lane.messageId,
        },
        lane.subagentRunId,
      ),
    );
  }

  private streamPartialToolArgs(
    lane: LaneState,
    out: Event[],
    toolCallId: string,
    partialJson: unknown,
  ): void {
    if (typeof partialJson !== "string" || partialJson.length === 0) {
      return;
    }
    const prev = lane.sentToolArgs.get(toolCallId) ?? "";
    if (!partialJson.startsWith(prev) || partialJson.length <= prev.length) {
      return;
    }
    const delta = partialJson.slice(prev.length);
    lane.sentToolArgs.set(toolCallId, partialJson);
    out.push(
      attachSubagent(
        {
          type: EventType.TOOL_CALL_ARGS,
          toolCallId,
          delta,
        },
        lane.subagentRunId,
      ),
    );
  }

  private syncBlock(
    lane: LaneState,
    out: Event[],
    contentIndex: number,
    block: PiAssistantBlock,
  ): void {
    const unsent = (full: string): string =>
      full.slice((lane.sentBlockText.get(contentIndex) ?? "").length);

    if (block.type === "text") {
      this.sendText(lane, out, contentIndex, unsent(block.text));
      return;
    }
    if (block.type === "thinking") {
      this.sendThinking(lane, out, contentIndex, unsent(block.thinking));
      return;
    }
    if (block.type === "toolCall" && block.id !== "") {
      this.startToolCall(lane, out, block.id, block.name);
      const rawBlock = block as unknown as { partialJson?: unknown };
      this.streamPartialToolArgs(lane, out, block.id, rawBlock.partialJson);
    }
  }

  private syncAssistantMessage(
    lane: LaneState,
    out: Event[],
    message: PiAssistantMessage,
  ): void {
    message.content.forEach((block, contentIndex) => {
      this.syncBlock(lane, out, contentIndex, block);
    });
  }

  private liveMessageId(lane: LaneState, live: LiveState, attempt: number): string {
    if (live.run !== undefined) {
      const canonical = assistantTaskMessageId(live.run.taskId, lane.subagentRunId);
      if (attempt === 1 || !lane.emittedMessageIds.has(canonical)) {
        return canonical;
      }
      return `${canonical}-a${attempt}`;
    }
    const prefix =
      lane.subagentRunId === undefined ? this.runId : `${this.runId}-${lane.subagentRunId}`;
    lane.syntheticTurn += 1;
    return `msg-${prefix}-m${lane.syntheticTurn}-a${attempt}`;
  }

  private liveTurnKey(live: LiveState, attempt: number): string {
    if (live.run !== undefined) {
      return `run:${live.run.taskId}:turn:${live.run.turns}:attempt:${attempt}`;
    }
    return `attempt:${attempt}`;
  }

  private openMessage(
    lane: LaneState,
    out: Event[],
    messageId: string,
    turnKey: string | undefined,
    message: PiAssistantMessage,
  ): void {
    if (lane.activeMessage) {
      this.closeReasoning(lane, out);
      this.closeText(lane, out);
      this.closeOpenToolCalls(lane, out);
    }
    lane.activeMessage = true;
    lane.messageId = messageId;
    lane.currentTurnKey = turnKey;
    lane.sentBlockText = new Map();
    lane.openReasoning = new Set();
    this.syncAssistantMessage(lane, out, message);
  }

  private finishAssistantEntry(
    lane: LaneState,
    out: Event[],
    entry: EntryRecord,
    message: PiAssistantMessage,
    indexInEntry: number,
    totalInEntry: number,
  ): void {
    const canonicalId = canonicalMessageIdForEntry(
      entry,
      message,
      indexInEntry,
      totalInEntry,
      lane.subagentRunId,
    );
    if (!lane.activeMessage) {
      this.openMessage(lane, out, canonicalId, undefined, message);
    } else {
      this.syncAssistantMessage(lane, out, message);
    }

    if (hasUsableTokens(message.usage)) {
      this.runUsageEntries.push(
        piUsageToAguiTokenUsage(message.usage, {
          provider: message.provider,
          model: message.model,
        }),
      );
    }

    this.closeReasoning(lane, out);
    this.closeText(lane, out);

    for (const block of message.content) {
      if (block.type !== "toolCall" || block.id === "" || lane.endedToolCalls.has(block.id)) {
        continue;
      }
      this.startToolCall(lane, out, block.id, block.name);
      const finalArgs = JSON.stringify(block.arguments);
      const prev = lane.sentToolArgs.get(block.id) ?? "";
      if (prev.length === 0) {
        out.push(
          attachSubagent(
            {
              type: EventType.TOOL_CALL_ARGS,
              toolCallId: block.id,
              delta: finalArgs,
            },
            lane.subagentRunId,
          ),
        );
        lane.sentToolArgs.set(block.id, finalArgs);
      } else if (finalArgs.startsWith(prev)) {
        const remaining = finalArgs.slice(prev.length);
        if (remaining.length > 0) {
          out.push(
            attachSubagent(
              {
                type: EventType.TOOL_CALL_ARGS,
                toolCallId: block.id,
                delta: remaining,
              },
              lane.subagentRunId,
            ),
          );
          lane.sentToolArgs.set(block.id, finalArgs);
        }
      } else if (!tryJsonEqual(prev, block.arguments)) {
        // Non-prefix partial JSON cannot be patched incrementally; emit only when nothing was sent.
        out.push(
          attachSubagent(
            {
              type: EventType.TOOL_CALL_ARGS,
              toolCallId: block.id,
              delta: finalArgs,
            },
            lane.subagentRunId,
          ),
        );
        lane.sentToolArgs.set(block.id, finalArgs);
      }

      lane.endedToolCalls.add(block.id);
      out.push(
        attachSubagent(
          {
            type: EventType.TOOL_CALL_END,
            toolCallId: block.id,
          },
          lane.subagentRunId,
        ),
      );
    }

    lane.activeMessage = false;
    lane.currentTurnKey = undefined;

    if (lane.subagentRunId === undefined) {
      if (message.stopReason === "error") {
        this.emitTerminalError(out, message.errorMessage ?? "model_error", "model_error");
      } else if (message.stopReason === "aborted") {
        this.emitAbortTerminal(out, message.errorMessage ?? "aborted");
      }
    }
  }

  private emitToolResultEntry(
    lane: LaneState,
    out: Event[],
    message: PiToolResultMessage,
  ): void {
    const event = attachSubagent(
      {
        type: EventType.TOOL_CALL_RESULT,
        messageId: toolResultMessageId(message.toolCallId),
        toolCallId: message.toolCallId,
        content: piContentToAgui(message.content),
        role: "tool" as const,
        ...(message.isError ? { metadata: { isError: true } } : {}),
      },
      lane.subagentRunId,
    );
    out.push(event);
  }

  private emitTerminalFinished(out: Event[], outcome?: RunFinishedOutcome): void {
    if (this.terminated) {
      return;
    }
    this.ensureRunStarted(out);
    this.closeAllOpenSpans(out);
    this.terminated = true;
    const usage = aggregateRunUsage(this.runUsageEntries);
    const event: RunFinishedEvent = {
      type: EventType.RUN_FINISHED,
      threadId: this.threadId,
      runId: this.runId,
      outcome: outcome ?? { type: "success" },
      timestamp: this.now(),
    };
    if (usage.length > 0) {
      event.usage = usage;
    }
    out.push(event);
  }

  private emitTerminalError(out: Event[], message: string, code?: string): void {
    if (this.terminated) {
      return;
    }
    this.ensureRunStarted(out);
    this.closeAllOpenSpans(out);
    this.terminated = true;
    const usage = aggregateRunUsage(this.runUsageEntries);
    const event: RunErrorEvent = {
      type: EventType.RUN_ERROR,
      message,
      timestamp: this.now(),
    };
    if (code !== undefined) {
      event.code = code;
    }
    if (usage.length > 0) {
      event.usage = usage;
    }
    out.push(event);
  }

  private emitAbortTerminal(out: Event[], detail: string): void {
    if (this.abortTerminal === "cancelled") {
      this.emitTerminalFinished(out, { type: "cancelled" });
    } else {
      this.emitTerminalError(out, detail, "aborted");
    }
  }

  private recordEntries(lane: LaneState, entries: readonly EntryRecord[]): boolean {
    let rewritten = false;
    for (const entry of entries) {
      const existing = lane.knownEntries.get(entry.id);
      if (existing !== undefined && existing.kind !== entry.kind) {
        rewritten = true;
      }
      lane.knownEntries.set(entry.id, entry);
    }
    return rewritten;
  }

  private sortedKnownEntries(lane: LaneState): EntryRecord[] {
    return [...lane.knownEntries.values()].sort((a, b) => a.id - b.id);
  }

  private latestHeadId(entries: readonly EntryRecord[]): number | undefined {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i];
      if (entry !== undefined && entry.head !== undefined) {
        return entry.id;
      }
    }
    return undefined;
  }

  private projectLaneView(
    lane: LaneState,
    view: ConversationView,
    fullEntries: readonly EntryRecord[] | undefined,
    contextView: ContextView | undefined,
    out: Event[],
  ): void {
    const entries = fullEntries ?? view.entries;
    const hadRewrite = this.recordEntries(lane, entries);
    const allKnown = this.sortedKnownEntries(lane);
    const currentHeadId = this.latestHeadId(allKnown);
    const headChanged = currentHeadId !== undefined && currentHeadId !== lane.lastHeadEntryId;
    const hasNewEdits = entries.some(
      (entry) => !lane.seenEntries.has(entry.id) && entry.edits !== undefined && entry.edits.length > 0,
    );

    if (headChanged || hadRewrite || hasNewEdits) {
      lane.lastHeadEntryId = currentHeadId;
      for (const entry of entries) {
        lane.seenEntries.add(entry.id);
      }
      if (lane.subagentRunId === undefined) {
        const active = resolveActiveEntries(allKnown);
        lane.knownEntries.clear();
        for (const entry of active) {
          lane.knownEntries.set(entry.id, entry);
          lane.seenEntries.add(entry.id);
        }
        this.closeLaneOpenSpans(lane, out);
        out.push(
          projectMessagesSnapshot(contextView ?? active, {
            includeReasoning: this.includeReasoningInSnapshot,
            activeOnly: contextView === undefined,
            timestamp: this.now(),
          }),
        );
      }
    } else {
      for (const entry of entries) {
        if (lane.seenEntries.has(entry.id)) {
          continue;
        }
        lane.seenEntries.add(entry.id);
        const modelMessages = modelMessagesOf(entry);
        for (let idx = 0; idx < modelMessages.length; idx += 1) {
          const message = modelMessages[idx];
          if (message === undefined) {
            continue;
          }
          if (message.role === "assistant") {
            this.finishAssistantEntry(lane, out, entry, message, idx, modelMessages.length);
            if (this.terminated) {
              return;
            }
          } else if (message.role === "toolResult") {
            this.emitToolResultEntry(lane, out, message);
          }
        }
      }
    }

    if (this.terminated) {
      return;
    }

    const live = liveStateOf(view);
    if (live.run !== undefined) {
      lane.observedRun = true;
    }

    const liveMessage = live.generation?.message as PiAssistantMessage | undefined;
    if (liveMessage !== undefined) {
      const attempt = live.generation?.attempt ?? 1;
      const turnKey = this.liveTurnKey(live, attempt);
      if (!lane.activeMessage || lane.currentTurnKey !== turnKey) {
        this.openMessage(lane, out, this.liveMessageId(lane, live, attempt), turnKey, liveMessage);
      } else {
        this.syncAssistantMessage(lane, out, liveMessage);
      }
    }

    if (lane.durable !== undefined) {
      out.push(...lane.durable.projectView(view));
    }

    if (
      lane.subagentRunId === undefined &&
      live.runFailure !== undefined &&
      lane.reportedFailureTaskId !== live.runFailure.taskId
    ) {
      lane.reportedFailureTaskId = live.runFailure.taskId;
      const detail = live.runFailure.detail ?? live.runFailure.reason;
      if (live.runFailure.reason === "aborted") {
        this.emitAbortTerminal(out, detail);
      } else {
        this.emitTerminalError(out, detail, live.runFailure.reason);
      }
      return;
    }

    if (
      lane.subagentRunId === undefined &&
      this.autoFinishOnIdle &&
      lane.observedRun &&
      live.run === undefined &&
      live.runFailure === undefined
    ) {
      this.emitTerminalFinished(out, { type: "success" });
    }
  }

  /**
   * Primes the projector with an existing view so already-committed entries up to `upToEntryId`
   * are not re-emitted as deltas. Optionally emits a `MESSAGES_SNAPSHOT`.
   */
  prime(
    view: ConversationView,
    options: {
      readonly upToEntryId?: number;
      readonly fullEntries?: readonly EntryRecord[];
      readonly contextView?: ContextView;
      readonly emitMessagesSnapshot?: boolean;
    } = {},
  ): Event[] {
    const out: Event[] = [];
    if (this.terminated) {
      return out;
    }
    this.ensureRunStarted(out);

    const entries = options.fullEntries ?? view.entries;
    const active = resolveActiveEntries(entries);
    this.rootLane.knownEntries.clear();
    for (const entry of active) {
      this.rootLane.knownEntries.set(entry.id, entry);
    }
    this.rootLane.lastHeadEntryId = this.latestHeadId(active);

    for (const entry of entries) {
      if (options.upToEntryId === undefined || entry.id <= options.upToEntryId) {
        this.rootLane.seenEntries.add(entry.id);
      }
    }

    const live = liveStateOf(view);
    if (live.run !== undefined) {
      this.rootLane.observedRun = true;
    }

    if (options.emitMessagesSnapshot === true) {
      out.push(
        projectMessagesSnapshot(options.contextView ?? active, {
          includeReasoning: this.includeReasoningInSnapshot,
          activeOnly: options.contextView === undefined,
          timestamp: this.now(),
        }),
      );
    }

    return out.map((event) => stripToSpec(event, this.stripOptions));
  }

  /** Processes one `PiDurableChange` and returns zero or more spec-sanitized AG-UI events. */
  push(change: PiDurableChange): Event[] {
    if (this.terminated) {
      return [];
    }

    const out: Event[] = [];
    this.ensureRunStarted(out);

    switch (change.kind) {
      case "snapshot": {
        const entries = change.fullEntries ?? change.view.entries;
        const active = resolveActiveEntries(entries);
        this.rootLane.knownEntries.clear();
        for (const entry of active) {
          this.rootLane.knownEntries.set(entry.id, entry);
          this.rootLane.seenEntries.add(entry.id);
        }
        for (const entry of entries) {
          this.rootLane.seenEntries.add(entry.id);
        }
        this.rootLane.lastHeadEntryId = this.latestHeadId(active);
        const live = liveStateOf(change.view);
        if (live.run !== undefined) {
          this.rootLane.observedRun = true;
        }
        if (change.emitMessagesSnapshot ?? true) {
          out.push(
            projectMessagesSnapshot(change.contextView ?? active, {
              includeReasoning: this.includeReasoningInSnapshot,
              activeOnly: change.contextView === undefined,
              timestamp: this.now(),
            }),
          );
        }
        if (this.rootLane.durable !== undefined) {
          out.push(...this.rootLane.durable.projectView(change.view));
        }
        break;
      }

      case "view": {
        this.projectLaneView(
          this.rootLane,
          change.view,
          change.fullEntries,
          change.contextView,
          out,
        );
        break;
      }

      case "context_snapshot": {
        this.closeLaneOpenSpans(this.rootLane, out);
        out.push(
          projectMessagesSnapshot(change.contextView, {
            includeReasoning: this.includeReasoningInSnapshot,
            timestamp: this.now(),
          }),
        );
        break;
      }

      case "task_graph": {
        if (this.rootLane.durable !== undefined) {
          out.push(...this.rootLane.durable.projectTaskGraph(change.conversationId, change.graph));
        }
        break;
      }

      case "subagent_started": {
        if (!this.activeSubagents.has(change.subagentRunId)) {
          this.activeSubagents.add(change.subagentRunId);
          this.subagentLanes.set(
            change.subagentRunId,
            createLaneState(change.subagentRunId, this.durableOptions),
          );
          const started: SubagentStartedEvent = {
            type: EventType.SUBAGENT_STARTED,
            subagentRunId: change.subagentRunId,
            name: change.name,
            timestamp: this.now(),
          };
          if (change.description !== undefined) {
            started.description = change.description;
          }
          if (change.parentSubagentRunId !== undefined) {
            started.parentSubagentRunId = change.parentSubagentRunId;
          }
          if (change.parentToolCallId !== undefined) {
            started.parentToolCallId = change.parentToolCallId;
          }
          if (change.parentMessageId !== undefined) {
            started.parentMessageId = change.parentMessageId;
          }
          out.push(started);
        }
        break;
      }

      case "subagent_view": {
        let subLane = this.subagentLanes.get(change.subagentRunId);
        if (subLane === undefined) {
          subLane = createLaneState(change.subagentRunId, this.durableOptions);
          this.subagentLanes.set(change.subagentRunId, subLane);
        }
        this.projectLaneView(subLane, change.view, undefined, undefined, out);
        break;
      }

      case "subagent_finished": {
        const subLane = this.subagentLanes.get(change.subagentRunId);
        if (subLane !== undefined) {
          this.closeLaneOpenSpans(subLane, out);
        }
        if (this.activeSubagents.delete(change.subagentRunId)) {
          const finished: SubagentFinishedEvent = {
            type: EventType.SUBAGENT_FINISHED,
            subagentRunId: change.subagentRunId,
            outcome: change.outcome ?? { type: "success" },
            timestamp: this.now(),
          };
          if (change.result !== undefined) {
            finished.result = change.result;
          }
          out.push(finished);
        }
        break;
      }

      case "subagent_error": {
        const subLane = this.subagentLanes.get(change.subagentRunId);
        if (subLane !== undefined) {
          this.closeLaneOpenSpans(subLane, out);
        }
        if (this.activeSubagents.delete(change.subagentRunId)) {
          const errored: SubagentErrorEvent = {
            type: EventType.SUBAGENT_ERROR,
            subagentRunId: change.subagentRunId,
            message: change.message,
            timestamp: this.now(),
          };
          if (change.code !== undefined) {
            errored.code = change.code;
          }
          out.push(errored);
        }
        break;
      }

      case "terminal": {
        if (change.error !== undefined) {
          this.emitTerminalError(out, change.error.message, change.error.code);
        } else {
          this.emitTerminalFinished(out, change.outcome);
        }
        break;
      }
    }

    return out.map((event) => stripToSpec(event, this.stripOptions));
  }

  /** Closes the run with `RUN_FINISHED` (if not already terminated). */
  finish(outcome: RunFinishedOutcome = { type: "success" }): Event[] {
    return this.push({ kind: "terminal", outcome });
  }

  /** Closes the run with `RUN_FINISHED` carrying an interrupt outcome. */
  interrupt(interrupts: Interrupt[]): Event[] {
    return this.push({ kind: "terminal", outcome: { type: "interrupt", interrupts } });
  }

  /** Closes the run with `RUN_ERROR` (if not already terminated). */
  fail(message: string, code?: string): Event[] {
    return this.push({ kind: "terminal", error: { message, ...(code !== undefined ? { code } : {}) } });
  }
}

/**
 * Functional async-generator wrapper around `PiDurableAguiProjector`:
 * projects an `AsyncIterable<PiDurableChange>` into spec-compliant AG-UI `Event`s and
 * guarantees a single terminal event on completion.
 */
export async function* projectPiDurable(
  source: AsyncIterable<PiDurableChange>,
  options: ProjectorOptions,
): AsyncIterable<Event> {
  const projector = new PiDurableAguiProjector(options);
  try {
    for await (const change of source) {
      for (const event of projector.push(change)) {
        yield event;
      }
      if (projector.isTerminated) {
        return;
      }
    }
    if (!projector.isTerminated) {
      for (const event of projector.finish({ type: "success" })) {
        yield event;
      }
    }
  } catch (error) {
    if (!projector.isTerminated) {
      const message = error instanceof Error ? error.message : String(error);
      for (const event of projector.fail(message, "projection_error")) {
        yield event;
      }
    }
  }
}
