import {
  EventType,
  type ActivityDeltaEvent,
  type ActivitySnapshotEvent,
  type CustomEvent,
  type Event,
  type JsonPatchOperation,
} from "@ag-ui/core";
import type {
  CompactionFailure,
  CompactionStatus,
  ConversationView,
  InboxItem,
  InboxState,
  LiveState,
  NestedToolSlot,
  TaskGraph,
  TaskGraphNode,
  ToolSlot,
  UsageState,
} from "@earendil-works/pi-durable";

import { usageStateToAguiTokenUsage } from "./snapshot.js";

export const PI_ACTIVITY_TYPES = {
  TOOL_PROGRESS: "pi.tool_progress",
  NESTED_TOOL: "pi.nested_tool",
  COMPACTION: "pi.compaction",
  TASK_GRAPH: "pi.task_graph",
} as const;

export const PI_CUSTOM_EVENT_NAMES = {
  GENERATION_RETRY: "pi.generation.retry",
  GENERATION_DEFERRED: "pi.generation.deferred",
  COMPACTION_FAILED: "pi.compaction.failed",
  INBOX_UPDATED: "pi.inbox.updated",
  USAGE_UPDATED: "pi.usage.updated",
  TASK_SLEEPING: "pi.task.sleeping",
  BACKGROUND_STATUS: "pi.background.status",
} as const;

export function liveStateOf(view: ConversationView): LiveState {
  return (view.docs["pi.live"] as unknown as LiveState | undefined) ?? {};
}

export function inboxStateOf(view: ConversationView): InboxState | undefined {
  return view.docs["pi.inbox"] as unknown as InboxState | undefined;
}

export function usageStateOf(view: ConversationView): UsageState | undefined {
  return view.docs["pi.usage"] as unknown as UsageState | undefined;
}

function escapeJsonPointer(segment: string): string {
  return segment.replace(/~/g, "~0").replace(/\//g, "~1");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stableJson(value: unknown): string {
  return JSON.stringify(value);
}

/**
 * Generates minimal RFC 6902 JSON Patch operations between two flat-or-nested JSON objects.
 * Never reuses Chord ops directly, because Chord's delta format is not RFC 6902.
 */
export function diffJsonObjectToRfc6902(
  prev: Record<string, unknown>,
  next: Record<string, unknown>,
  prefix = "",
): JsonPatchOperation[] {
  const ops: JsonPatchOperation[] = [];
  const prevKeys = Object.keys(prev);
  const nextKeys = Object.keys(next);
  const nextKeySet = new Set(nextKeys);

  for (const key of prevKeys) {
    if (!nextKeySet.has(key)) {
      ops.push({ op: "remove", path: `${prefix}/${escapeJsonPointer(key)}` });
    }
  }

  for (const key of nextKeys) {
    const path = `${prefix}/${escapeJsonPointer(key)}`;
    const hasPrev = Object.prototype.hasOwnProperty.call(prev, key);
    const nextVal = next[key];
    if (!hasPrev) {
      ops.push({ op: "add", path, value: nextVal });
      continue;
    }
    const prevVal = prev[key];
    if (stableJson(prevVal) === stableJson(nextVal)) {
      continue;
    }
    if (isPlainRecord(prevVal) && isPlainRecord(nextVal)) {
      ops.push(...diffJsonObjectToRfc6902(prevVal, nextVal, path));
    } else {
      ops.push({ op: "replace", path, value: nextVal });
    }
  }

  return ops;
}

export type DurableEventOptions = {
  readonly toolProgress?: boolean;
  readonly nestedTools?: boolean;
  readonly inbox?: boolean;
  readonly compaction?: boolean;
  readonly retry?: boolean;
  readonly usage?: boolean;
  readonly taskGraph?: boolean;
  readonly subagentRunId?: string;
};

type ActivityRecord = {
  readonly activityType: string;
  readonly content: Record<string, unknown>;
};

function toolSlotContent(slot: ToolSlot): Record<string, unknown> {
  const content: Record<string, unknown> = {
    callId: slot.callId,
    name: slot.name,
    status: slot.status,
  };
  if (slot.taskId !== undefined) {
    content["taskId"] = slot.taskId;
  }
  if (slot.output !== undefined) {
    content["output"] = slot.output;
  }
  if (slot.droppedBytes !== undefined) {
    content["droppedBytes"] = slot.droppedBytes;
  }
  if (slot.droppedLines !== undefined) {
    content["droppedLines"] = slot.droppedLines;
  }
  if (slot.details !== undefined) {
    content["details"] = slot.details;
  }
  if (slot.diagnostics !== undefined && slot.diagnostics.length > 0) {
    content["diagnostics"] = slot.diagnostics;
  }
  if (slot.unoffered === true) {
    content["unoffered"] = true;
  }
  if (slot.entry !== undefined) {
    content["entryId"] = slot.entry;
  }
  return content;
}

function nestedToolSlotContent(slot: NestedToolSlot): Record<string, unknown> {
  const content: Record<string, unknown> = {
    callId: slot.callId,
    parentCallId: slot.parentCallId,
    parentTaskId: slot.parentTaskId,
    taskId: slot.taskId,
    name: slot.name,
    status: slot.status,
    arguments: slot.arguments,
  };
  if (slot.output !== undefined) {
    content["output"] = slot.output;
  }
  if (slot.details !== undefined) {
    content["details"] = slot.details;
  }
  if (slot.diagnostics !== undefined && slot.diagnostics.length > 0) {
    content["diagnostics"] = slot.diagnostics;
  }
  if (slot.summary !== undefined) {
    content["summary"] = slot.summary;
  }
  return content;
}

function compactionContent(status: CompactionStatus): Record<string, unknown> {
  const content: Record<string, unknown> = {
    taskId: status.taskId,
    trigger: status.trigger,
    blocking: status.blocking,
    attempt: status.attempt,
  };
  if (status.retry !== undefined) {
    content["retry"] = status.retry;
  }
  return content;
}

function summarizeInboxItem(item: InboxItem): Record<string, unknown> {
  if (item.mode === "write") {
    return { id: item.id, mode: item.mode };
  }
  const preview =
    typeof item.content === "string"
      ? item.content
      : item.content
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join("\n");
  return {
    id: item.id,
    mode: item.mode,
    content: preview,
    ...(item.onAbort !== undefined ? { onAbort: item.onAbort } : {}),
  };
}

function summarizeTaskNode(node: TaskGraphNode): Record<string, unknown> {
  const summary: Record<string, unknown> = {
    id: node.id,
    kind: node.kind,
    conversationId: node.conversationId,
    background: node.background,
    abortRequested: node.abortRequested,
    status: node.state.status,
  };
  if (node.owner !== undefined) {
    summary["owner"] = node.owner;
  }
  if ("phase" in node.state) {
    summary["phase"] = node.state.phase;
  }
  if (node.state.status === "waiting") {
    summary["waitingOn"] = [...node.state.on];
    summary["policy"] = node.state.policy;
  } else if (node.state.status === "sleeping") {
    if (node.state.until !== undefined) {
      summary["until"] = node.state.until;
    }
    if (node.state.signals !== undefined) {
      summary["signals"] = node.state.signals.map((sig) => ({
        signal: sig.signal,
        key: sig.key,
      }));
    }
  } else if (node.state.status === "completing") {
    summary["outcome"] = node.state.outcome;
  }
  if (node.blocked !== undefined) {
    summary["blocked"] = node.blocked;
  }
  if (node.conversations.length > 0) {
    summary["conversations"] = [...node.conversations];
  }
  return summary;
}

/**
 * Stateful projector for Pi Durable-specific operational state (`pi.live`, `pi.inbox`,
 * `pi.usage`, and `TaskGraph`) into standard AG-UI `ACTIVITY_*` and namespaced `CUSTOM` events.
 */
export class DurableEventsProjector {
  private readonly options: Required<Omit<DurableEventOptions, "subagentRunId">> & {
    readonly subagentRunId?: string;
  };
  private readonly activities = new Map<string, ActivityRecord>();
  private lastRetryKey: string | undefined;
  private lastDeferredKey: string | undefined;
  private lastCompactionFailureKey: string | undefined;
  private lastInboxKey: string | undefined;
  private lastUsageKey: string | undefined;
  private lastBackgroundKey: string | undefined;
  private readonly announcedSleepTasks = new Set<string>();

  constructor(options: DurableEventOptions = {}) {
    this.options = {
      toolProgress: options.toolProgress ?? true,
      nestedTools: options.nestedTools ?? true,
      inbox: options.inbox ?? true,
      compaction: options.compaction ?? true,
      retry: options.retry ?? true,
      usage: options.usage ?? true,
      taskGraph: options.taskGraph ?? true,
      ...(options.subagentRunId !== undefined ? { subagentRunId: options.subagentRunId } : {}),
    };
  }

  private emitActivity(
    out: Event[],
    messageId: string,
    activityType: string,
    content: Record<string, unknown>,
  ): void {
    const existing = this.activities.get(messageId);
    if (existing === undefined || existing.activityType !== activityType) {
      this.activities.set(messageId, { activityType, content });
      const snapshot: ActivitySnapshotEvent = {
        type: EventType.ACTIVITY_SNAPSHOT,
        messageId,
        activityType,
        content,
        replace: true,
      };
      if (this.options.subagentRunId !== undefined) {
        snapshot.subagentRunId = this.options.subagentRunId;
      }
      out.push(snapshot);
      return;
    }

    const patch = diffJsonObjectToRfc6902(existing.content, content);
    if (patch.length === 0) {
      return;
    }
    this.activities.set(messageId, { activityType, content });
    const delta: ActivityDeltaEvent = {
      type: EventType.ACTIVITY_DELTA,
      messageId,
      activityType,
      patch,
    };
    if (this.options.subagentRunId !== undefined) {
      delta.subagentRunId = this.options.subagentRunId;
    }
    out.push(delta);
  }

  private emitCustom(out: Event[], name: string, value: Record<string, unknown>): void {
    const event: CustomEvent = {
      type: EventType.CUSTOM,
      name,
      value,
    };
    if (this.options.subagentRunId !== undefined) {
      event.subagentRunId = this.options.subagentRunId;
    }
    out.push(event);
  }

  projectView(view: ConversationView): Event[] {
    const out: Event[] = [];
    const convId = view.conversation.id;
    const live = liveStateOf(view);

    if (this.options.toolProgress && live.tools !== undefined) {
      for (const slot of live.tools) {
        this.emitActivity(
          out,
          `activity-c${convId}-tool-${slot.callId}`,
          PI_ACTIVITY_TYPES.TOOL_PROGRESS,
          toolSlotContent(slot),
        );
      }
    }

    if (this.options.nestedTools && live.nestedTools !== undefined) {
      for (const slot of live.nestedTools) {
        this.emitActivity(
          out,
          `activity-c${convId}-nested-${slot.callId}`,
          PI_ACTIVITY_TYPES.NESTED_TOOL,
          nestedToolSlotContent(slot),
        );
      }
    }

    if (this.options.retry) {
      const retry = live.generation?.retry;
      if (retry !== undefined) {
        const key = `${live.generation?.attempt ?? 0}:${retry.at}:${retry.error}`;
        if (key !== this.lastRetryKey) {
          this.lastRetryKey = key;
          this.emitCustom(out, PI_CUSTOM_EVENT_NAMES.GENERATION_RETRY, {
            conversationId: convId,
            attempt: live.generation?.attempt ?? 1,
            retryAt: retry.at,
            error: retry.error,
          });
        }
      } else {
        this.lastRetryKey = undefined;
      }

      const deferred = live.generation?.deferred;
      if (deferred !== undefined) {
        const key = `${live.generation?.attempt ?? 0}:${deferred.pollAt}`;
        if (key !== this.lastDeferredKey) {
          this.lastDeferredKey = key;
          this.emitCustom(out, PI_CUSTOM_EVENT_NAMES.GENERATION_DEFERRED, {
            conversationId: convId,
            attempt: live.generation?.attempt ?? 1,
            pollAt: deferred.pollAt,
          });
        }
      } else {
        this.lastDeferredKey = undefined;
      }
    }

    if (this.options.compaction) {
      if (live.compactions !== undefined) {
        for (const status of live.compactions) {
          this.emitActivity(
            out,
            `activity-c${convId}-compaction-${status.taskId}`,
            PI_ACTIVITY_TYPES.COMPACTION,
            compactionContent(status),
          );
        }
      }

      const failure: CompactionFailure | undefined = live.compactionFailure;
      if (failure !== undefined) {
        const key = `${failure.taskId}:${failure.error}`;
        if (key !== this.lastCompactionFailureKey) {
          this.lastCompactionFailureKey = key;
          this.emitCustom(out, PI_CUSTOM_EVENT_NAMES.COMPACTION_FAILED, {
            conversationId: convId,
            taskId: failure.taskId,
            trigger: failure.trigger,
            error: failure.error,
          });
        }
      }
    }

    if (this.options.inbox) {
      const inbox = inboxStateOf(view);
      const items = inbox?.items ?? [];
      const key = stableJson(items);
      if (this.lastInboxKey === undefined) {
        if (items.length > 0) {
          this.lastInboxKey = key;
          this.emitCustom(out, PI_CUSTOM_EVENT_NAMES.INBOX_UPDATED, {
            conversationId: convId,
            count: items.length,
            items: items.map(summarizeInboxItem),
          });
        } else {
          this.lastInboxKey = key;
        }
      } else if (key !== this.lastInboxKey) {
        this.lastInboxKey = key;
        this.emitCustom(out, PI_CUSTOM_EVENT_NAMES.INBOX_UPDATED, {
          conversationId: convId,
          count: items.length,
          items: items.map(summarizeInboxItem),
        });
      }
    }

    if (this.options.usage) {
      const usage = usageStateOf(view);
      if (usage !== undefined) {
        const key = stableJson(usage);
        if (key !== this.lastUsageKey) {
          this.lastUsageKey = key;
          const tokenUsage = usageStateToAguiTokenUsage(usage);
          if (tokenUsage.length > 0 || Object.keys(usage.tools).length > 0) {
            this.emitCustom(out, PI_CUSTOM_EVENT_NAMES.USAGE_UPDATED, {
              conversationId: convId,
              usage: tokenUsage,
              tools: usage.tools,
            });
          }
        }
      }
    }

    return out;
  }

  projectTaskGraph(conversationId: number, graph: TaskGraph): Event[] {
    if (!this.options.taskGraph) {
      return [];
    }
    const out: Event[] = [];
    const relevant = Object.values(graph.tasks)
      .filter((node) => node.conversationId === conversationId)
      .sort((a, b) => a.id - b.id);

    const content: Record<string, unknown> = {
      conversationId,
      tasks: relevant.map(summarizeTaskNode),
    };
    this.emitActivity(
      out,
      `activity-c${conversationId}-tasks`,
      PI_ACTIVITY_TYPES.TASK_GRAPH,
      content,
    );

    const activeSleepKeys = new Set<string>();
    for (const node of relevant) {
      if (node.state.status === "sleeping") {
        const key = `${node.id}:${node.state.phase}:${node.state.until ?? ""}:${stableJson(node.state.signals ?? [])}`;
        activeSleepKeys.add(key);
        if (!this.announcedSleepTasks.has(key)) {
          this.announcedSleepTasks.add(key);
          this.emitCustom(out, PI_CUSTOM_EVENT_NAMES.TASK_SLEEPING, {
            conversationId,
            taskId: node.id,
            kind: node.kind,
            phase: node.state.phase,
            ...(node.state.until !== undefined ? { until: node.state.until } : {}),
            ...(node.state.signals !== undefined
              ? {
                  signals: node.state.signals.map((s) => ({
                    signal: s.signal,
                    key: s.key,
                  })),
                }
              : {}),
          });
        }
      }
    }
    for (const key of this.announcedSleepTasks) {
      if (!activeSleepKeys.has(key)) {
        this.announcedSleepTasks.delete(key);
      }
    }

    const backgroundTasks = relevant.filter((node) => node.background);
    const bgKey = stableJson(backgroundTasks.map((n) => ({ id: n.id, status: n.state.status })));
    if (this.lastBackgroundKey !== bgKey && (backgroundTasks.length > 0 || this.lastBackgroundKey !== undefined)) {
      this.lastBackgroundKey = bgKey;
      this.emitCustom(out, PI_CUSTOM_EVENT_NAMES.BACKGROUND_STATUS, {
        conversationId,
        activeCount: backgroundTasks.length,
        tasks: backgroundTasks.map(summarizeTaskNode),
      });
    }

    return out;
  }

  reset(): void {
    this.activities.clear();
    this.lastRetryKey = undefined;
    this.lastDeferredKey = undefined;
    this.lastCompactionFailureKey = undefined;
    this.lastInboxKey = undefined;
    this.lastUsageKey = undefined;
    this.lastBackgroundKey = undefined;
    this.announcedSleepTasks.clear();
  }
}
