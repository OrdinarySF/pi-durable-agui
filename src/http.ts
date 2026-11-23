import { EventType } from "@ag-ui/core";

import { HttpStatusError, type PiDurableAguiController } from "./controller.js";
import { parseCursor } from "./eventLog.js";
import { extractReplayCursor, toSseResponse, type SseResponseOptions } from "./sse.js";

export type AguiFetchHandlerOptions = {
  /** Optional path prefix stripped before routing (e.g. `"/api/agui"`). */
  readonly basePath?: string;
  /** Default SSE options (retry interval, heartbeat interval, extra headers). */
  readonly sse?: Omit<SseResponseOptions, "onCancel">;
  /** Emit initial `MESSAGES_SNAPSHOT` at the start of `POST /run`. Default: false. */
  readonly emitSnapshotOnRun?: boolean;
};

function normalizePath(pathname: string, basePath: string | undefined): string {
  if (basePath === undefined || basePath === "" || basePath === "/") {
    return pathname;
  }
  const normalizedBase = basePath.endsWith("/") ? basePath.slice(0, -1) : basePath;
  if (pathname === normalizedBase) {
    return "/";
  }
  if (pathname.startsWith(`${normalizedBase}/`)) {
    return pathname.slice(normalizedBase.length);
  }
  return pathname;
}

function jsonError(status: number, message: string): Response {
  return Response.json({ error: message }, { status });
}

/**
 * Creates a framework-agnostic Web Fetch/Response handler implementing:
 * - `POST /run` — AG-UI `RunAgentInput` over SSE with `id:` cursors
 * - `POST /control` — durable controls (`prompt`, `steer`, `followUp`, `abort`, `answer`)
 * - `GET /events?threadId=&from=` — SSE replay & live attach (honors `Last-Event-ID`)
 * - `GET /snapshot?threadId=` — authoritative durable transcript + live state snapshot
 * - `GET /capabilities` — AG-UI 1.0 `AgentCapabilities`
 */
export function createAguiFetchHandler(
  controller: PiDurableAguiController,
  options: AguiFetchHandlerOptions = {},
): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url, "http://localhost");
    const path = normalizePath(url.pathname, options.basePath);
    const method = request.method.toUpperCase();

    try {
      if (method === "GET" && path === "/capabilities") {
        return Response.json(controller.getCapabilities());
      }

      if (method === "GET" && path === "/snapshot") {
        const threadId = url.searchParams.get("threadId")?.trim();
        if (!threadId) {
          return jsonError(400, "Missing required query parameter: threadId");
        }
        const snapshot = await controller.snapshot(threadId);
        return Response.json(snapshot);
      }

      if (method === "GET" && path === "/events") {
        const threadId = url.searchParams.get("threadId")?.trim();
        if (!threadId) {
          return jsonError(400, "Missing required query parameter: threadId");
        }
        const fromCursor = extractReplayCursor(request);
        if (fromCursor !== undefined) {
          parseCursor(fromCursor);
        }
        const stopOnTerminal = url.searchParams.get("stopOnTerminal") === "true";

        const abortController = new AbortController();
        request.signal.addEventListener("abort", () => abortController.abort(), { once: true });

        const stream = await controller.events(threadId, {
          ...(fromCursor !== undefined ? { fromCursor } : {}),
          signal: abortController.signal,
          stopOnTerminal,
        });

        return toSseResponse(stream, {
          ...(options.sse ?? {}),
          onCancel: () => abortController.abort(),
        });
      }

      if (method === "POST" && path === "/control") {
        const body: unknown = await request.json().catch(() => {
          throw new HttpStatusError(400, "Malformed JSON body");
        });
        const result = await controller.control(body);
        return Response.json(result);
      }

      if (method === "POST" && path === "/run") {
        const body: unknown = await request.json().catch(() => {
          throw new HttpStatusError(400, "Malformed JSON body");
        });
        const fromCursor = extractReplayCursor(request);
        if (fromCursor !== undefined) {
          parseCursor(fromCursor);
        }
        const requestIdHeader = request.headers.get("x-request-id")?.trim() || undefined;

        const abortController = new AbortController();
        request.signal.addEventListener("abort", () => abortController.abort(), { once: true });

        const result = await controller.run(body, {
          ...(requestIdHeader !== undefined ? { requestId: requestIdHeader } : {}),
          ...(fromCursor !== undefined ? { fromCursor } : {}),
          signal: abortController.signal,
          ...(options.emitSnapshotOnRun !== undefined
            ? { emitInitialSnapshot: options.emitSnapshotOnRun }
            : {}),
        });

        return toSseResponse(result.stream, {
          ...(options.sse ?? {}),
          onCancel: () => abortController.abort(),
        });
      }

      return jsonError(404, `Not found: ${method} ${path}`);
    } catch (error) {
      if (error instanceof HttpStatusError) {
        return jsonError(error.status, error.message);
      }
      if (error instanceof Error && error.message.startsWith("Invalid AG-UI event cursor")) {
        return jsonError(400, error.message);
      }
      const message = error instanceof Error ? error.message : String(error);
      if (method === "POST" && path === "/run") {
        async function* singleError() {
          yield {
            type: EventType.RUN_ERROR as const,
            message,
            code: "internal_error",
          };
        }
        return toSseResponse(singleError(), { status: 500, ...(options.sse ?? {}) });
      }
      return jsonError(500, message);
    }
  };
}
