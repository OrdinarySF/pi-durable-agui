import {
  EventType,
  omitOptionalNulls,
  PROTOCOL_VERSION,
  type AGUIEvent,
  type Event,
  type Metadata,
  type RunFinishedEvent,
  type RunFinishedOutcome,
  type TokenUsage,
} from "@ag-ui/core";

export { PROTOCOL_VERSION };

const BASE_EVENT_KEYS = ["type", "timestamp", "rawEvent", "metadata"] as const;
const ATTRIBUTABLE_KEYS = [...BASE_EVENT_KEYS, "subagentRunId"] as const;

const ALLOWED_KEYS_BY_EVENT_TYPE: Readonly<Record<EventType, ReadonlySet<string>>> = {
  [EventType.RUN_STARTED]: new Set([
    ...BASE_EVENT_KEYS,
    "threadId",
    "runId",
    "protocolVersion",
    "parentRunId",
    "input",
  ]),
  [EventType.RUN_FINISHED]: new Set([
    ...BASE_EVENT_KEYS,
    "threadId",
    "runId",
    "result",
    "outcome",
    "usage",
  ]),
  [EventType.RUN_ERROR]: new Set([
    ...BASE_EVENT_KEYS,
    "message",
    "code",
    "usage",
  ]),
  [EventType.STEP_STARTED]: new Set([...ATTRIBUTABLE_KEYS, "stepName"]),
  [EventType.STEP_FINISHED]: new Set([...ATTRIBUTABLE_KEYS, "stepName"]),
  [EventType.TEXT_MESSAGE_START]: new Set([...ATTRIBUTABLE_KEYS, "messageId", "role", "name"]),
  [EventType.TEXT_MESSAGE_CONTENT]: new Set([...ATTRIBUTABLE_KEYS, "messageId", "delta"]),
  [EventType.TEXT_MESSAGE_END]: new Set([...ATTRIBUTABLE_KEYS, "messageId"]),
  [EventType.TEXT_MESSAGE_CHUNK]: new Set([
    ...ATTRIBUTABLE_KEYS,
    "messageId",
    "role",
    "delta",
    "name",
  ]),
  [EventType.TOOL_CALL_START]: new Set([
    ...ATTRIBUTABLE_KEYS,
    "toolCallId",
    "toolCallName",
    "parentMessageId",
  ]),
  [EventType.TOOL_CALL_ARGS]: new Set([...ATTRIBUTABLE_KEYS, "toolCallId", "delta"]),
  [EventType.TOOL_CALL_END]: new Set([...ATTRIBUTABLE_KEYS, "toolCallId"]),
  [EventType.TOOL_CALL_CHUNK]: new Set([
    ...ATTRIBUTABLE_KEYS,
    "toolCallId",
    "toolCallName",
    "parentMessageId",
    "delta",
  ]),
  [EventType.TOOL_CALL_RESULT]: new Set([
    ...ATTRIBUTABLE_KEYS,
    "messageId",
    "toolCallId",
    "content",
    "role",
  ]),
  [EventType.STATE_SNAPSHOT]: new Set([...ATTRIBUTABLE_KEYS, "snapshot"]),
  [EventType.STATE_DELTA]: new Set([...ATTRIBUTABLE_KEYS, "delta"]),
  [EventType.MESSAGES_SNAPSHOT]: new Set([...BASE_EVENT_KEYS, "messages"]),
  [EventType.ACTIVITY_SNAPSHOT]: new Set([
    ...ATTRIBUTABLE_KEYS,
    "messageId",
    "activityType",
    "content",
    "replace",
  ]),
  [EventType.ACTIVITY_DELTA]: new Set([
    ...ATTRIBUTABLE_KEYS,
    "messageId",
    "activityType",
    "patch",
  ]),
  [EventType.RAW]: new Set([...ATTRIBUTABLE_KEYS, "event", "source"]),
  [EventType.CUSTOM]: new Set([...ATTRIBUTABLE_KEYS, "name", "value"]),
  [EventType.REASONING_START]: new Set([...ATTRIBUTABLE_KEYS, "messageId"]),
  [EventType.REASONING_MESSAGE_START]: new Set([...ATTRIBUTABLE_KEYS, "messageId", "role"]),
  [EventType.REASONING_MESSAGE_CONTENT]: new Set([...ATTRIBUTABLE_KEYS, "messageId", "delta"]),
  [EventType.REASONING_MESSAGE_END]: new Set([...ATTRIBUTABLE_KEYS, "messageId"]),
  [EventType.REASONING_MESSAGE_CHUNK]: new Set([...ATTRIBUTABLE_KEYS, "messageId", "delta"]),
  [EventType.REASONING_END]: new Set([...ATTRIBUTABLE_KEYS, "messageId"]),
  [EventType.REASONING_ENCRYPTED_VALUE]: new Set([
    ...ATTRIBUTABLE_KEYS,
    "subtype",
    "entityId",
    "encryptedValue",
  ]),
  [EventType.SUBAGENT_STARTED]: new Set([
    ...BASE_EVENT_KEYS,
    "subagentRunId",
    "name",
    "description",
    "parentSubagentRunId",
    "parentToolCallId",
    "parentMessageId",
  ]),
  [EventType.SUBAGENT_FINISHED]: new Set([
    ...BASE_EVENT_KEYS,
    "subagentRunId",
    "result",
    "outcome",
  ]),
  [EventType.SUBAGENT_ERROR]: new Set([
    ...BASE_EVENT_KEYS,
    "subagentRunId",
    "message",
    "code",
  ]),
};

const KNOWN_EVENT_TYPES = new Set<string>(Object.values(EventType));

const TOKEN_USAGE_KEYS = new Set<string>([
  "provider",
  "model",
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "reasoningTokens",
  "cachedInputTokens",
  "cacheWriteInputTokens",
]);

const INTERRUPT_KEYS = new Set<string>([
  "id",
  "reason",
  "message",
  "toolCallId",
  "responseSchema",
  "expiresAt",
  "metadata",
  "subagentRunId",
]);

export type StripToSpecOptions = {
  /**
   * When set, non-spec top-level keys are moved under `metadata[preserveUnknownUnderMetadataKey]`
   * instead of being dropped. Defaults to dropping unknown keys.
   */
  readonly preserveUnknownUnderMetadataKey?: string;
  /**
   * Strip `rawEvent` even when present on the input event. Defaults to true so internal
   * Pi Durable / Chord objects are never leaked onto the wire unless explicitly opted in.
   */
  readonly stripRawEvent?: boolean;
};

export function isKnownEventType(type: unknown): type is EventType {
  return typeof type === "string" && KNOWN_EVENT_TYPES.has(type);
}

function sanitizeTokenUsage(entry: TokenUsage): TokenUsage {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entry)) {
    if (!TOKEN_USAGE_KEYS.has(key) || value === undefined || value === null) {
      continue;
    }
    out[key] = value;
  }
  return out as TokenUsage;
}

function sanitizeOutcome(outcome: RunFinishedOutcome): RunFinishedOutcome {
  if (outcome.type === "success") {
    return outcome.pendingToolCallIds !== undefined && outcome.pendingToolCallIds.length > 0
      ? { type: "success", pendingToolCallIds: [...outcome.pendingToolCallIds] }
      : { type: "success" };
  }
  if (outcome.type === "cancelled") {
    return { type: "cancelled" };
  }
  return {
    type: "interrupt",
    interrupts: outcome.interrupts.map((interrupt) => {
      const clean: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(interrupt)) {
        if (!INTERRUPT_KEYS.has(key) || value === undefined || value === null) {
          continue;
        }
        clean[key] = value;
      }
      return clean as RunFinishedEvent["outcome"] extends { type: "interrupt"; interrupts: infer I }
        ? I extends Array<infer Item>
          ? Item
          : never
        : never;
    }),
  };
}

/**
 * Strips any non-spec fields (e.g. internal Pi Durable, Chord, or TanStack metadata) from an
 * AG-UI event and omits optional null/undefined properties so `@ag-ui/client` enforcement passes
 * without warnings or leaked internals.
 */
export function stripToSpec<T extends AGUIEvent>(
  event: T & Record<string, unknown>,
  options: StripToSpecOptions = {},
): Event {
  if (!isKnownEventType(event.type)) {
    throw new Error(`Unsupported AG-UI event type: ${String(event.type)}`);
  }

  const allowedKeys = ALLOWED_KEYS_BY_EVENT_TYPE[event.type];
  const stripRaw = options.stripRawEvent ?? true;
  const cleaned: Record<string, unknown> = {};
  const extras: Record<string, unknown> = {};
  let hasExtras = false;

  for (const [key, value] of Object.entries(event)) {
    if (value === undefined) {
      continue;
    }
    if (key === "rawEvent" && stripRaw) {
      continue;
    }
    if (allowedKeys.has(key)) {
      cleaned[key] = value;
    } else if (options.preserveUnknownUnderMetadataKey !== undefined) {
      extras[key] = value;
      hasExtras = true;
    }
  }

  if (hasExtras && options.preserveUnknownUnderMetadataKey !== undefined) {
    const existingMeta =
      typeof cleaned["metadata"] === "object" &&
      cleaned["metadata"] !== null &&
      !Array.isArray(cleaned["metadata"])
        ? (cleaned["metadata"] as Metadata)
        : undefined;
    cleaned["metadata"] = {
      ...(existingMeta ?? {}),
      [options.preserveUnknownUnderMetadataKey]: extras,
    };
  }

  if (cleaned["type"] === EventType.RUN_FINISHED && cleaned["outcome"] !== undefined) {
    cleaned["outcome"] = sanitizeOutcome(cleaned["outcome"] as RunFinishedOutcome);
  }
  if (
    (cleaned["type"] === EventType.RUN_FINISHED || cleaned["type"] === EventType.RUN_ERROR) &&
    Array.isArray(cleaned["usage"])
  ) {
    cleaned["usage"] = (cleaned["usage"] as TokenUsage[]).map(sanitizeTokenUsage);
  }

  return omitOptionalNulls(cleaned as Event, "Event");
}
