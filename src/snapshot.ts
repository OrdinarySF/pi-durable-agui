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
import type { EntryRecord, UsageState } from "@earendil-works/pi-durable";

export function modelMessagesOf(entry: EntryRecord): readonly PiMessage[] {
  return entry.model ?? [];
}

/**
 * Resolves the active transcript entries from a fork-aware entry sequence by applying the newest
 * head marker (`pi.compaction` or `pi.reset`), matching Pi Durable's `ContextView` rules.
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

export function toolResultMessageId(toolCallId: string): string {
  return `msg-tool-${toolCallId}`;
}

export function reasoningMessageId(parentMessageId: string, contentIndex: number): string {
  return `${parentMessageId}-reasoning-${contentIndex}`;
}

export type ProjectMessagesOptions = {
  /** Include reasoning blocks from assistant entries as AG-UI `reasoning` messages. Default: true. */
  readonly includeReasoning?: boolean;
  /** Apply the newest compaction/reset head marker before projecting. Default: true. */
  readonly activeOnly?: boolean;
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

export function projectEntriesToAguiMessages(
  entries: readonly EntryRecord[],
  options: ProjectMessagesOptions = {},
): AguiMessage[] {
  const includeReasoning = options.includeReasoning ?? true;
  const activeOnly = options.activeOnly ?? true;
  const sourceEntries = activeOnly ? resolveActiveEntries(entries) : entries;
  const messages: AguiMessage[] = [];

  for (const entry of sourceEntries) {
    const modelMessages = modelMessagesOf(entry);
    for (let idx = 0; idx < modelMessages.length; idx += 1) {
      const message = modelMessages[idx];
      if (message === undefined) {
        continue;
      }
      const id =
        modelMessages.length === 1 ? entryMessageId(entry.id) : `${entryMessageId(entry.id)}-${idx}`;

      if (message.role === "user") {
        messages.push(projectUserMessage(id, message));
      } else if (message.role === "assistant") {
        messages.push(...projectAssistantMessages(id, message, includeReasoning));
      } else if (message.role === "toolResult") {
        messages.push(projectToolResultMessage(message));
      }
    }
  }

  return messages;
}

export function projectMessagesSnapshot(
  entries: readonly EntryRecord[],
  options: ProjectMessagesOptions & { readonly timestamp?: number } = {},
): MessagesSnapshotEvent {
  const event: MessagesSnapshotEvent = {
    type: EventType.MESSAGES_SNAPSHOT,
    messages: projectEntriesToAguiMessages(entries, options),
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
