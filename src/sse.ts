import { EventType, type Event } from "@ag-ui/core";

import type { StoredAguiEvent } from "./eventLog.js";
import { stripToSpec, type StripToSpecOptions } from "./spec.js";

export const SSE_HEADERS: Readonly<Record<string, string>> = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-cache, no-transform",
  connection: "keep-alive",
};

const textEncoder = new TextEncoder();

export type FormatSseOptions = {
  readonly id?: string;
  readonly retryMs?: number;
  readonly stripOptions?: StripToSpecOptions;
};

/** Formats a single AG-UI event as an SSE frame after stripping any non-spec fields. */
export function formatSseEvent(event: Event, options: FormatSseOptions = {}): string {
  const clean = stripToSpec(event, options.stripOptions);
  let frame = "";
  if (options.id !== undefined && options.id.length > 0) {
    frame += `id: ${options.id}\n`;
  }
  if (options.retryMs !== undefined) {
    frame += `retry: ${options.retryMs}\n`;
  }
  frame += `data: ${JSON.stringify(clean)}\n\n`;
  return frame;
}

export function encodeSseEvent(event: Event, options: FormatSseOptions = {}): Uint8Array {
  return textEncoder.encode(formatSseEvent(event, options));
}

export function encodeSseComment(comment: string): Uint8Array {
  return textEncoder.encode(`: ${comment}\n\n`);
}

/** Reads the replay cursor from `Last-Event-ID` header first, falling back to `?from=`. */
export function extractReplayCursor(request: Request): string | undefined {
  const header = request.headers.get("last-event-id");
  if (header !== null && header.trim().length > 0) {
    return header.trim();
  }
  const url = new URL(request.url, "http://localhost");
  const query = url.searchParams.get("from");
  if (query !== null && query.trim().length > 0) {
    return query.trim();
  }
  return undefined;
}

function isStoredAguiEvent(item: Event | StoredAguiEvent): item is StoredAguiEvent {
  return (
    typeof item === "object" &&
    item !== null &&
    "cursor" in item &&
    "event" in item &&
    typeof (item as StoredAguiEvent).cursor === "string"
  );
}

export type SseResponseOptions = {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly retryMs?: number;
  readonly heartbeatMs?: number;
  readonly stripOptions?: StripToSpecOptions;
  /**
   * Called when the HTTP client disconnects/cancels the stream. Does NOT abort the underlying
   * durable run; the caller may use this to close only the SSE subscription.
   */
  readonly onCancel?: () => void;
};

/**
 * Encodes an `AsyncIterable` of AG-UI `Event` or `StoredAguiEvent` values into a Web Fetch
 * `Response` with `text/event-stream` framing, `id:` cursors, and strict spec stripping.
 */
export function toSseResponse(
  source: AsyncIterable<Event | StoredAguiEvent>,
  options: SseResponseOptions = {},
): Response {
  let cancelled = false;
  let iterator: AsyncIterator<Event | StoredAguiEvent> | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;

  const stopHeartbeat = (): void => {
    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  };

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (options.heartbeatMs !== undefined && options.heartbeatMs > 0) {
        heartbeatTimer = setInterval(() => {
          if (!cancelled) {
            try {
              controller.enqueue(encodeSseComment("keep-alive"));
            } catch {
              stopHeartbeat();
            }
          }
        }, options.heartbeatMs);
        if (typeof heartbeatTimer.unref === "function") {
          heartbeatTimer.unref();
        }
      }

      void (async () => {
        try {
          iterator = source[Symbol.asyncIterator]();
          let sentRetry = false;
          while (!cancelled) {
            const next = await iterator.next();
            if (next.done || cancelled) {
              break;
            }
            const item = next.value;
            const event = isStoredAguiEvent(item) ? item.event : item;
            const id = isStoredAguiEvent(item) ? item.cursor : undefined;
            const retryMs = !sentRetry ? options.retryMs : undefined;
            sentRetry = true;
            controller.enqueue(
              encodeSseEvent(event, {
                ...(id !== undefined ? { id } : {}),
                ...(retryMs !== undefined ? { retryMs } : {}),
                ...(options.stripOptions !== undefined ? { stripOptions: options.stripOptions } : {}),
              }),
            );
          }
        } catch (error) {
          if (!cancelled) {
            const message = error instanceof Error ? error.message : String(error);
            controller.enqueue(
              encodeSseEvent(
                {
                  type: EventType.RUN_ERROR,
                  message,
                  code: "stream_error",
                },
                {
                  ...(options.stripOptions !== undefined ? { stripOptions: options.stripOptions } : {}),
                },
              ),
            );
          }
        } finally {
          stopHeartbeat();
          if (!cancelled) {
            try {
              controller.close();
            } catch {
              // Stream already closed or errored by consumer cancel.
            }
          }
        }
      })();
    },
    cancel() {
      cancelled = true;
      stopHeartbeat();
      options.onCancel?.();
      void iterator?.return?.();
    },
  });

  return new Response(body, {
    status: options.status ?? 200,
    headers: {
      ...SSE_HEADERS,
      ...(options.headers ?? {}),
    },
  });
}

export type ParsedSseFrame = {
  readonly id?: string;
  readonly event: Event;
};

/** Parses an SSE text payload (or chunk sequence) into `{ id, event }` frames. */
export function parseSseFrames(payload: string): ParsedSseFrame[] {
  const frames: ParsedSseFrame[] = [];
  const blocks = payload.split(/\r?\n\r?\n/);

  for (const block of blocks) {
    if (block.trim().length === 0) {
      continue;
    }
    let id: string | undefined;
    const dataLines: string[] = [];

    for (const rawLine of block.split(/\r?\n/)) {
      if (rawLine.startsWith(":")) {
        continue;
      }
      if (rawLine.startsWith("id:")) {
        id = rawLine.slice(3).trim();
      } else if (rawLine.startsWith("data:")) {
        dataLines.push(rawLine.slice(5).trimStart());
      }
    }

    if (dataLines.length === 0) {
      continue;
    }
    const parsed = JSON.parse(dataLines.join("\n")) as Event;
    frames.push({
      ...(id !== undefined ? { id } : {}),
      event: parsed,
    });
  }

  return frames;
}
