import {
  EventType,
  type AssistantMessage as AguiAssistantMessage,
  type ContentPart,
  type Message as AguiMessage,
  type MessagesSnapshotEvent,
  type ReasoningMessage as AguiReasoningMessage,
  type TokenUsage,
  type ToolCall as AguiToolCall,
  type ToolMessage as AguiToolMessage,
  type UserMessage as AguiUserMessage,
} from "@ag-ui/core";
import type {
  AssistantMessage as PiAssistantMessage,
  ImageContent,
  Message as PiMessage,
  TextContent,
  ToolResultMessage as PiToolResultMessage,
  Usage as PiUsage,
  UserMessage as PiUserMessage,
} from "@earendil-works/pi-ai";
import type { ContextView, EntryRecord, UsageState } from "@earendil-works/pi-durable";

export const AGUI_USER_ENTRY_KIND = "agui.user";

export function modelMessagesOf(entry: EntryRecord): readonly PiMessage[] {
  return entry.model ?? [];
}

/**
 * Fallback active-entry resolver for offline `ConversationView` snapshots where a full
 * `ContextView` from `conversation.context()` is unavailable. Applies both `head` markers and
 * `edits` (`omit` / `replace`) over the visible entries.
 */
export function resolveActiveEntries(entries: readonly EntryRecord[]): EntryRecord[] {
  let latestHeadIndex = -1;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry !== undefined && entry.head !== undefined) {
      latestHeadIndex = i;
      break;
    }
  }
  if (latestHeadIndex === -1) {
    return [...entries];
  }

  const headEntry = entries[latestHeadIndex]!;
  const keptFromId = headEntry.head as number;
  const active: EntryRecord[] = [headEntry];
  for (const entry of entries) {
    if (entry.id === headEntry.id || entry.head !== undefined) {
      continue;
    }
    if (entry.id >= keptFromId) {
      active.push(entry);
    }
  }
  return active;
}

export function piContentToAgui(
  content: string | readonly (TextContent | ImageContent)[],
): string | ContentPart[] {
  if (typeof content === "string") {
    return content;
  }
  const hasImage = content.some((block) => block.type === "image");
  if (!hasImage) {
    return content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
  }
  const parts: ContentPart[] = [];
  for (const block of content) {
    if (block.type === "text") {
      parts.push({ type: "text", text: block.text });
    } else if (block.type === "image") {
      parts.push({
        type: "image",
        source: {
          type: "data",
          value: block.data,
          mimeType: block.mimeType,
        },
      });
    }
  }
  return parts;
}

export function toolResultTextOf(content: PiToolResultMessage["content"]): string {
  return content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

export function entryMessageId(entryId: number): string {
  return `entry-${entryId}`;
}

/**
 * Canonical assistant message ID keyed by Pi Durable's `GenerationTask` ID (`live.run.taskId`
 * during streaming, `entry.byTaskId` once committed), guaranteeing exact ID conservation between
 * incremental streaming events and authoritative snapshots.
 */
export function assistantTaskMessageId(taskId: number, subagentRunId?: string): string {
  return subagentRunId === undefined
    ? `msg-task-${taskId}`
    : `msg-${subagentRunId}-task-${taskId}`;
}

export function toolResultMessageId(toolCallId: string): string {
  return `msg-tool-${toolCallId}`;
}

export function reasoningMessageId(parentMessageId: string, contentIndex: number): string {
  return `${parentMessageId}-reasoning-${contentIndex}`;
}

function userEntryMessageId(entry: EntryRecord): string {
  if (
    entry.kind === AGUI_USER_ENTRY_KIND &&
    typeof entry.data === "object" &&
    entry.data !== null &&
    !Array.isArray(entry.data)
  ) {
    const customId = (entry.data as Record<string, unknown>)["messageId"];
    if (typeof customId === "string" && customId.length > 0) {
      return customId;
    }
  }
  return entryMessageId(entry.id);
}

export function canonicalMessageIdForEntry(
  entry: EntryRecord,
  message: PiMessage,
  indexInEntry: number,
  totalInEntry: number,
  subagentRunId?: string,
): string {
  if (message.role === "toolResult") {
    return toolResultMessageId(message.toolCallId);
  }
  let base: string;
  if (message.role === "user") {
    base = userEntryMessageId(entry);
  } else if (message.role === "assistant" && entry.byTaskId !== undefined) {
    base = assistantTaskMessageId(entry.byTaskId, subagentRunId);
  } else {
    base = entryMessageId(entry.id);
  }
  return totalInEntry === 1 ? base : `${base}-${indexInEntry}`;
}

export type ProjectMessagesOptions = {
  /** Include reasoning blocks from assistant entries as AG-UI `reasoning` messages. Default: true. */
  readonly includeReasoning?: boolean;
  /** Apply `head` / `edits` filtering when projecting raw `EntryRecord[]`. Default: true. */
  readonly activeOnly?: boolean;
  readonly subagentRunId?: string;
};

function projectUserMessage(id: string, message: PiUserMessage): AguiUserMessage {
  return {
    id,
    role: "user",
    content: piContentToAgui(message.content),
  };
}

function projectAssistantMessages(
  id: string,
  message: PiAssistantMessage,
  includeReasoning: boolean,
): AguiMessage[] {
  const out: AguiMessage[] = [];
  const textParts: string[] = [];
  const toolCalls: AguiToolCall[] = [];

  message.content.forEach((block, index) => {
    if (block.type === "thinking") {
      if (includeReasoning && (block.thinking.length > 0 || block.thinkingSignature !== undefined)) {
        const reasoning: AguiReasoningMessage = {
          id: reasoningMessageId(id, index),
          role: "reasoning",
          content: block.thinking,
        };
        if (block.thinkingSignature !== undefined) {
          reasoning.encryptedValue = block.thinkingSignature;
        }
        out.push(reasoning);
      }
      return;
    }
    if (block.type === "text") {
      textParts.push(block.text);
      return;
    }
    if (block.type === "toolCall") {
      toolCalls.push({
        id: block.id,
        type: "function",
        function: {
          name: block.name,
          arguments: JSON.stringify(block.arguments),
        },
      });
    }
  });

  const text = textParts.join("");
  if (text.length > 0 || toolCalls.length > 0) {
    const assistant: AguiAssistantMessage = {
      id,
      role: "assistant",
    };
    if (text.length > 0) {
      assistant.content = text;
    }
    if (toolCalls.length > 0) {
      assistant.toolCalls = toolCalls;
    }
    out.push(assistant);
  }

  return out;
}

function projectToolResultMessage(message: PiToolResultMessage): AguiToolMessage {
  const content = piContentToAgui(message.content);
  const toolMessage: AguiToolMessage = {
    id: toolResultMessageId(message.toolCallId),
    role: "tool",
    toolCallId: message.toolCallId,
    content,
  };
  if (message.isError) {
    toolMessage.error = typeof content === "string" ? content : toolResultTextOf(message.content);
  }
  return toolMessage;
}

function projectEntryContributions(
  entry: EntryRecord,
  contributions: readonly PiMessage[],
  includeReasoning: boolean,
  subagentRunId: string | undefined,
): AguiMessage[] {
  const messages: AguiMessage[] = [];
  for (let idx = 0; idx < contributions.length; idx += 1) {
    const message = contributions[idx];
    if (message === undefined) {
      continue;
    }
    const id = canonicalMessageIdForEntry(
      entry,
      message,
      idx,
      contributions.length,
      subagentRunId,
    );

    if (message.role === "user") {
      messages.push(projectUserMessage(id, message));
    } else if (message.role === "assistant") {
      messages.push(...projectAssistantMessages(id, message, includeReasoning));
    } else if (message.role === "toolResult") {
      messages.push(projectToolResultMessage(message));
    }
  }
  return messages;
}

/**
 * Authoritatively projects Pi Durable's `ContextView` (returned by `conversation.context()`) into
 * AG-UI messages. Respects `head` markers, `ContextEdit` (`omit` / `replace`), and excluded
 * `stopReason`s exactly as Pi Durable feeds them to the model.
 */
export function projectContextViewToAguiMessages(
  contextView: ContextView,
  options: Omit<ProjectMessagesOptions, "activeOnly"> = {},
): AguiMessage[] {
  const includeReasoning = options.includeReasoning ?? true;
  const messages: AguiMessage[] = [];
  for (let i = 0; i < contextView.entries.length; i += 1) {
    const entry = contextView.entries[i];
    const contributions = contextView.contributions[i];
    if (entry === undefined || contributions === undefined || contributions.length === 0) {
      continue;
    }
    messages.push(
      ...projectEntryContributions(entry, contributions, includeReasoning, options.subagentRunId),
    );
  }
  return messages;
}

/**
 * Projects raw `EntryRecord[]` into AG-UI messages, applying `head` markers, `ContextEdit`
 * overrides, and excluding aborted/error assistant fragments when `activeOnly` is true.
 */
export function projectEntriesToAguiMessages(
  entries: readonly EntryRecord[],
  options: ProjectMessagesOptions = {},
): AguiMessage[] {
  const includeReasoning = options.includeReasoning ?? true;
  const activeOnly = options.activeOnly ?? true;
  const sourceEntries = activeOnly ? resolveActiveEntries(entries) : entries;

  const overrides = new Map<number, readonly PiMessage[]>();
  if (activeOnly) {
    for (const entry of sourceEntries) {
      if (entry.edits === undefined) {
        continue;
      }
      for (const edit of entry.edits) {
        if (edit.action === "omit") {
          overrides.set(edit.target as number, []);
        } else {
          overrides.set(edit.target as number, edit.messages);
        }
      }
    }
  }

  const messages: AguiMessage[] = [];
  for (const entry of sourceEntries) {
    let contributions = overrides.get(entry.id) ?? modelMessagesOf(entry);
    if (activeOnly && !overrides.has(entry.id)) {
      contributions = contributions.filter(
        (m) => !(m.role === "assistant" && (m.stopReason === "error" || m.stopReason === "aborted")),
      );
    }
    messages.push(
      ...projectEntryContributions(entry, contributions, includeReasoning, options.subagentRunId),
    );
  }
  return messages;
}

export function projectMessagesSnapshot(
  entriesOrContext: readonly EntryRecord[] | ContextView,
  options: ProjectMessagesOptions & { readonly timestamp?: number } = {},
): MessagesSnapshotEvent {
  const messages = Array.isArray(entriesOrContext)
    ? projectEntriesToAguiMessages(entriesOrContext, options)
    : projectContextViewToAguiMessages(entriesOrContext as ContextView, options);

  const event: MessagesSnapshotEvent = {
    type: EventType.MESSAGES_SNAPSHOT,
    messages,
  };
  if (options.timestamp !== undefined) {
    event.timestamp = options.timestamp;
  }
  return event;
}

/**
 * Converts Pi AI `Usage` to AG-UI `TokenUsage`, preserving AG-UI's inclusive accounting where
 * `inputTokens` includes cached reads/writes and `totalTokens = inputTokens + outputTokens`.
 */
export function piUsageToAguiTokenUsage(
  usage: PiUsage,
  identity?: { readonly provider?: string; readonly model?: string },
): TokenUsage {
  const uncachedSum = usage.input + usage.cacheRead + usage.cacheWrite + usage.output;
  const inputTokens =
    uncachedSum === usage.totalTokens
      ? usage.input + usage.cacheRead + usage.cacheWrite
      : usage.input;
  const outputTokens = usage.output;
  const totalTokens = inputTokens + outputTokens;

  const result: TokenUsage = {
    inputTokens,
    outputTokens,
    totalTokens,
  };
  if (identity?.provider !== undefined) {
    result.provider = identity.provider;
  }
  if (identity?.model !== undefined) {
    result.model = identity.model;
  }
  if (usage.cacheRead > 0) {
    result.cachedInputTokens = usage.cacheRead;
  }
  if (usage.cacheWrite > 0) {
    result.cacheWriteInputTokens = usage.cacheWrite;
  }
  if (usage.reasoning !== undefined) {
    result.reasoningTokens = usage.reasoning;
  }
  return result;
}

export function usageStateToAguiTokenUsage(state: UsageState | undefined): TokenUsage[] {
  if (state === undefined) {
    return [];
  }
  const out: TokenUsage[] = [];
  for (const [key, rawUsage] of Object.entries(state.models)) {
    const slash = key.indexOf("/");
    const provider = slash > 0 ? key.slice(0, slash) : undefined;
    const model = slash > 0 ? key.slice(slash + 1) : key;
    out.push(piUsageToAguiTokenUsage(rawUsage as unknown as PiUsage, { provider, model }));
  }
  return out;
}
