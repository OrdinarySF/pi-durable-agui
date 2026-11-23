import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createAssistantMessageEventStream,
  createModels,
  createProvider,
  defaultProviderAuthContext,
  InMemoryCredentialStore,
  type AssistantMessage,
  type Model,
  type Models,
  type Provider,
  type TranscriptContext,
  type Usage,
} from "@earendil-works/pi-ai";
import {
  createRegistry,
  defineExtension,
  defineSignal,
  defineTool,
  Harness,
  MemoryStorage,
  type CompactionSettings,
  type Storage,
} from "@earendil-works/pi-durable";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import { num, obj, str } from "@earendil-works/pi-schema";

import { ApprovalsDoc, type ApprovalDecision } from "../approvals.js";
import type { DurableConversationHandle } from "../eventLog.js";

export const TEST_PROVIDER = "test-stub";
export const TEST_MODEL_ID = "stub-model";
export const TEST_API = "test-stub-api";

export const ContinueSignal = defineSignal({
  name: "test.continue",
  version: 1,
  schema: obj({ note: str() }),
});

const USAGE: Usage = {
  input: 12,
  output: 8,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 20,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function lastUserPrompt(context: TranscriptContext): string {
  for (let i = context.messages.length - 1; i >= 0; i -= 1) {
    const msg = context.messages[i];
    if (msg?.role !== "user") {
      continue;
    }
    if (typeof msg.content === "string") {
      return msg.content;
    }
    return msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(" ");
  }
  return "";
}

export type StubBehavior = {
  readonly tokenGapMs?: number;
  readonly onRequest?: (context: TranscriptContext) => void;
  readonly slowGate?: () => Promise<void>;
};

export function createStubModels(behavior: StubBehavior = {}): Models {
  const gapMs = behavior.tokenGapMs ?? 2;

  const streamFn = (model: Model<string>, context: TranscriptContext, options?: { signal?: AbortSignal }) => {
    behavior.onRequest?.(context);
    const stream = createAssistantMessageEventStream();
    const partial: AssistantMessage = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: USAGE,
      stopReason: "pending",
      timestamp: Date.now(),
    };

    void (async () => {
      const prompt = lastUserPrompt(context);
      const lastMsg = context.messages.at(-1);
      stream.push({ type: "start", partial });

      // Compaction summarization prompt detection
      if (prompt.includes("Summarize") || prompt.includes("summary") || prompt.includes("compaction")) {
        const summaryText = "Compacted summary of earlier conversation.";
        partial.content.push({ type: "text", text: summaryText });
        stream.push({ type: "text_start", contentIndex: 0, partial });
        stream.push({ type: "text_delta", contentIndex: 0, delta: summaryText, partial });
        stream.push({ type: "text_end", contentIndex: 0, content: summaryText, partial });
        partial.stopReason = "stop";
        stream.push({ type: "done", reason: "stop", message: partial });
        stream.end(partial);
        return;
      }

      if (prompt.includes("[error]")) {
        partial.stopReason = "error";
        partial.errorMessage = "Simulated provider failure";
        stream.push({ type: "error", reason: "error", error: partial });
        stream.end(partial);
        return;
      }

      if (prompt.includes("[slow]") && behavior.slowGate !== undefined) {
        partial.content.push({ type: "text", text: "Starting " });
        stream.push({ type: "text_start", contentIndex: 0, partial });
        stream.push({ type: "text_delta", contentIndex: 0, delta: "Starting ", partial });

        await Promise.race([
          behavior.slowGate(),
          new Promise<void>((resolve) => {
            if (options?.signal?.aborted) {
              resolve();
              return;
            }
            options?.signal?.addEventListener("abort", () => resolve(), { once: true });
          }),
        ]);

        if (options?.signal?.aborted) {
          partial.stopReason = "aborted";
          partial.errorMessage = "Aborted";
          stream.push({ type: "error", reason: "aborted", error: partial });
          stream.end(partial);
          return;
        }

        const block = partial.content[0];
        if (block?.type === "text") {
          block.text += "and finished.";
        }
        stream.push({ type: "text_delta", contentIndex: 0, delta: "and finished.", partial });
        stream.push({ type: "text_end", contentIndex: 0, content: "Starting and finished.", partial });
        partial.stopReason = "stop";
        stream.push({ type: "done", reason: "stop", message: partial });
        stream.end(partial);
        return;
      }

      if (lastMsg?.role === "toolResult") {
        const resultText = lastMsg.content
          .flatMap((b) => (b.type === "text" ? [b.text] : []))
          .join(" ");
        const reply = `Tool finished with: ${resultText}`;
        partial.content.push({ type: "text", text: "" });
        stream.push({ type: "text_start", contentIndex: 0, partial });
        const mid = Math.floor(reply.length / 2);
        const chunks = [reply.slice(0, mid), reply.slice(mid)];
        for (const chunk of chunks) {
          await sleep(gapMs);
          const block = partial.content[0];
          if (block?.type === "text") {
            block.text += chunk;
          }
          stream.push({ type: "text_delta", contentIndex: 0, delta: chunk, partial });
        }
        stream.push({ type: "text_end", contentIndex: 0, content: reply, partial });
        partial.stopReason = "stop";
        stream.push({ type: "done", reason: "stop", message: partial });
        stream.end(partial);
        return;
      }

      if (prompt.includes("[tool]")) {
        const toolCall = {
          type: "toolCall" as const,
          id: "tc-calc-1",
          name: "add_numbers",
          arguments: { a: 20, b: 22 },
        };
        partial.content.push({ ...toolCall, arguments: {} });
        stream.push({ type: "toolcall_start", contentIndex: 0, partial });
        await sleep(gapMs);
        stream.push({
          type: "toolcall_delta",
          contentIndex: 0,
          delta: JSON.stringify(toolCall.arguments),
          partial,
        });
        partial.content[0] = toolCall;
        stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial });
        partial.stopReason = "toolUse";
        stream.push({ type: "done", reason: "toolUse", message: partial });
        stream.end(partial);
        return;
      }

      if (prompt.includes("[approve]")) {
        const toolCall = {
          type: "toolCall" as const,
          id: "tc-approve-1",
          name: "gated_action",
          arguments: { target: "prod-db" },
        };
        partial.content.push({ ...toolCall, arguments: {} });
        stream.push({ type: "toolcall_start", contentIndex: 0, partial });
        stream.push({
          type: "toolcall_delta",
          contentIndex: 0,
          delta: JSON.stringify(toolCall.arguments),
          partial,
        });
        partial.content[0] = toolCall;
        stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial });
        partial.stopReason = "toolUse";
        stream.push({ type: "done", reason: "toolUse", message: partial });
        stream.end(partial);
        return;
      }

      if (prompt.includes("[park]")) {
        const toolCall = {
          type: "toolCall" as const,
          id: "tc-park-1",
          name: "park_for_signal",
          arguments: { signalKey: "resume-key" },
        };
        partial.content.push({ ...toolCall, arguments: {} });
        stream.push({ type: "toolcall_start", contentIndex: 0, partial });
        stream.push({
          type: "toolcall_delta",
          contentIndex: 0,
          delta: JSON.stringify(toolCall.arguments),
          partial,
        });
        partial.content[0] = toolCall;
        stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial });
        partial.stopReason = "toolUse";
        stream.push({ type: "done", reason: "toolUse", message: partial });
        stream.end(partial);
        return;
      }

      if (prompt.includes("[think]")) {
        partial.content.push({ type: "thinking", thinking: "" });
        stream.push({ type: "thinking_start", contentIndex: 0, partial });
        for (const chunk of ["Let me ", "analyze this."]) {
          await sleep(gapMs);
          const block = partial.content[0];
          if (block?.type === "thinking") {
            block.thinking += chunk;
          }
          stream.push({ type: "thinking_delta", contentIndex: 0, delta: chunk, partial });
        }
        stream.push({
          type: "thinking_end",
          contentIndex: 0,
          content: "Let me analyze this.",
          partial,
        });

        partial.content.push({ type: "text", text: "" });
        stream.push({ type: "text_start", contentIndex: 1, partial });
        for (const chunk of ["Here is ", "the answer."]) {
          await sleep(gapMs);
          const block = partial.content[1];
          if (block?.type === "text") {
            block.text += chunk;
          }
          stream.push({ type: "text_delta", contentIndex: 1, delta: chunk, partial });
        }
        stream.push({
          type: "text_end",
          contentIndex: 1,
          content: "Here is the answer.",
          partial,
        });
        partial.stopReason = "stop";
        stream.push({ type: "done", reason: "stop", message: partial });
        stream.end(partial);
        return;
      }

      // Default: echo prompt cleanly across two deltas
      const reply = `Echo: ${prompt}`;
      partial.content.push({ type: "text", text: "" });
      stream.push({ type: "text_start", contentIndex: 0, partial });
      const parts = [reply.slice(0, 6), reply.slice(6)];
      for (const chunk of parts) {
        await sleep(gapMs);
        const block = partial.content[0];
        if (block?.type === "text") {
          block.text += chunk;
        }
        stream.push({ type: "text_delta", contentIndex: 0, delta: chunk, partial });
      }
      stream.push({ type: "text_end", contentIndex: 0, content: reply, partial });
      partial.stopReason = "stop";
      stream.push({ type: "done", reason: "stop", message: partial });
      stream.end(partial);
    })();

    return stream;
  };

  const provider: Provider = createProvider({
    id: TEST_PROVIDER,
    auth: {
      apiKey: { name: "none", resolve: () => Promise.resolve({ auth: {}, source: "test" }) },
    },
    models: [
      {
        id: TEST_MODEL_ID,
        name: TEST_MODEL_ID,
        api: TEST_API,
        provider: TEST_PROVIDER,
        baseUrl: "http://stub.invalid",
        reasoning: true,
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 16_000,
      },
    ],
    api: {
      stream: streamFn,
      streamSimple: streamFn,
    },
  });

  const models = createModels({
    credentials: new InMemoryCredentialStore(),
    authContext: defaultProviderAuthContext(),
  });
  models.setProvider(provider);
  return models;
}

export function createTestRegistry(hooks?: { readonly onToolRun?: (name: string) => void }) {
  const registry = createRegistry();

  const addNumbers = defineTool({
    name: "add_numbers",
    description: "Adds two numbers",
    parameters: obj({ a: num(), b: num() }),
    replay: "safe",
    execute: async ({ a, b }, api) => {
      hooks?.onToolRun?.("add_numbers");
      api.output(`computing ${a}+${b}`);
      await sleep(5);
      return {
        output: [{ type: "text", text: String(a + b) }],
      };
    },
  });

  const gatedAction = defineTool({
    name: "gated_action",
    description: "Mutating action requiring human approval",
    parameters: obj({ target: str() }),
    replay: "safe",
    executionMode: "sequential",
    execute: async (args, api, context) => {
      await api.commit(async (tx) => {
        const doc = await tx.doc(ApprovalsDoc, api.conversationId);
        doc.calls[api.callId] ??= {
          toolName: "gated_action",
          input: args,
          decision: null,
        };
      }, context);

      const watch = await api.watchDoc(ApprovalsDoc, api.conversationId, context);
      if (watch === undefined) {
        throw new Error("Missing ApprovalsDoc");
      }

      const decision = await new Promise<ApprovalDecision>((resolve, reject) => {
        const current = watch.value.calls[api.callId]?.decision;
        if (current) {
          resolve(current);
          return;
        }
        context.abortSignal?.addEventListener(
          "abort",
          () => reject(new Error("Approval wait aborted")),
          { once: true },
        );
        watch.start(async (call) => {
          if (call.kind !== "value") {
            reject(new Error(String(call.error)));
            return;
          }
          const next = call.value.calls[api.callId]?.decision;
          if (next) {
            resolve(next);
          }
        });
      }).finally(() => watch.stop());

      if (decision === "declined") {
        return { output: [{ type: "text", text: "Declined by user" }], isError: true };
      }
      return { output: [{ type: "text", text: `Approved action on ${args.target}` }] };
    },
  });

  const parkForSignal = defineTool({
    name: "park_for_signal",
    description: "Parks durably waiting on ContinueSignal",
    parameters: obj({ signalKey: str() }),
    replay: "safe",
    execute: async (args, api, context) => {
      const existing = await api.readSignal(ContinueSignal, args.signalKey, context);
      if (existing !== undefined && !("expired" in existing)) {
        return {
          output: [{ type: "text", text: `Resumed with note: ${existing.value.note}` }],
        };
      }
      return {
        sleep: {
          checkpoint: { waiting: true },
          signals: [ContinueSignal.key(args.signalKey)],
        },
      };
    },
  });

  registry.install(
    defineExtension({
      name: "test-tools",
      tools: [addNumbers, gatedAction, parkForSignal],
    }),
  );

  return registry;
}

export type TestDurableRuntime = {
  readonly resolveThread: (threadId: string) => Promise<DurableConversationHandle>;
  readonly close: () => Promise<void>;
};

export function createTestDurableRuntime(options: {
  readonly behavior?: StubBehavior;
  readonly storageDir?: string;
  readonly onToolRun?: (name: string) => void;
  readonly compaction?: CompactionSettings;
} = {}): TestDurableRuntime {
  const models = createStubModels(options.behavior);
  const threads = new Map<string, Promise<DurableConversationHandle>>();

  const openStorage = async (threadId: string): Promise<Storage> => {
    if (options.storageDir === undefined) {
      return new MemoryStorage();
    }
    const dir = join(options.storageDir, encodeURIComponent(threadId));
    mkdirSync(dir, { recursive: true });
    return openNodeJsonlStorage(dir, BACKGROUND_CONTEXT);
  };

  const openThread = async (threadId: string): Promise<DurableConversationHandle> => {
    const registry = createTestRegistry({
      ...(options.onToolRun !== undefined ? { onToolRun: options.onToolRun } : {}),
    });
    const harness = await Harness.open(
      await openStorage(threadId),
      {
        models,
        registry,
        settings: {
          progress: { partialIntervalMs: 0, outputIntervalMs: 0 },
          toolExecution: "sequential",
          ...(options.compaction !== undefined ? { compaction: options.compaction } : {}),
        },
      },
      BACKGROUND_CONTEXT,
    );
    const conversation = await harness.root(BACKGROUND_CONTEXT, {
      agent: {
        model: { provider: TEST_PROVIDER, modelId: TEST_MODEL_ID },
        thinkingLevel: "low",
      },
    });
    harness.resume();
    return { harness, conversation };
  };

  return {
    resolveThread: (threadId: string) => {
      let existing = threads.get(threadId);
      if (existing === undefined) {
        existing = openThread(threadId);
        threads.set(threadId, existing);
      }
      return existing;
    },
    close: async () => {
      await Promise.allSettled(
        [...threads.values()].map(async (p) => {
          const handle = await p;
          await handle.harness.close(BACKGROUND_CONTEXT);
        }),
      );
      threads.clear();
    },
  };
}
