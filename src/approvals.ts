import type { Interrupt, ResumeEntry } from "@ag-ui/core";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  defineDoc,
  defineSignal,
  type Conversation,
  type Harness,
  type SignalKey,
  type SignalToken,
  type TaskId,
  type ToolExecutionApi,
} from "@earendil-works/pi-durable";

export type ApprovalDecision = "approved" | "declined";

export type ApprovalSignalPayload = {
  readonly decision: ApprovalDecision;
  readonly payload?: JsonValue;
};

/**
 * Native Pi Durable signal delivered to a parked tool task (`ToolPark`) when a human resolves
 * or cancels an AG-UI approval interrupt.
 */
export const ApprovalSignal: SignalToken<ApprovalSignalPayload> = defineSignal({
  name: "pi-durable-agui.approval",
  version: 1,
  schema: {
    type: "object",
    properties: {
      decision: { enum: ["approved", "declined"] },
      payload: {},
    },
    required: ["decision"],
  },
}) as SignalToken<ApprovalSignalPayload>;

export type HeldApprovalCall = {
  /** Tool task ID waiting on `ApprovalSignal` (when using native `ToolPark`). */
  readonly taskId?: TaskId;
  readonly toolName: string;
  readonly input: JsonValue;
  readonly message?: string;
  readonly responseSchema?: Record<string, JsonValue>;
  readonly expiresAt?: string;
  decision: ApprovalDecision | null;
  payload?: JsonValue;
};

export type HeldApprovalCalls = Readonly<Record<string, HeldApprovalCall>>;

/**
 * Conversation-scoped durable approval registry. Stores AG-UI interrupt metadata (`toolName`,
 * `input`, `message`, `responseSchema`, `expiresAt`, and `taskId`) while the tool task sleeps
 * durably via native `ToolPark` + `ApprovalSignal` (zero held JS promises across restarts).
 */
export const ApprovalsDoc = defineDoc<{ calls: Record<string, HeldApprovalCall> }>({
  kind: "pi-durable-agui.approvals",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ calls: {} }),
  checkpointWhen: () => false,
});

export const APPROVAL_INTERRUPT_PREFIX = "approval-";

export function approvalCallIdFromInterruptId(interruptId: string): string | undefined {
  return interruptId.startsWith(APPROVAL_INTERRUPT_PREFIX)
    ? interruptId.slice(APPROVAL_INTERRUPT_PREFIX.length)
    : undefined;
}

export function approvalInterruptIdForCall(callId: string): string {
  return `${APPROVAL_INTERRUPT_PREFIX}${callId}`;
}

export type RequestToolApprovalOptions = {
  readonly toolName: string;
  readonly input: JsonValue;
  readonly message?: string;
  readonly responseSchema?: Record<string, JsonValue>;
  /** Optional absolute deadline in Harness clock ms (`api.now() + timeoutMs`). */
  readonly until?: number;
};

type ApprovalSleep = {
  readonly signals: readonly SignalKey<ApprovalSignalPayload>[];
  readonly until?: number;
};

export type ToolApprovalOutcome =
  | (ApprovalSleep & { readonly kind: "sleep"; readonly sleep: ApprovalSleep })
  | {
      readonly decision: ApprovalDecision;
      readonly payload?: JsonValue;
      readonly expired?: true;
    };

/**
 * Native suspendable HITL approval helper for Pi Durable tools.
 * - If `ApprovalSignal` has already arrived for `api.callId`, returns the committed decision.
 * - Otherwise registers AG-UI interrupt metadata in `ApprovalsDoc` and returns a `ToolPark`
 *   sleeping on `ApprovalSignal.key(api.callId)`, holding zero in-memory invocations and
 *   consuming zero `TaskRecord.restarts` across process crashes/restarts.
 */
export async function requestToolApproval(
  api: Pick<ToolExecutionApi, "callId" | "conversationId" | "taskId" | "commit" | "readSignal">,
  options: RequestToolApprovalOptions,
  context: Context,
): Promise<ToolApprovalOutcome> {
  const signalState = await api.readSignal(ApprovalSignal, api.callId, context);
  if (signalState !== undefined) {
    if (!("value" in signalState)) {
      return { decision: "declined", expired: true };
    }
    return {
      decision: signalState.value.decision,
      ...(signalState.value.payload !== undefined ? { payload: signalState.value.payload } : {}),
    };
  }

  const expiresAt =
    options.until !== undefined ? new Date(options.until).toISOString() : undefined;

  await api.commit(async (tx) => {
    const doc = await tx.doc(ApprovalsDoc, api.conversationId);
    if (doc.calls[api.callId] === undefined) {
      doc.calls[api.callId] = {
        taskId: api.taskId,
        toolName: options.toolName,
        input: options.input,
        ...(options.message !== undefined ? { message: options.message } : {}),
        ...(options.responseSchema !== undefined ? { responseSchema: options.responseSchema } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        decision: null,
      };
    }
  }, context);

  // Pi 1.6.0 and existing callers read `sleep`; Pi 1.6.1+ reads the tagged, flat fields.
  const sleep = {
    signals: [ApprovalSignal.key(api.callId)],
    ...(options.until !== undefined ? { until: options.until } : {}),
  };
  return { kind: "sleep", ...sleep, sleep };
}

export function toApprovalInterrupt(callId: string, call: HeldApprovalCall): Interrupt {
  const interrupt: Interrupt = {
    id: approvalInterruptIdForCall(callId),
    reason: "tool_call",
    message: call.message ?? `Approval required to run ${call.toolName}`,
    toolCallId: callId,
    metadata: {
      kind: "approval",
      toolName: call.toolName,
      input: call.input,
    },
  };
  if (call.responseSchema !== undefined) {
    interrupt.responseSchema = call.responseSchema;
  }
  if (call.expiresAt !== undefined) {
    interrupt.expiresAt = call.expiresAt;
  }
  return interrupt;
}

export function pendingApprovalInterrupts(calls: HeldApprovalCalls | undefined): Interrupt[] {
  if (calls === undefined) {
    return [];
  }
  const interrupts: Interrupt[] = [];
  for (const [callId, call] of Object.entries(calls)) {
    if (call.decision === null) {
      interrupts.push(toApprovalInterrupt(callId, call));
    }
  }
  return interrupts;
}

export function isResumeApproved(entry: ResumeEntry): boolean {
  if (entry.status !== "resolved") {
    return false;
  }
  if (entry.payload === true) {
    return true;
  }
  if (typeof entry.payload === "object" && entry.payload !== null) {
    const record = entry.payload as Record<string, unknown>;
    return record["approved"] === true;
  }
  return false;
}

export async function readHeldApprovals(
  harness: Harness,
  conversation: Conversation,
  context: Context = BACKGROUND_CONTEXT,
): Promise<HeldApprovalCalls> {
  const snapshot = await harness.snapshot(ApprovalsDoc, conversation.id, context);
  return snapshot?.calls ?? {};
}

export type ApprovalCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string };

export async function checkApprovalRequest(
  harness: Harness,
  conversation: Conversation,
  resume: readonly ResumeEntry[],
  context: Context = BACKGROUND_CONTEXT,
): Promise<ApprovalCheckResult> {
  const calls = await readHeldApprovals(harness, conversation, context);
  if (resume.length === 0) {
    const waiting = pendingApprovalInterrupts(calls)[0];
    if (waiting !== undefined) {
      return {
        ok: false,
        error: `Thread is waiting on interrupt ${waiting.id}; answer it before submitting a new message.`,
      };
    }
    return { ok: true };
  }

  for (const entry of resume) {
    const callId = approvalCallIdFromInterruptId(entry.interruptId);
    if (callId === undefined || calls[callId]?.decision !== null) {
      return {
        ok: false,
        error: `Thread is not waiting on interrupt ${entry.interruptId}.`,
      };
    }
  }
  return { ok: true };
}

/**
 * Atomically records each approval decision in `ApprovalsDoc` and delivers `ApprovalSignal`
 * to any parked tool task (`call.taskId`) in the same Pi Durable commit.
 */
export async function commitApprovalDecisions(
  conversation: Conversation,
  resume: readonly ResumeEntry[],
  context: Context = BACKGROUND_CONTEXT,
): Promise<void> {
  await conversation.commit(async (tx) => {
    const doc = await tx.doc(ApprovalsDoc, conversation.id);
    for (const entry of resume) {
      const callId = approvalCallIdFromInterruptId(entry.interruptId);
      if (callId === undefined) {
        continue;
      }
      const call = doc.calls[callId];
      if (call !== undefined && call.decision === null) {
        const decision: ApprovalDecision = isResumeApproved(entry) ? "approved" : "declined";
        const payload =
          entry.payload !== undefined
            ? (JSON.parse(JSON.stringify(entry.payload)) as JsonValue)
            : undefined;
        call.decision = decision;
        if (payload !== undefined) {
          call.payload = payload;
        }
        if (call.taskId !== undefined) {
          await tx.signal(call.taskId, ApprovalSignal, callId, {
            decision,
            ...(payload !== undefined ? { payload } : {}),
          });
        }
      }
    }
  }, context);
}
