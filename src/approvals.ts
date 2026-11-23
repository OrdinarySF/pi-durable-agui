import type { Interrupt, ResumeEntry } from "@ag-ui/core";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { defineDoc, type Conversation, type Harness } from "@earendil-works/pi-durable";

export type ApprovalDecision = "approved" | "declined";

export type HeldApprovalCall = {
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
 * Conversation-scoped durable approval ledger. Gated tools record pending calls here and await
 * a decision commit, so approval waits survive process restarts.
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

export type ApprovalCheckResult = { readonly ok: true } | { readonly ok: false; readonly error: string };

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
        call.decision = isResumeApproved(entry) ? "approved" : "declined";
        if (entry.payload !== undefined) {
          call.payload = JSON.parse(JSON.stringify(entry.payload)) as JsonValue;
        }
      }
    }
  }, context);
}
