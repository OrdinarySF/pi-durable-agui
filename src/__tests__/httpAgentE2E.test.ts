import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { buildResumeArray, HttpAgent, type Interrupt } from "@ag-ui/client";
import { describe, expect, it, vi } from "vitest";

import { PiDurableAguiController } from "../controller.js";
import { parseCursor } from "../eventLog.js";
import { createAguiFetchHandler } from "../http.js";
import { createTestDurableRuntime } from "./testHarness.js";

async function startNodeServer(
  handler: (request: Request) => Promise<Response>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const origin = `http://${req.headers.host ?? "127.0.0.1"}`;
    const fullUrl = new URL(req.url ?? "/", origin);
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (Array.isArray(value)) {
        for (const item of value) {
          headers.append(key, item);
        }
      } else if (value !== undefined) {
        headers.set(key, value);
      }
    }

    const chunks: Buffer[] = [];
    if (req.method !== "GET" && req.method !== "HEAD") {
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
    }

    const abortController = new AbortController();
    req.on("close", () => abortController.abort());

    const webRequest = new Request(fullUrl, {
      method: req.method ?? "GET",
      headers,
      signal: abortController.signal,
      ...(chunks.length > 0 ? { body: Buffer.concat(chunks) } : {}),
    });

    const webResponse = await handler(webRequest);
    res.statusCode = webResponse.status;
    webResponse.headers.forEach((value, key) => {
      res.setHeader(key, value);
    });

    if (webResponse.body === null) {
      res.end();
      return;
    }

    const reader = webResponse.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        res.write(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
      res.end();
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe("Official @ag-ui/client HttpAgent E2E wire validation", () => {
  it("completes text, reasoning, and tool-call turns through HttpAgent with zero spec warnings", async () => {
    const runtime = createTestDurableRuntime();
    const controller = new PiDurableAguiController({ resolveThread: runtime.resolveThread });
    const handler = createAguiFetchHandler(controller);
    const server = await startNodeServer(handler);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      // Verify /capabilities returns valid AG-UI 1.0 capabilities
      const capRes = await fetch(`${server.url}/capabilities`);
      expect(capRes.status).toBe(200);
      const capabilities = (await capRes.json()) as Record<string, unknown>;
      expect(capabilities["transport"]).toEqual({ streaming: true, resumable: true });

      // 1) Plain text turn via official HttpAgent
      const agent = new HttpAgent({
        url: `${server.url}/run`,
        threadId: "e2e-thread-1",
      });
      agent.addMessage({ id: "u-1", role: "user", content: "hello ag-ui" });

      const textRun = await agent.runAgent({ runId: "e2e-run-1" });
      expect(textRun.newMessages.some((m) => m.role === "assistant" && m.content === "Echo: hello ag-ui")).toBe(
        true,
      );

      // 2) Reasoning + text turn via official HttpAgent
      agent.addMessage({ id: "u-2", role: "user", content: "[think] deeply" });
      const thinkRun = await agent.runAgent({ runId: "e2e-run-2" });
      expect(
        thinkRun.newMessages.some(
          (m) => m.role === "reasoning" && m.content === "Let me analyze this.",
        ),
      ).toBe(true);
      expect(
        thinkRun.newMessages.some(
          (m) => m.role === "assistant" && m.content === "Here is the answer.",
        ),
      ).toBe(true);

      // 3) Tool call + tool result + final assistant message via official HttpAgent
      const toolAgent = new HttpAgent({
        url: `${server.url}/run`,
        threadId: "e2e-thread-2",
      });
      toolAgent.addMessage({ id: "u-3", role: "user", content: "[tool] calculate" });
      const toolRun = await toolAgent.runAgent({ runId: "e2e-run-3" });

      expect(
        toolRun.newMessages.some(
          (m) => m.role === "tool" && m.toolCallId === "tc-calc-1" && m.content === "42",
        ),
      ).toBe(true);
      expect(
        toolRun.newMessages.some(
          (m) => m.role === "assistant" && m.content === "Tool finished with: 42",
        ),
      ).toBe(true);

      // Verify /snapshot reflects authoritative Pi Durable history
      const snapRes = await fetch(`${server.url}/snapshot?threadId=e2e-thread-2`);
      expect(snapRes.status).toBe(200);
      const snapshot = (await snapRes.json()) as {
        threadId: string;
        cursor: string;
        messages: Array<{ role: string; content?: string }>;
      };
      expect(snapshot.threadId).toBe("e2e-thread-2");
      expect(parseCursor(snapshot.cursor)).toBeGreaterThan(0);
      expect(
        snapshot.messages.some(
          (m) => m.role === "assistant" && m.content === "Tool finished with: 42",
        ),
      ).toBe(true);

      // Zero @ag-ui/client enforce/compat/verify warnings across all runs!
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
      await server.close();
      await controller.close();
      await runtime.close();
    }
  });

  it("handles AG-UI 1.0 interrupt and resume end-to-end through official HttpAgent", async () => {
    const runtime = createTestDurableRuntime();
    const controller = new PiDurableAguiController({ resolveThread: runtime.resolveThread });
    const handler = createAguiFetchHandler(controller);
    const server = await startNodeServer(handler);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const agent = new HttpAgent({
        url: `${server.url}/run`,
        threadId: "e2e-thread-hitl",
      });
      agent.addMessage({ id: "u-hitl", role: "user", content: "[approve] ship container" });

      let capturedInterrupts: Interrupt[] = [];
      await agent.runAgent(
        { runId: "e2e-hitl-1" },
        {
          onRunFinishedEvent: (params) => {
            if (params.outcome === "interrupt") {
              capturedInterrupts = params.interrupts;
            }
          },
        },
      );

      expect(capturedInterrupts).toHaveLength(1);
      const interruptId = capturedInterrupts[0]!.id;

      const resume = buildResumeArray(capturedInterrupts, {
        [interruptId]: { status: "resolved", payload: { approved: true } },
      });

      const resumed = await agent.runAgent({ runId: "e2e-hitl-2", resume });
      expect(
        resumed.newMessages.some(
          (m) => m.role === "tool" && m.content === "Approved action on prod-db",
        ),
      ).toBe(true);
      expect(
        resumed.newMessages.some(
          (m) => m.role === "assistant" && m.content === "Tool finished with: Approved action on prod-db",
        ),
      ).toBe(true);
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
      await server.close();
      await controller.close();
      await runtime.close();
    }
  });
});
