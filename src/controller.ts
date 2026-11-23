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
  ConversationTranscript,
  defineDoc,
  type Conversation,
  type ConversationView,
  type ConversationWindow,
  type EntryId,
  type EntryRecord,
  type Harness,
  type InboxState,
  type LiveState,
  type SettledSubmissionRecord,
  type SignalToken,
  type SubmissionId,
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
  MemoryEventLog,
  followEventLog,
  type AguiEventLog,
  type StoredAguiEvent,
} from "./eventLog.js";
import { PiDurableAguiProjector, type ProjectorOptions } from "./projector.js";
import {
  AGUI_USER_ENTRY_KIND,
  projectContextViewToAguiMessages,
  projectMessagesSnapshot,
} from "./snapshot.js";
import type { StripToSpecOptions } from "./spec.js";

export type DurableConversationHandle = {
  readonly harness: Harness;
  readonly conversation: Conversation;
};

type StoredRequestMeta = {
  readonly runId: string;
  readonly submissionId: number | null;
  readonly afterEntryId: number;
};

type ActiveRunRecord = {
  runId: string | null;
  requestId: string | null;
  submissionId: number | null;
  afterEntryId: number;
  requests: Record<string, StoredRequestMeta>;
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
    submissionId: null,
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
  context: z.array(z.object({ description: z.string(), value: z.string() })).default([]),
  forwardedProps: z.unknown().optional(),
  resume: z.array(resumeEntrySchema).optional(),
});

const controlActionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("prompt"),
    threadId: z.string().min(1),
    runId: z.string().min(1).optional(),
    requestId: z.string().min(1).optional(),
    messageId: z.string().min(1).optional(),
    content: z.union([z.string(), z.array(z.looseObject({ type: z.string() }))]),
    whenBusy: z.enum(["steer", "followUp", "reject"]).optional(),
  }),
  z.object({
    action: z.literal("steer"),
    threadId: z.string().min(1),
    requestId: z.string().min(1).optional(),
    messageId: z.string().min(1).optional(),
    content: z.union([z.string(), z.array(z.looseObject({ type: z.string() }))]),
    whenIdle: z.literal("reject").optional(),
  }),
  z.object({
    action: z.literal("followUp"),
    threadId: z.string().min(1),
    requestId: z.string().min(1).optional(),
    messageId: z.string().min(1).optional(),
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
  readonly lastUserMessageId: string | undefined;
  readonly resume: ResumeEntry[];
};

export function aguiContentToPiUserInput(content: string | readonly ContentPart[]): UserInput {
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

export function extractLastUserMessage(
  messages: readonly AguiMessage[],
): { readonly id: string; readonly content: UserInput } | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role !== "user") {
      continue;
    }
    return {
      id: message.id,
      content: aguiContentToPiUserInput(message.content),
    };
  }
  return undefined;
}

export function extractLastUserInput(messages: readonly AguiMessage[]): UserInput | undefined {
  return extractLastUserMessage(messages)?.content;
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
  const lastUser = extractLastUserMessage(input.messages);

  return {
    input,
    requestId,
    lastUserInput: lastUser?.content,
    lastUserMessageId: lastUser?.id,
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
    readonly submissionId: number | null;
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
   * Event log for same-epoch cursor replay. Defaults to bounded `MemoryEventLog` so ephemeral
   * token streaming incurs ZERO `Storage.commit` write amplification on Pi Durable storage;
   * cross-epoch/restart reconnects reconcile cleanly via authoritative `Conversation.context()`.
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
   * By default client tools/context/forwardedProps are ignored.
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
  /** Window passed to `Harness.observeConversation()`. Defaults to `{ min: 50, max: 100 }`. */
  readonly conversationWindow?: ConversationWindow;
  /** Maximum live events buffered per slow SSE subscriber before snapshot resync. Default: 512. */
  readonly maxSubscriberBuffer?: number;
  readonly context?: Context;
};

const PAGE_SIZE = 500;

async function entriesInRange(
  conversation: Conversation,
  afterEntryId: number,
  maxEntryId: number | undefined,
  context: Context,
): Promise<EntryRecord[]> {
  const entries: EntryRecord[] = [];
  let cursor: Parameters<Conversation["entries"]>[2];
  do {
    const page = await conversation.entries(
      {
        ...(afterEntryId > 0 ? { minEntryId: (afterEntryId + 1) as EntryId } : {}),
        ...(maxEntryId !== undefined ? { maxEntryId: maxEntryId as EntryId } : {}),
        order: "ascending",
      },
      PAGE_SIZE,
      cursor,
      context,
    );
    entries.push(...page.items);
    cursor = page.next;
  } while (cursor !== undefined);
  return entries;
}

async function newestEntryId(conversation: Conversation, context: Context): Promise<number> {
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
  bindSubmission: (submissionId: SubmissionId) => void;
  stop: () => Promise<void>;
};

/**
 * Coordinates Pi Durable conversations, coalescing-safe synchronous `observeConversation`
 * projection, `ConversationTranscript` gap-filling, causal `Submission.wait()` run boundaries,
 * zero-write-amplification bounded event ring replay, and native `ToolPark` HITL approvals.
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
  private readonly conversationWindow: ConversationWindow | undefined;
  private readonly maxSubscriberBuffer: number;
  private readonly context: Context;
  private readonly watchers = new Map<string, ActiveWatcher>();

  constructor(options: PiDurableAguiControllerOptions) {
    this.resolveThread = options.resolveThread;
    this.context = options.context ?? BACKGROUND_CONTEXT;
    this.log =
      options.eventLog ??
      new MemoryEventLog({
        ...(options.stripOptions !== undefined ? { stripOptions: options.stripOptions } : {}),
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
    this.conversationWindow = options.conversationWindow;
    this.maxSubscriberBuffer = options.maxSubscriberBuffer ?? 512;
  }

  get eventLog(): AguiEventLog {
    return this.log;
  }

  activeWatcherCount(): number {
    return this.watchers.size;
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
        submissionId: null,
        afterEntryId: 0,
        requests: {},
      }
    );
  }

  private async saveRunMeta(
    handle: DurableConversationHandle,
    update: {
      readonly runId: string;
      readonly requestId: string;
      readonly submissionId: number | null;
      readonly afterEntryId: number;
    },
  ): Promise<void> {
    await handle.conversation.commit(async (tx) => {
      const doc = await tx.doc(RunMetaDoc, handle.conversation.id);
      doc.runId = update.runId;
      doc.requestId = update.requestId;
      doc.submissionId = update.submissionId;
      doc.afterEntryId = update.afterEntryId;
      doc.requests[update.requestId] = {
        runId: update.runId,
        submissionId: update.submissionId,
        afterEntryId: update.afterEntryId,
      };
    }, this.context);
  }

  /**
   * Starts a detached, coalescing-safe background observer for one AG-UI run over a Pi Durable
   * conversation:
   * - Uses `Harness.observeConversation` (Session-line synchronous revisions, no watch folding)
   * - Uses `ConversationTranscript` to detect & fill any `ConversationWindow` eviction gaps
   * - Uses `Submission.wait()` to establish the exact causal terminal boundary (`answer` EntryId)
   *   so 0ms runs never hang, `followUp` runs never bleed in, and `afterRun` hooks never stall it.
   */
  private async startDetachedWatcher(params: {
    readonly threadId: string;
    readonly runId: string;
    readonly parentRunId?: string;
    readonly handle: DurableConversationHandle;
    readonly afterEntryId: number;
    readonly submissionId?: SubmissionId;
    readonly emitRunStarted: boolean;
    readonly emitInitialSnapshot: boolean;
    readonly replayUnseenAfterEntryId: boolean;
  }): Promise<ActiveWatcher> {
    const { threadId, runId, handle } = params;

    const existing = this.watchers.get(threadId);
    if (existing !== undefined && existing.runId === runId) {
      if (params.submissionId !== undefined) {
        existing.bindSubmission(params.submissionId);
      }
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

    const knownApprovalIds = new Set(
      Object.keys(
        this.enableApprovals
          ? await readHeldApprovals(handle.harness, handle.conversation, this.context)
          : {},
      ),
    );
    const startedToolCallIds = new Set<string>();
    let currentApprovals: HeldApprovalCalls = {};
    let currentTaskGraph: Record<string, { readonly state: { readonly status: string } }> = {};

    const transcript = new ConversationTranscript((query, limit, ctx) =>
      handle.conversation.entries(query, limit, undefined, ctx),
    );

    let stopped = false;
    let resolveDone: (() => void) | undefined;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    let boundSubmissionId: SubmissionId | undefined;
    let settledCeilingEntryId: number | undefined;
    let lastSeenEntryId = params.afterEntryId;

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
      const waiting = Object.entries(currentApprovals).some(([callId, call]) => {
        if (call.decision !== null || knownApprovalIds.has(callId) || !startedToolCallIds.has(callId)) {
          return false;
        }
        // Wait until a ToolPark-backed approval has durably committed `sleeping`, so an immediate
        // process shutdown after RUN_FINISHED(interrupt) never interrupts an in-flight invocation.
        if (call.taskId !== undefined && this.watchTaskGraph) {
          return currentTaskGraph[String(call.taskId)]?.state.status === "sleeping";
        }
        return true;
      });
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

    const isForeignRunView = (live: LiveState): boolean => {
      if (boundSubmissionId === undefined || live.run === undefined) {
        return false;
      }
      if (live.run.inputs.length === 0) {
        return false;
      }
      return !live.run.inputs.includes(boundSubmissionId);
    };

    const mergeAndExtractEntries = async (
      view: ConversationView,
      ceilingEntryId: number | undefined,
    ): Promise<EntryRecord[]> => {
      let tv = transcript.merge(view);
      while (true) {
        const gap = tv.items.find((item) => item.kind === "gap");
        if (gap === undefined || gap.kind !== "gap") {
          break;
        }
        tv = await transcript.fillGap(gap, this.context);
      }
      const entries: EntryRecord[] = [];
      for (const item of tv.items) {
        if (item.kind !== "entry") {
          continue;
        }
        if (item.entry.id <= lastSeenEntryId) {
          continue;
        }
        if (ceilingEntryId !== undefined && item.entry.id > ceilingEntryId) {
          continue;
        }
        entries.push(item.entry);
      }
      return entries;
    };

    const processView = async (view: ConversationView): Promise<void> => {
      if (stopped || projector.isTerminated) {
        return;
      }

      const live = liveStateOf(view);
      const foreign = isForeignRunView(live);
      const effectiveEntries = await mergeAndExtractEntries(view, settledCeilingEntryId);

      // Mask live presentation belonging to a queued follow-up run so it never leaks into this run.
      const sanitizedView: ConversationView = foreign
        ? {
            conversation: view.conversation,
            entries: effectiveEntries,
            before: view.before,
            docs: { ...view.docs, "pi.live": {} },
          }
        : viewWithEntries(view, effectiveEntries);

      const hasRewrite = effectiveEntries.some(
        (entry) => entry.head !== undefined || (entry.edits !== undefined && entry.edits.length > 0),
      );
      const contextView = hasRewrite
        ? await handle.conversation.context(
            this.context,
            settledCeilingEntryId !== undefined
              ? { at: settledCeilingEntryId as EntryId }
              : undefined,
          )
        : undefined;

      const events = projector.push({
        kind: "view",
        view: sanitizedView,
        ...(contextView !== undefined ? { contextView } : {}),
      });
      if (events.length > 0) {
        recordTools(events);
        await this.log.append(threadId, runId, events);
      }

      const newest = effectiveEntries.at(-1)?.id;
      if (newest !== undefined && newest > lastSeenEntryId) {
        lastSeenEntryId = newest;
      }

      if (projector.isTerminated) {
        await cleanup();
        return;
      }

      if (await maybeInterrupt()) {
        return;
      }
    };

    const settleFromSubmission = async (settled: SettledSubmissionRecord): Promise<void> => {
      if (stopped || projector.isTerminated) {
        return;
      }

      if (settled.status === "done" && settled.type !== "write") {
        const answerId = settled.answer as number;
        settledCeilingEntryId = answerId;
        const remaining = await entriesInRange(
          handle.conversation,
          lastSeenEntryId,
          answerId,
          this.context,
        );
        if (remaining.length > 0) {
          const snap = await snapshotViewOf(handle.conversation, this.context);
          const hasRewrite = remaining.some(
            (e) => e.head !== undefined || (e.edits !== undefined && e.edits.length > 0),
          );
          const contextView = hasRewrite
            ? await handle.conversation.context(this.context, { at: answerId as EntryId })
            : undefined;
          const events = projector.push({
            kind: "view",
            view: {
              conversation: snap.conversation,
              entries: remaining,
              before: snap.before,
              docs: { ...snap.docs, "pi.live": {} },
            },
            ...(contextView !== undefined ? { contextView } : {}),
          });
          if (events.length > 0) {
            recordTools(events);
            await this.log.append(threadId, runId, events);
          }
          lastSeenEntryId = Math.max(lastSeenEntryId, remaining.at(-1)!.id);
        }

        if (!projector.isTerminated) {
          const finishEvents = projector.finish({ type: "success" });
          if (finishEvents.length > 0) {
            await this.log.append(threadId, runId, finishEvents);
          }
        }
        await cleanup();
        return;
      }

      if (settled.status === "unanswered") {
        const detail =
          typeof settled.detail === "string"
            ? settled.detail
            : settled.detail !== undefined
              ? JSON.stringify(settled.detail)
              : settled.reason;
        if (settled.reason === "aborted") {
          const abortEvents =
            this.projectorDefaults.abortTerminal === "cancelled"
              ? projector.finish({ type: "cancelled" })
              : projector.fail(detail, "aborted");
          if (abortEvents.length > 0) {
            await this.log.append(threadId, runId, abortEvents);
          }
        } else {
          const errEvents = projector.fail(detail, settled.reason);
          if (errEvents.length > 0) {
            await this.log.append(threadId, runId, errEvents);
          }
        }
        await cleanup();
      }
    };

    const observation = await handle.harness.observeConversation(
      handle.conversation.id,
      {
        advance: (call) => {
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
        },
        end: (end) => {
          if (end.kind === "failed" || end.kind === "listener_error") {
            enqueue(async () => {
              if (!projector.isTerminated) {
                const events = projector.fail(String(end.error), "observation_failed");
                if (events.length > 0) {
                  await this.log.append(threadId, runId, events);
                }
              }
              await cleanup();
            });
          }
        },
      },
      this.context,
      this.conversationWindow,
    );

    transcript.merge(observation.value);

    const initialContext = params.emitInitialSnapshot
      ? await handle.conversation.context(this.context)
      : undefined;
    const initialEvents = projector.prime(observation.value, {
      upToEntryId: params.afterEntryId,
      ...(initialContext !== undefined ? { contextView: initialContext } : {}),
      emitMessagesSnapshot: params.emitInitialSnapshot,
    });
    if (initialEvents.length > 0) {
      await this.log.append(threadId, runId, initialEvents);
    }

    const approvalsObs = this.enableApprovals
      ? await handle.harness.observeDoc(
          ApprovalsDoc,
          handle.conversation.id,
          {
            advance: (call) => {
              enqueue(async () => {
                if (stopped || projector.isTerminated || call.kind !== "value") {
                  return;
                }
                currentApprovals = call.value.calls;
                await maybeInterrupt();
              });
            },
            end: () => {},
          },
          this.context,
        )
      : undefined;
    if (approvalsObs !== undefined) {
      currentApprovals = approvalsObs.value.calls;
    }

    const taskGraphObs = this.watchTaskGraph
      ? await handle.harness.observeTaskGraph(
          {
            advance: (call) => {
              enqueue(async () => {
                if (stopped || projector.isTerminated || call.kind !== "value") {
                  return;
                }
                currentTaskGraph = call.value.tasks;
                const events = projector.push({
                  kind: "task_graph",
                  conversationId: handle.conversation.id,
                  graph: call.value,
                });
                if (events.length > 0) {
                  await this.log.append(threadId, runId, events);
                }
                await maybeInterrupt();
              });
            },
            end: () => {},
          },
          this.context,
        )
      : undefined;
    if (taskGraphObs !== undefined) {
      currentTaskGraph = taskGraphObs.value.tasks;
    }

    const cleanup = async (): Promise<void> => {
      if (stopped) {
        return;
      }
      stopped = true;
      if (this.watchers.get(threadId)?.runId === runId) {
        this.watchers.delete(threadId);
      }
      observation.detach();
      approvalsObs?.detach();
      taskGraphObs?.detach();
      resolveDone?.();
    };

    const bindSubmission = (submissionId: SubmissionId): void => {
      if (boundSubmissionId !== undefined) {
        return;
      }
      boundSubmissionId = submissionId;
      void (async () => {
        const sub = await handle.harness.submission(submissionId, this.context);
        if (sub === undefined) {
          return;
        }
        try {
          const settled = await sub.wait(this.context);
          enqueue(async () => {
            await settleFromSubmission(settled);
          });
        } catch {
          // Harness closed cleanly while waiting; do not emit synthetic failure on clean shutdown.
        }
      })();
    };

    if (params.submissionId !== undefined) {
      bindSubmission(params.submissionId);
    }

    if (params.replayUnseenAfterEntryId) {
      enqueue(async () => {
        const unseen = await entriesInRange(
          handle.conversation,
          params.afterEntryId,
          undefined,
          this.context,
        );
        if (unseen.length > 0) {
          await processView(viewWithEntries(observation.value, unseen));
        }
      });
    }

    const watcher: ActiveWatcher = {
      runId,
      done,
      bindSubmission,
      stop: cleanup,
    };
    this.watchers.set(threadId, watcher);
    return watcher;
  }

  /**
   * Ensures any active durable run on `threadId` (including one resumed after a process restart)
   * has a live detached observer projecting into `eventLog`.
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

    const existingEvents = await this.log.readAfter(threadId);
    const runEvents = existingEvents.filter((record) => record.runId === meta.runId);
    if (runEvents.some((record) => isTerminalEvent(record.event))) {
      return;
    }

    const submission =
      meta.submissionId !== null
        ? await handle.harness.submission(meta.submissionId as SubmissionId, this.context)
        : undefined;
    const subStatus = submission !== undefined ? await submission.status(this.context) : undefined;
    const snapshot = await snapshotViewOf(handle.conversation, this.context);
    const live = liveStateOf(snapshot);

    // If the durable submission already settled while this process was down, no active watcher needed.
    if (
      subStatus !== undefined &&
      (subStatus.status === "done" || subStatus.status === "unanswered") &&
      live.run === undefined
    ) {
      return;
    }

    if (live.run !== undefined || subStatus?.status === "placed" || subStatus?.status === "queued") {
      const currentNewest = await newestEntryId(handle.conversation, this.context);
      await this.startDetachedWatcher({
        threadId,
        runId: meta.runId,
        handle,
        afterEntryId: currentNewest,
        ...(meta.submissionId !== null ? { submissionId: meta.submissionId as SubmissionId } : {}),
        emitRunStarted: false,
        emitInitialSnapshot: false,
        replayUnseenAfterEntryId: false,
      });
    }
  }

  private async buildResyncEvents(
    threadId: string,
    includeRunStarted: boolean,
  ): Promise<Event[]> {
    const handle = await this.resolveThread(threadId);
    const [contextView, meta, snapshot] = await Promise.all([
      handle.conversation.context(this.context),
      this.readRunMeta(handle),
      snapshotViewOf(handle.conversation, this.context),
    ]);
    const live = liveStateOf(snapshot);
    const events: Event[] = [];

    if (includeRunStarted && meta.runId !== null) {
      events.push({
        type: EventType.RUN_STARTED,
        threadId,
        runId: meta.runId,
        timestamp: Date.now(),
      });
    }

    events.push(
      projectMessagesSnapshot(contextView, {
        includeReasoning: this.projectorDefaults.includeReasoningInSnapshot ?? true,
        timestamp: Date.now(),
      }),
    );

    // If the durable run already finished while the process was down, close the resync stream cleanly.
    if (meta.runId !== null && live.run === undefined) {
      const submission =
        meta.submissionId !== null
          ? await handle.harness.submission(meta.submissionId as SubmissionId, this.context)
          : undefined;
      const subStatus = submission !== undefined ? await submission.status(this.context) : undefined;
      if (subStatus?.status === "unanswered") {
        const detail =
          typeof subStatus.detail === "string" ? subStatus.detail : subStatus.reason;
        events.push(
          subStatus.reason === "aborted" && this.projectorDefaults.abortTerminal === "cancelled"
            ? {
                type: EventType.RUN_FINISHED,
                threadId,
                runId: meta.runId,
                outcome: { type: "cancelled" },
                timestamp: Date.now(),
              }
            : {
                type: EventType.RUN_ERROR,
                message: detail,
                code: subStatus.reason,
                timestamp: Date.now(),
              },
        );
      } else {
        events.push({
          type: EventType.RUN_FINISHED,
          threadId,
          runId: meta.runId,
          outcome: { type: "success" },
          timestamp: Date.now(),
        });
      }
    }

    return events;
  }

  /**
   * Executes an AG-UI `POST /run` request: validates `RunAgentInput`, enforces `requestId`
   * idempotency, submits user input or native `ToolPark` approval resumes to Pi Durable, and
   * streams persisted/buffered AG-UI events bounded strictly to this run's causal settlement.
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
    const { input, requestId, lastUserInput, lastUserMessageId, resume } = parsed;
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
        maxBufferedEvents: this.maxSubscriberBuffer,
        filter: (record) => record.runId === runId || record.runId === "resync",
        stopAfter: (record) =>
          (record.runId === runId || record.runId === "resync") && isTerminalEvent(record.event),
        onResync: () => this.buildResyncEvents(threadId, true),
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

    // Ensure approvals doc exists BEFORE starting observeDoc so we don't miss the first approval write.
    if (this.enableApprovals) {
      await handle.conversation.commit(async (tx) => {
        await tx.doc(ApprovalsDoc, handle.conversation.id);
      }, this.context);
    }

    const watcher = await this.startDetachedWatcher({
      threadId,
      runId,
      ...(input.parentRunId !== undefined ? { parentRunId: input.parentRunId } : {}),
      handle,
      afterEntryId: beforeId,
      ...(resume.length > 0 && meta.submissionId !== null
        ? { submissionId: meta.submissionId as SubmissionId }
        : {}),
      emitRunStarted: true,
      emitInitialSnapshot: options.emitInitialSnapshot ?? false,
      replayUnseenAfterEntryId: false,
    });

    if (resume.length > 0) {
      await this.saveRunMeta(handle, {
        runId,
        requestId,
        submissionId: meta.submissionId,
        afterEntryId: beforeId,
      });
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
          ...(lastUserMessageId !== undefined
            ? {
                entry: {
                  kind: AGUI_USER_ENTRY_KIND,
                  data: { messageId: lastUserMessageId },
                },
              }
            : {}),
        },
        this.context,
      );
      await this.saveRunMeta(handle, {
        runId,
        requestId,
        submissionId: submission.id,
        afterEntryId: beforeId,
      });
      watcher.bindSubmission(submission.id);
    }

    const followFrom = options.fromCursor ?? startCursor;
    const stream = followEventLog(this.log, threadId, {
      fromCursor: followFrom,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      maxBufferedEvents: this.maxSubscriberBuffer,
      filter: (record) => record.runId === runId || record.runId === "resync",
      stopAfter: (record) =>
        (record.runId === runId || record.runId === "resync") && isTerminalEvent(record.event),
      onResync: () => this.buildResyncEvents(threadId, false),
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
          req.requestId ??
          req.runId ??
          `ctrl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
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
            ...(existing.submissionId !== null ? { submissionId: existing.submissionId } : {}),
            status: "deduplicated",
            cursor: await this.log.latestCursor(req.threadId),
          };
        }

        const beforeId = await newestEntryId(handle.conversation, this.context);
        let watcher: ActiveWatcher | undefined;
        if (!this.watchers.has(req.threadId)) {
          watcher = await this.startDetachedWatcher({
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
            ...(req.messageId !== undefined
              ? { entry: { kind: AGUI_USER_ENTRY_KIND, data: { messageId: req.messageId } } }
              : {}),
          },
          this.context,
        );
        if (watcher !== undefined) {
          await this.saveRunMeta(handle, {
            runId,
            requestId,
            submissionId: submission.id,
            afterEntryId: beforeId,
          });
          watcher.bindSubmission(submission.id);
        }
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
            ...(req.messageId !== undefined
              ? { entry: { kind: AGUI_USER_ENTRY_KIND, data: { messageId: req.messageId } } }
              : {}),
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
            ...(req.messageId !== undefined
              ? { entry: { kind: AGUI_USER_ENTRY_KIND, data: { messageId: req.messageId } } }
              : {}),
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
          await activeWatcher.done;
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
          const meta = await this.readRunMeta(handle);
          const runId = req.runId ?? `resume-${Date.now().toString(36)}`;
          if (!this.watchers.has(req.threadId)) {
            const beforeId = await newestEntryId(handle.conversation, this.context);
            await this.saveRunMeta(handle, {
              runId,
              requestId: runId,
              submissionId: meta.submissionId,
              afterEntryId: beforeId,
            });
            await this.startDetachedWatcher({
              threadId: req.threadId,
              runId,
              handle,
              afterEntryId: beforeId,
              ...(meta.submissionId !== null
                ? { submissionId: meta.submissionId as SubmissionId }
                : {}),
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
   * Streams persisted/buffered + live events for `threadId` starting strictly after `fromCursor`.
   * On cross-epoch reconnect (process restart) or ring eviction, automatically reconciles via
   * authoritative `MESSAGES_SNAPSHOT` from `Conversation.context()` before streaming live deltas.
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
      maxBufferedEvents: this.maxSubscriberBuffer,
      ...(options.stopOnTerminal === true
        ? { stopAfter: (record) => isTerminalEvent(record.event) }
        : {}),
      onResync: () => this.buildResyncEvents(threadId, false),
    });
  }

  /**
   * Returns the authoritative snapshot of `threadId` directly from Pi Durable `Conversation.context()`.
   */
  async snapshot(threadId: string): Promise<ThreadSnapshot> {
    const handle = await this.resolveThread(threadId);
    const [contextView, view, meta, cursor, calls] = await Promise.all([
      handle.conversation.context(this.context),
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
      messages: projectContextViewToAguiMessages(contextView, {
        includeReasoning: this.projectorDefaults.includeReasoningInSnapshot ?? true,
      }),
      activeRun:
        meta.runId !== null
          ? {
              runId: meta.runId,
              requestId: meta.requestId,
              submissionId: meta.submissionId,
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

  /** Stops all in-process observers without aborting durable Pi Durable runs. */
  async close(): Promise<void> {
    await Promise.allSettled([...this.watchers.values()].map((watcher) => watcher.stop()));
    this.watchers.clear();
  }
}
