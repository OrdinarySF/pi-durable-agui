import {
  EventType,
  type AgentCapabilities,
  type ContentPart,
  type Event,
  type Interrupt,
  type Message as AguiMessage,
  type ResumeEntry,
  type RunAgentInput,
} from "@ag-ui/core";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import {
  defineDoc,
  type Conversation,
  type ConversationView,
  type EntryRecord,
  type InboxState,
  type LiveState,
  type SignalToken,
  type TaskId,
  type UsageState,
  type UserInput,
} from "@earendil-works/pi-durable";
import { z } from "zod";

import {
  ApprovalsDoc,
  checkApprovalRequest,
  commitApprovalDecisions,
  pendingApprovalInterrupts,
  readHeldApprovals,
  type HeldApprovalCalls,
} from "./approvals.js";
import {
  inboxStateOf,
  liveStateOf,
  usageStateOf,
  type DurableEventOptions,
} from "./durableEvents.js";
import {
  DurableDocEventLog,
  followEventLog,
  type AguiEventLog,
  type DurableConversationHandle,
  type StoredAguiEvent,
} from "./eventLog.js";
import { PiDurableAguiProjector, type ProjectorOptions } from "./projector.js";
import { projectEntriesToAguiMessages } from "./snapshot.js";
import type { StripToSpecOptions } from "./spec.js";

type ActiveRunRecord = {
  runId: string | null;
  requestId: string | null;
  afterEntryId: number;
  requests: Record<string, { runId: string; afterEntryId: number }>;
};

export const RunMetaDoc = defineDoc<ActiveRunRecord>({
  kind: "pi-durable-agui.runMeta",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({
    runId: null,
    requestId: null,
    afterEntryId: 0,
    requests: {},
  }),
  checkpointWhen: () => false,
});

const resumeEntrySchema = z.object({
  interruptId: z.string().min(1),
  status: z.enum(["resolved", "cancelled"]),
  payload: z.unknown().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

const runAgentInputSchema = z.object({
  threadId: z.string().min(1),
  runId: z.string().min(1),
  protocolVersion: z.string().optional(),
  parentRunId: z.string().optional(),
  state: z.unknown().optional(),
  messages: z.array(z.looseObject({ id: z.string(), role: z.string() })).default([]),
  tools: z.array(z.looseObject({ name: z.string(), description: z.string() })).default([]),
  context: z
    .array(z.object({ description: z.string(), value: z.string() }))
    .default([]),
  forwardedProps: z.unknown().optional(),
  resume: z.array(resumeEntrySchema).optional(),
});

const controlActionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("prompt"),
    threadId: z.string().min(1),
    runId: z.string().min(1).optional(),
    requestId: z.string().min(1).optional(),
    content: z.union([z.string(), z.array(z.looseObject({ type: z.string() }))]),
    whenBusy: z.enum(["steer", "followUp", "reject"]).optional(),
  }),
  z.object({
    action: z.literal("steer"),
    threadId: z.string().min(1),
    requestId: z.string().min(1).optional(),
    content: z.union([z.string(), z.array(z.looseObject({ type: z.string() }))]),
    whenIdle: z.literal("reject").optional(),
  }),
  z.object({
    action: z.literal("followUp"),
    threadId: z.string().min(1),
    requestId: z.string().min(1).optional(),
    content: z.union([z.string(), z.array(z.looseObject({ type: z.string() }))]),
  }),
  z.object({
    action: z.literal("abort"),
    threadId: z.string().min(1),
    background: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("answer"),
    threadId: z.string().min(1),
    runId: z.string().min(1).optional(),
    resume: z.array(resumeEntrySchema).optional(),
    signal: z
      .object({
        name: z.string().min(1),
        taskId: z.number().int().positive(),
        key: z.string().min(1),
        value: z.unknown(),
      })
      .optional(),
  }),
]);

export type ControlRequest = z.infer<typeof controlActionSchema>;

export type ParsedRunInput = {
  readonly input: RunAgentInput;
  readonly requestId: string;
  readonly lastUserInput: UserInput | undefined;
  readonly resume: ResumeEntry[];
};

export function aguiContentToPiUserInput(
  content: string | readonly ContentPart[],
): UserInput {
  if (typeof content === "string") {
    return content;
  }
  const hasMedia = content.some((part) => part.type !== "text");
  if (!hasMedia) {
    return content
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("\n");
  }
  const blocks: Array<TextContent | ImageContent> = [];
  for (const part of content) {
    if (part.type === "text") {
      blocks.push({ type: "text", text: part.text });
    } else if (part.type === "image" && part.source.type === "data") {
      blocks.push({
        type: "image",
        data: part.source.value,
        mimeType: part.source.mimeType,
      });
    }
  }
  return blocks;
}

export function extractLastUserInput(messages: readonly AguiMessage[]): UserInput | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role !== "user") {
      continue;
    }
    return aguiContentToPiUserInput(message.content);
  }
  return undefined;
}

/**
 * Validates an incoming AG-UI `RunAgentInput` body and extracts the durable request ID
 * (`forwardedProps.requestId` or `explicitRequestId` or `runId`) and the latest user message.
 * Historical messages sent by the client are never treated as the source of truth.
 */
export function parseRunAgentInput(
  body: unknown,
  options: { readonly requestId?: string } = {},
): ParsedRunInput {
  const parsed = runAgentInputSchema.safeParse(body);
  if (!parsed.success) {
    throw new HttpStatusError(400, `Invalid RunAgentInput: ${parsed.error.message}`);
  }
  const data = parsed.data;
  const forwarded =
    typeof data.forwardedProps === "object" &&
    data.forwardedProps !== null &&
    !Array.isArray(data.forwardedProps)
      ? (data.forwardedProps as Record<string, unknown>)
      : undefined;
  const forwardedRequestId =
    typeof forwarded?.["requestId"] === "string" && forwarded["requestId"].length > 0
      ? forwarded["requestId"]
      : undefined;
  const requestId = options.requestId ?? forwardedRequestId ?? data.runId;
  const input = data as unknown as RunAgentInput;

  return {
    input,
    requestId,
    lastUserInput: extractLastUserInput(input.messages),
    resume: (data.resume ?? []) as ResumeEntry[],
  };
}

export function parseControlRequest(body: unknown): ControlRequest {
  const parsed = controlActionSchema.safeParse(body);
  if (!parsed.success) {
    throw new HttpStatusError(400, `Invalid control request: ${parsed.error.message}`);
  }
  return parsed.data;
}

export class HttpStatusError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpStatusError";
    this.status = status;
  }
}

export type ThreadSnapshot = {
  readonly threadId: string;
  readonly cursor: string | undefined;
  readonly messages: AguiMessage[];
  readonly activeRun: {
    readonly runId: string;
    readonly requestId: string | null;
    readonly running: boolean;
  } | null;
  readonly pendingInterrupts: Interrupt[];
  readonly live: LiveState;
  readonly inbox: InboxState | undefined;
  readonly usage: UsageState | undefined;
};

export type ControlResult = {
  readonly ok: true;
  readonly action: ControlRequest["action"];
  readonly threadId: string;
  readonly runId?: string;
  readonly requestId?: string;
  readonly submissionId?: number;
  readonly status?: string;
  readonly cursor?: string;
};

export type BeforeSubmitContext = {
  readonly threadId: string;
  readonly runId: string;
  readonly requestId: string;
  readonly input: RunAgentInput;
  readonly handle: DurableConversationHandle;
};

export type PiDurableAguiControllerOptions = {
  /** Resolves the Pi Durable `Harness` and `Conversation` for an AG-UI `threadId`. */
  readonly resolveThread: (threadId: string) => Promise<DurableConversationHandle>;
  /**
   * Event log for persist-before-emit and cursor replay.
   * Defaults to `DurableDocEventLog` (persisted inside Pi Durable's own storage).
   */
  readonly eventLog?: AguiEventLog;
  /** Watch task graph updates and project durable task/sleep/signal states. Default: true. */
  readonly watchTaskGraph?: boolean;
  /** Watch `ApprovalsDoc` for AG-UI interrupt/resume approval support. Default: true. */
  readonly enableApprovals?: boolean;
  /** Optional named signal registry for `POST /control` `{ action: "answer", signal: ... }`. */
  readonly signals?: Readonly<Record<string, SignalToken<unknown>>>;
  /**
   * Optional host gate for `RunAgentInput.tools`, `context`, or `forwardedProps`.
   * Only invoked when explicitly supplied; by default client tools/context/forwardedProps are ignored.
   */
  readonly onBeforeSubmit?: (ctx: BeforeSubmitContext) => Promise<void> | void;
  /** Optional capabilities overrides merged into `getCapabilities()`. */
  readonly capabilities?: Partial<AgentCapabilities>;
  /** Projector configuration shared across runs. */
  readonly projectorOptions?: Omit<
    ProjectorOptions,
    "threadId" | "runId" | "parentRunId" | "autoFinishOnIdle"
  >;
  readonly durableEvents?: boolean | DurableEventOptions;
  readonly stripOptions?: StripToSpecOptions;
  readonly context?: Context;
};

const PAGE_SIZE = 500;

async function entriesAfter(
  conversation: Conversation,
  afterEntryId: number,
  context: Context,
): Promise<EntryRecord[]> {
  const entries: EntryRecord[] = [];
  let cursor: Parameters<Conversation["entries"]>[2];
  do {
    const page = await conversation.entries({}, PAGE_SIZE, cursor, context);
    for (const entry of page.items) {
      if (entry.id <= afterEntryId) {
        return entries.reverse();
      }
      entries.push(entry);
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return entries.reverse();
}

async function allEntries(
  conversation: Conversation,
  context: Context,
): Promise<EntryRecord[]> {
  return entriesAfter(conversation, 0, context);
}

async function newestEntryId(
  conversation: Conversation,
  context: Context,
): Promise<number> {
  const page = await conversation.entries({}, 1, undefined, context);
  return page.items[0]?.id ?? 0;
}

async function snapshotViewOf(
  conversation: Conversation,
  context: Context,
): Promise<ConversationView> {
  const watch = await conversation.watch(context, { min: 1, max: 1 });
  const view = watch.value;
  await watch.stop();
  return view;
}

function viewWithEntries(view: ConversationView, entries: readonly EntryRecord[]): ConversationView {
  return {
    conversation: view.conversation,
    entries,
    before: view.before,
    docs: view.docs,
  };
}

function isTerminalEvent(event: Event): boolean {
  return event.type === EventType.RUN_FINISHED || event.type === EventType.RUN_ERROR;
}

type ActiveWatcher = {
  readonly runId: string;
  readonly done: Promise<void>;
  stop: () => Promise<void>;
};

/**
 * Coordinates Pi Durable conversations, durable projection, persist-before-emit event logging,
 * cursor replay, detached background runs, and AG-UI control/interrupt operations.
 */
export class PiDurableAguiController {
  private readonly resolveThread: (threadId: string) => Promise<DurableConversationHandle>;
  private readonly log: AguiEventLog;
  private readonly watchTaskGraph: boolean;
  private readonly enableApprovals: boolean;
  private readonly signals: Readonly<Record<string, SignalToken<unknown>>>;
  private readonly onBeforeSubmit: ((ctx: BeforeSubmitContext) => Promise<void> | void) | undefined;
  private readonly capabilitiesOverride: Partial<AgentCapabilities> | undefined;
  private readonly projectorDefaults: Omit<
    ProjectorOptions,
    "threadId" | "runId" | "parentRunId" | "autoFinishOnIdle"
  >;
  private readonly context: Context;
  private readonly watchers = new Map<string, ActiveWatcher>();

  constructor(options: PiDurableAguiControllerOptions) {
    this.resolveThread = options.resolveThread;
    this.context = options.context ?? BACKGROUND_CONTEXT;
    this.log =
      options.eventLog ??
      new DurableDocEventLog({
        resolveConversation: options.resolveThread,
        ...(options.stripOptions !== undefined ? { stripOptions: options.stripOptions } : {}),
        context: this.context,
      });
    this.watchTaskGraph = options.watchTaskGraph ?? true;
    this.enableApprovals = options.enableApprovals ?? true;
    this.signals = options.signals ?? {};
    this.onBeforeSubmit = options.onBeforeSubmit;
    this.capabilitiesOverride = options.capabilities;
    this.projectorDefaults = {
      ...(options.projectorOptions ?? {}),
      ...(options.durableEvents !== undefined ? { durableEvents: options.durableEvents } : {}),
      ...(options.stripOptions !== undefined ? { stripOptions: options.stripOptions } : {}),
    };
  }

  get eventLog(): AguiEventLog {
    return this.log;
  }

  private async readRunMeta(handle: DurableConversationHandle): Promise<ActiveRunRecord> {
    const snapshot = await handle.harness.snapshot(
      RunMetaDoc,
      handle.conversation.id,
      this.context,
    );
    return (
      snapshot ?? {
        runId: null,
        requestId: null,
        afterEntryId: 0,
        requests: {},
      }
    );
  }

  private async saveRunMeta(
    handle: DurableConversationHandle,
    update: { readonly runId: string; readonly requestId: string; readonly afterEntryId: number },
  ): Promise<void> {
    await handle.conversation.commit(async (tx) => {
      const doc = await tx.doc(RunMetaDoc, handle.conversation.id);
      doc.runId = update.runId;
      doc.requestId = update.requestId;
      doc.afterEntryId = update.afterEntryId;
      doc.requests[update.requestId] = {
        runId: update.runId,
        afterEntryId: update.afterEntryId,
      };
    }, this.context);
  }

  /**
   * Starts a detached background watcher for one AG-UI run over a Pi Durable conversation.
   * Every projected event is persisted to `this.eventLog` before any subscriber sees it.
   * Client HTTP/SSE disconnects do NOT stop this watcher or abort the durable run.
   */
  private async startDetachedWatcher(params: {
    readonly threadId: string;
    readonly runId: string;
    readonly parentRunId?: string;
    readonly handle: DurableConversationHandle;
    readonly afterEntryId: number;
    readonly emitRunStarted: boolean;
    readonly emitInitialSnapshot: boolean;
    readonly replayUnseenAfterEntryId: boolean;
  }): Promise<ActiveWatcher> {
    const { threadId, runId, handle } = params;

    const existing = this.watchers.get(threadId);
    if (existing !== undefined && existing.runId === runId) {
      return existing;
    }
    if (existing !== undefined) {
      await existing.stop();
    }

    const projector = new PiDurableAguiProjector({
      ...this.projectorDefaults,
      threadId,
      runId,
      ...(params.parentRunId !== undefined ? { parentRunId: params.parentRunId } : {}),
      emitRunStarted: params.emitRunStarted,
      autoFinishOnIdle: false,
    });

    if (this.enableApprovals) {
      await handle.conversation.commit(async (tx) => {
        await tx.doc(ApprovalsDoc, handle.conversation.id);
      }, this.context);
    }

    const knownApprovalIds = new Set(
      Object.keys(
        this.enableApprovals
          ? await readHeldApprovals(handle.harness, handle.conversation, this.context)
          : {},
      ),
    );
    const startedToolCallIds = new Set<string>();
    let currentApprovals: HeldApprovalCalls = {};

    const watch = await handle.conversation.watch(this.context, { min: 100, max: 200 });
    let observedRun = liveStateOf(watch.value).run !== undefined;
    let lastSeenEntryId = params.afterEntryId;

    const initialEntries = await allEntries(handle.conversation, this.context);
    const initialEvents = projector.prime(watch.value, {
      upToEntryId: params.afterEntryId,
      fullEntries: initialEntries,
      emitMessagesSnapshot: params.emitInitialSnapshot,
    });
    if (initialEvents.length > 0) {
      await this.log.append(threadId, runId, initialEvents);
    }

    let stopped = false;
    let resolveDone: (() => void) | undefined;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    let chain: Promise<void> = Promise.resolve();
    const enqueue = (task: () => Promise<void>): void => {
      chain = chain.then(task).catch(async (error) => {
        if (!projector.isTerminated) {
          const message = error instanceof Error ? error.message : String(error);
          const errEvents = projector.fail(message, "watch_error");
          if (errEvents.length > 0) {
            await this.log.append(threadId, runId, errEvents);
          }
        }
        await cleanup();
      });
    };

    const recordTools = (events: readonly Event[]): void => {
      for (const event of events) {
        if (event.type === EventType.TOOL_CALL_START) {
          startedToolCallIds.add(event.toolCallId);
        }
      }
    };

    const maybeInterrupt = async (): Promise<boolean> => {
      if (!this.enableApprovals || projector.isTerminated) {
        return false;
      }
      const waiting = Object.entries(currentApprovals).some(
        ([callId, call]) =>
          call.decision === null &&
          !knownApprovalIds.has(callId) &&
          startedToolCallIds.has(callId),
      );
      if (!waiting) {
        return false;
      }
      const interrupts = pendingApprovalInterrupts(currentApprovals);
      const events = projector.interrupt(interrupts);
      if (events.length > 0) {
        await this.log.append(threadId, runId, events);
      }
      await cleanup();
      return true;
    };

    const processView = async (view: ConversationView): Promise<void> => {
      if (stopped || projector.isTerminated) {
        return;
      }
      let effectiveView = view;
      const firstInWindow = view.entries[0]?.id;
      if (firstInWindow !== undefined && firstInWindow > lastSeenEntryId) {
        const missed = await entriesAfter(handle.conversation, lastSeenEntryId, this.context);
        effectiveView = viewWithEntries(view, missed);
      }
      const fullEntries = effectiveView.entries.some((e) => e.head !== undefined)
        ? await allEntries(handle.conversation, this.context)
        : undefined;

      const events = projector.push({
        kind: "view",
        view: effectiveView,
        ...(fullEntries !== undefined ? { fullEntries } : {}),
      });
      if (events.length > 0) {
        recordTools(events);
        await this.log.append(threadId, runId, events);
      }

      const newest = effectiveView.entries.at(-1)?.id;
      if (newest !== undefined && newest > lastSeenEntryId) {
        lastSeenEntryId = newest;
      }

      const live = liveStateOf(effectiveView);
      if (live.run !== undefined) {
        observedRun = true;
      }

      if (projector.isTerminated) {
        await cleanup();
        return;
      }

      if (await maybeInterrupt()) {
        return;
      }

      if (observedRun && live.run === undefined && live.runFailure === undefined) {
        const finishEvents = projector.finish({ type: "success" });
        if (finishEvents.length > 0) {
          await this.log.append(threadId, runId, finishEvents);
        }
        await cleanup();
      }
    };

    const approvalsWatch = this.enableApprovals
      ? await handle.harness.watchDoc(ApprovalsDoc, handle.conversation.id, this.context)
      : undefined;
    const taskGraphWatch = this.watchTaskGraph
      ? await handle.harness.watchTaskGraph(this.context)
      : undefined;

    const cleanup = async (): Promise<void> => {
      if (stopped) {
        return;
      }
      stopped = true;
      if (this.watchers.get(threadId)?.runId === runId) {
        this.watchers.delete(threadId);
      }
      await Promise.allSettled([
        watch.stop(),
        approvalsWatch?.stop(),
        taskGraphWatch?.stop(),
      ]);
      resolveDone?.();
    };

    if (params.replayUnseenAfterEntryId) {
      enqueue(async () => {
        const unseen = await entriesAfter(handle.conversation, params.afterEntryId, this.context);
        await processView(viewWithEntries(watch.value, unseen));
      });
    }

    watch.start(async (call) => {
      enqueue(async () => {
        if (stopped || projector.isTerminated) {
          return;
        }
        if (call.kind !== "value") {
          const events = projector.fail(String(call.error), "watch_failed");
          if (events.length > 0) {
            await this.log.append(threadId, runId, events);
          }
          await cleanup();
          return;
        }
        await processView(call.value);
      });
    });

    approvalsWatch?.start(async (call) => {
      enqueue(async () => {
        if (stopped || projector.isTerminated || call.kind !== "value") {
          return;
        }
        currentApprovals = call.value.calls;
        await maybeInterrupt();
      });
    });

    taskGraphWatch?.start(async (call) => {
      enqueue(async () => {
        if (stopped || projector.isTerminated || call.kind !== "value") {
          return;
        }
        const events = projector.push({
          kind: "task_graph",
          conversationId: handle.conversation.id,
          graph: call.value,
        });
        if (events.length > 0) {
          await this.log.append(threadId, runId, events);
        }
      });
    });

    const watcher: ActiveWatcher = {
      runId,
      done,
      stop: cleanup,
    };
    this.watchers.set(threadId, watcher);
    return watcher;
  }

  /**
   * Ensures any active durable run on `threadId` (including one resumed after a process restart)
   * has a live detached watcher projecting into `eventLog`.
   */
  async ensureAttached(threadId: string): Promise<void> {
    if (this.watchers.has(threadId)) {
      return;
    }
    const handle = await this.resolveThread(threadId);
    const meta = await this.readRunMeta(handle);
    if (meta.runId === null) {
      return;
    }
    const snapshot = await snapshotViewOf(handle.conversation, this.context);
    const live = liveStateOf(snapshot);
    const existingEvents = await this.log.readAfter(threadId);
    const runEvents = existingEvents.filter((record) => record.runId === meta.runId);
    const alreadyTerminated = runEvents.some((record) => isTerminalEvent(record.event));
    if (alreadyTerminated) {
      return;
    }

    const alreadyStarted = runEvents.some((record) => record.event.type === EventType.RUN_STARTED);
    if (live.run !== undefined || live.runFailure !== undefined || !alreadyTerminated) {
      // Find the newest entry already emitted in the event log so we don't replay duplicates
      // after a process restart; re-attach from the live boundary.
      const lastEmittedEntryId = this.findLastEmittedEntryId(runEvents, meta.afterEntryId);
      const watcher = await this.startDetachedWatcher({
        threadId,
        runId: meta.runId,
        handle,
        afterEntryId: lastEmittedEntryId,
        emitRunStarted: !alreadyStarted,
        emitInitialSnapshot: false,
        replayUnseenAfterEntryId: true,
      });

      // If the durable run already finished while this process was down, synthesize finalization.
      if (live.run === undefined && live.runFailure === undefined) {
        const afterReplay = await this.log.readAfter(threadId);
        const stillOpen = !afterReplay.some(
          (record) => record.runId === meta.runId && isTerminalEvent(record.event),
        );
        if (stillOpen) {
          await watcher.stop();
          await this.log.append(threadId, meta.runId, [
            {
              type: EventType.RUN_FINISHED,
              threadId,
              runId: meta.runId,
              outcome: { type: "success" },
              timestamp: Date.now(),
            },
          ]);
        }
      }
    }
  }

  private findLastEmittedEntryId(
    runEvents: readonly StoredAguiEvent[],
    fallbackAfterEntryId: number,
  ): number {
    let highest = fallbackAfterEntryId;
    for (const record of runEvents) {
      if (
        record.event.type === EventType.TEXT_MESSAGE_START ||
        record.event.type === EventType.TEXT_MESSAGE_END
      ) {
        const match = /^entry-(\d+)$/.exec(record.event.messageId);
        if (match !== null) {
          const parsed = Number.parseInt(match[1]!, 10);
          if (parsed > highest) {
            highest = parsed;
          }
        }
      }
    }
    return highest;
  }

  /**
   * Executes an AG-UI `POST /run` request: validates `RunAgentInput`, enforces `requestId`
   * idempotency, submits user input or approval resumes to Pi Durable, and streams the run's
   * persisted AG-UI events (stopping at that run's terminal event).
   */
  async run(
    rawInput: unknown,
    options: {
      readonly requestId?: string;
      readonly fromCursor?: string;
      readonly signal?: AbortSignal;
      readonly emitInitialSnapshot?: boolean;
    } = {},
  ): Promise<{
    readonly threadId: string;
    readonly runId: string;
    readonly requestId: string;
    readonly stream: AsyncIterable<StoredAguiEvent>;
  }> {
    const parsed = parseRunAgentInput(rawInput, {
      ...(options.requestId !== undefined ? { requestId: options.requestId } : {}),
    });
    const { input, requestId, lastUserInput, resume } = parsed;
    const { threadId } = input;
    let { runId } = input;

    const handle = await this.resolveThread(threadId);
    const meta = await this.readRunMeta(handle);

    // Idempotent retry by requestId: never duplicate submission; attach/replay existing run.
    const previousRequest = meta.requests[requestId];
    if (previousRequest !== undefined) {
      runId = previousRequest.runId;
      await this.ensureAttached(threadId);
      const stream = followEventLog(this.log, threadId, {
        ...(options.fromCursor !== undefined ? { fromCursor: options.fromCursor } : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        filter: (record) => record.runId === runId,
        stopAfter: (record) => record.runId === runId && isTerminalEvent(record.event),
      });
      return { threadId, runId, requestId, stream };
    }

    if (this.enableApprovals) {
      const check = await checkApprovalRequest(
        handle.harness,
        handle.conversation,
        resume,
        this.context,
      );
      if (!check.ok) {
        throw new HttpStatusError(409, check.error);
      }
    }

    if (this.onBeforeSubmit !== undefined) {
      await this.onBeforeSubmit({ threadId, runId, requestId, input, handle });
    }

    const startCursor = (await this.log.latestCursor(threadId)) ?? "0";
    const beforeId = await newestEntryId(handle.conversation, this.context);

    await this.saveRunMeta(handle, {
      runId,
      requestId,
      afterEntryId: beforeId,
    });

    const watcher = await this.startDetachedWatcher({
      threadId,
      runId,
      ...(input.parentRunId !== undefined ? { parentRunId: input.parentRunId } : {}),
      handle,
      afterEntryId: beforeId,
      emitRunStarted: true,
      emitInitialSnapshot: options.emitInitialSnapshot ?? false,
      replayUnseenAfterEntryId: false,
    });

    if (resume.length > 0) {
      await commitApprovalDecisions(handle.conversation, resume, this.context);
    } else {
      if (lastUserInput === undefined) {
        await watcher.stop();
        throw new HttpStatusError(
          400,
          `RunAgentInput has no user message and no resume entries. thread_id=${threadId}, run_id=${runId}`,
        );
      }
      const submission = await handle.conversation.submit(
        {
          type: "input",
          content: lastUserInput,
          requestId,
        },
        this.context,
      );
      const status = (await submission.status(this.context)).status;
      if (status === "done" || status === "unanswered") {
        await watcher.stop();
        const existingForRun = (await this.log.readAfter(threadId, startCursor)).some(
          (record) => record.runId === runId && isTerminalEvent(record.event),
        );
        if (!existingForRun) {
          await this.log.append(threadId, runId, [
            {
              type: EventType.RUN_FINISHED,
              threadId,
              runId,
              outcome: { type: "success" },
              timestamp: Date.now(),
            },
          ]);
        }
      }
    }

    const followFrom = options.fromCursor ?? startCursor;
    const stream = followEventLog(this.log, threadId, {
      fromCursor: followFrom,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      filter: (record) => record.runId === runId,
      stopAfter: (record) => record.runId === runId && isTerminalEvent(record.event),
    });

    return { threadId, runId, requestId, stream };
  }

  /**
   * Executes a `POST /control` command: `prompt`, `steer`, `followUp`, `abort`, or `answer`.
   */
  async control(rawBody: unknown): Promise<ControlResult> {
    const req = parseControlRequest(rawBody);
    const handle = await this.resolveThread(req.threadId);

    switch (req.action) {
      case "prompt": {
        const content = aguiContentToPiUserInput(req.content as string | ContentPart[]);
        const requestId =
          req.requestId ?? req.runId ?? `ctrl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        const runId = req.runId ?? requestId;
        const meta = await this.readRunMeta(handle);

        const existing = meta.requests[requestId];
        if (existing !== undefined) {
          await this.ensureAttached(req.threadId);
          return {
            ok: true,
            action: "prompt",
            threadId: req.threadId,
            runId: existing.runId,
            requestId,
            status: "deduplicated",
            cursor: await this.log.latestCursor(req.threadId),
          };
        }

        const beforeId = await newestEntryId(handle.conversation, this.context);
        if (!this.watchers.has(req.threadId)) {
          await this.saveRunMeta(handle, { runId, requestId, afterEntryId: beforeId });
          await this.startDetachedWatcher({
            threadId: req.threadId,
            runId,
            handle,
            afterEntryId: beforeId,
            emitRunStarted: true,
            emitInitialSnapshot: false,
            replayUnseenAfterEntryId: false,
          });
        }
        const submission = await handle.conversation.submit(
          {
            type: "input",
            content,
            requestId,
            ...(req.whenBusy !== undefined ? { whenBusy: req.whenBusy } : {}),
          },
          this.context,
        );
        const rec = await submission.status(this.context);
        return {
          ok: true,
          action: "prompt",
          threadId: req.threadId,
          runId,
          requestId,
          submissionId: submission.id,
          status: rec.status,
          cursor: await this.log.latestCursor(req.threadId),
        };
      }

      case "steer": {
        const content = aguiContentToPiUserInput(req.content as string | ContentPart[]);
        const requestId = req.requestId;
        const submission = await handle.conversation.submit(
          {
            type: "input",
            content,
            whenBusy: "steer",
            ...(req.whenIdle !== undefined ? { whenIdle: req.whenIdle } : {}),
            ...(requestId !== undefined ? { requestId } : {}),
          },
          this.context,
        );
        const rec = await submission.status(this.context);
        return {
          ok: true,
          action: "steer",
          threadId: req.threadId,
          ...(requestId !== undefined ? { requestId } : {}),
          submissionId: submission.id,
          status: rec.status,
          cursor: await this.log.latestCursor(req.threadId),
        };
      }

      case "followUp": {
        const content = aguiContentToPiUserInput(req.content as string | ContentPart[]);
        const requestId = req.requestId;
        const submission = await handle.conversation.submit(
          {
            type: "input",
            content,
            whenBusy: "followUp",
            ...(requestId !== undefined ? { requestId } : {}),
          },
          this.context,
        );
        const rec = await submission.status(this.context);
        return {
          ok: true,
          action: "followUp",
          threadId: req.threadId,
          ...(requestId !== undefined ? { requestId } : {}),
          submissionId: submission.id,
          status: rec.status,
          cursor: await this.log.latestCursor(req.threadId),
        };
      }

      case "abort": {
        const activeWatcher = this.watchers.get(req.threadId);
        await handle.conversation.abort(
          this.context,
          req.background !== undefined ? { background: req.background } : undefined,
        );
        if (activeWatcher !== undefined) {
          const postAbort = await snapshotViewOf(handle.conversation, this.context);
          const live = liveStateOf(postAbort);
          if (live.run === undefined && live.runFailure === undefined) {
            await activeWatcher.stop();
          } else {
            await activeWatcher.done;
          }
        }
        return {
          ok: true,
          action: "abort",
          threadId: req.threadId,
          status: "aborted",
          cursor: await this.log.latestCursor(req.threadId),
        };
      }

      case "answer": {
        if (req.resume !== undefined && req.resume.length > 0) {
          const check = await checkApprovalRequest(
            handle.harness,
            handle.conversation,
            req.resume as ResumeEntry[],
            this.context,
          );
          if (!check.ok) {
            throw new HttpStatusError(409, check.error);
          }
          const runId = req.runId ?? `resume-${Date.now().toString(36)}`;
          if (!this.watchers.has(req.threadId)) {
            const beforeId = await newestEntryId(handle.conversation, this.context);
            await this.saveRunMeta(handle, {
              runId,
              requestId: runId,
              afterEntryId: beforeId,
            });
            await this.startDetachedWatcher({
              threadId: req.threadId,
              runId,
              handle,
              afterEntryId: beforeId,
              emitRunStarted: true,
              emitInitialSnapshot: false,
              replayUnseenAfterEntryId: false,
            });
          }
          await commitApprovalDecisions(
            handle.conversation,
            req.resume as ResumeEntry[],
            this.context,
          );
        }

        if (req.signal !== undefined) {
          const token = this.signals[req.signal.name];
          if (token === undefined) {
            throw new HttpStatusError(404, `Unknown durable signal: ${req.signal.name}`);
          }
          await handle.harness.signal(
            req.signal.taskId as TaskId,
            token,
            req.signal.key,
            req.signal.value,
            this.context,
          );
        }

        return {
          ok: true,
          action: "answer",
          threadId: req.threadId,
          status: "delivered",
          cursor: await this.log.latestCursor(req.threadId),
        };
      }
    }
  }

  /**
   * Streams persisted + live events for `threadId` starting strictly after `fromCursor`.
   * Automatically re-attaches to a resumed durable run if needed. Never re-executes submissions.
   */
  async events(
    threadId: string,
    options: {
      readonly fromCursor?: string;
      readonly signal?: AbortSignal;
      readonly stopOnTerminal?: boolean;
    } = {},
  ): Promise<AsyncIterable<StoredAguiEvent>> {
    await this.ensureAttached(threadId);
    return followEventLog(this.log, threadId, {
      ...(options.fromCursor !== undefined ? { fromCursor: options.fromCursor } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.stopOnTerminal === true
        ? { stopAfter: (record) => isTerminalEvent(record.event) }
        : {}),
    });
  }

  /**
   * Returns the authoritative snapshot of `threadId` directly from Pi Durable storage.
   */
  async snapshot(threadId: string): Promise<ThreadSnapshot> {
    const handle = await this.resolveThread(threadId);
    const [entries, view, meta, cursor, calls] = await Promise.all([
      allEntries(handle.conversation, this.context),
      snapshotViewOf(handle.conversation, this.context),
      this.readRunMeta(handle),
      this.log.latestCursor(threadId),
      this.enableApprovals
        ? readHeldApprovals(handle.harness, handle.conversation, this.context)
        : Promise.resolve({}),
    ]);

    const live = liveStateOf(view);
    const pendingInterrupts = pendingApprovalInterrupts(calls);
    const running = live.run !== undefined && pendingInterrupts.length === 0;

    return {
      threadId,
      cursor,
      messages: projectEntriesToAguiMessages(entries, {
        includeReasoning: this.projectorDefaults.includeReasoningInSnapshot ?? true,
        activeOnly: true,
      }),
      activeRun:
        meta.runId !== null
          ? {
              runId: meta.runId,
              requestId: meta.requestId,
              running,
            }
          : null,
      pendingInterrupts,
      live,
      inbox: inboxStateOf(view),
      usage: usageStateOf(view),
    };
  }

  /** Returns standard AG-UI 1.0 `AgentCapabilities` advertising durable/resumable support. */
  getCapabilities(): AgentCapabilities {
    const base: AgentCapabilities = {
      identity: {
        name: "pi-durable-agui",
        type: "pi-durable",
      },
      transport: {
        streaming: true,
        resumable: true,
      },
      tools: {
        supported: true,
        parallelCalls: true,
      },
      state: {
        snapshots: true,
        persistentState: true,
      },
      reasoning: {
        supported: true,
        streaming: true,
      },
      humanInTheLoop: {
        supported: this.enableApprovals,
        approvals: this.enableApprovals,
        interventions: true,
        interrupts: this.enableApprovals,
      },
      custom: {
        "pi-durable": {
          controlActions: ["prompt", "steer", "followUp", "abort", "answer"],
          activityTypes: [
            "pi.tool_progress",
            "pi.nested_tool",
            "pi.compaction",
            "pi.task_graph",
          ],
          customEvents: [
            "pi.generation.retry",
            "pi.generation.deferred",
            "pi.compaction.failed",
            "pi.inbox.updated",
            "pi.usage.updated",
            "pi.task.sleeping",
            "pi.background.status",
          ],
          cursorReplay: true,
        },
      },
    };
    return {
      ...base,
      ...(this.capabilitiesOverride ?? {}),
    };
  }

  /** Stops all in-process background watchers without aborting durable Pi Durable runs. */
  async close(): Promise<void> {
    await Promise.allSettled([...this.watchers.values()].map((watcher) => watcher.stop()));
    this.watchers.clear();
  }
}
