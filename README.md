# pi-durable-agui

Coalescing-safe projection, bounded epoch-cursor replay, and Web Fetch/SSE adapter from [`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable) (`1.6.x`) to the [AG-UI](https://docs.ag-ui.com/) protocol (`1.0`).

Pi Durable storage remains the sole source of truth for conversation history, tool tasks, queued input (`pi.inbox`), compaction, `ContextEdit`s, `ToolPark` signals, and crash recovery. Frontend clients speak standard AG-UI (`@ag-ui/client` `HttpAgent`, CopilotKit, or TanStack AI client) without importing Pi Durable or Chord types.

## Core Design Invariants

1. **Zero per-token write amplification** — Ephemeral `pi.live` token deltas are served from a bounded in-memory ring with epoch-stamped cursors (`v1.<epoch>.<seq>`), never written back into Pi Durable's primary storage commit line. Same-epoch reconnects replay exact deltas; cross-epoch (process restart) or evicted slow cursors resync cleanly from `Conversation.context()`.
2. **Watch-coalescing-safe causal run boundaries** — Uses `Harness.observeConversation` (Session-line synchronous revisions), `ConversationTranscript` gap-filling for `ConversationWindow` eviction, and `Submission.wait()` (`settled.answer` ceiling) so 0ms runs never hang, queued `followUp` runs never bleed into an earlier run, and `afterRun` hooks do not stall AG-UI completion.
3. **Exact live ↔ snapshot ID conservation** — Assistant and reasoning messages use `msg-task-<taskId>` (from `live.run.taskId` while streaming and `entry.byTaskId` once committed), tool results use `msg-tool-<toolCallId>`, and user messages preserve client IDs via `agui.user` entries. `defaultApplyEvents(stream)` and `Conversation.context()` snapshots converge to identical messages and IDs.
4. **Native suspendable HITL (`ToolPark` + `ApprovalSignal`)** — `requestToolApproval()` parks tools via Pi Durable's native `{ sleep: { signals } }` rather than holding an in-memory Promise, consuming zero `TaskRecord.restarts` across process restarts. `RUN_FINISHED(outcome: "interrupt")` waits until the tool task is durably `sleeping`.
5. **Pull-based backpressure & strict AG-UI 1.0 wire sanitization** — `toSseResponse` uses Web Streams `pull()` with bounded per-subscriber queues (resyncing on overflow without dropping terminal events) and strips all non-spec fields via `stripToSpec()`.

## Installation

```bash
pnpm add pi-durable-agui @earendil-works/pi-durable @earendil-works/pi-ai @earendil-works/chord
```

## Quick Start

```ts
import {
  PiDurableAguiController,
  createAguiFetchHandler,
} from "pi-durable-agui";

const controller = new PiDurableAguiController({
  resolveThread: async (threadId) => {
    const { harness, conversation } = await openConversation(threadId);
    return { harness, conversation };
  },
});

export const handleRequest = createAguiFetchHandler(controller, {
  basePath: "/api/agui",
});
```

Connect with the official `@ag-ui/client` `HttpAgent`:

```ts
import { HttpAgent } from "@ag-ui/client";

const agent = new HttpAgent({
  url: "http://localhost:3000/api/agui/run",
  threadId: "thread-1",
});

agent.addMessage({ id: "u-1", role: "user", content: "Hello" });
const result = await agent.runAgent({ runId: "run-1" });
```

### Native Suspendable Approvals (`ToolPark`)

```ts
import { defineTool } from "@earendil-works/pi-durable";
import { requestToolApproval } from "pi-durable-agui";

const deployTool = defineTool({
  name: "deploy_prod",
  description: "Deploy to production",
  parameters: schema,
  replay: "safe",
  execute: async (args, api, context) => {
    const approval = await requestToolApproval(
      api,
      { toolName: "deploy_prod", input: args },
      context,
    );
    if ("sleep" in approval) {
      return approval; // Parks durably in Pi Durable until RunAgentInput.resume arrives
    }
    if (approval.decision === "declined") {
      return { output: [{ type: "text", text: "Declined" }], isError: true };
    }
    return runDeploy(args);
  },
});
```

## HTTP Endpoints

| Method & Path | Purpose |
| --- | --- |
| `POST /run` | Accepts AG-UI `RunAgentInput`, submits only the latest user message (or `resume` answers) with `requestId` idempotency, streams pull-based SSE with `id:` cursors. |
| `POST /control` | Durable control actions: `prompt`, `steer`, `followUp`, `abort`, `answer` (atomic approval decision + `ApprovalSignal`, or custom `SignalToken` delivery). |
| `GET /events?threadId=&from=` | Replays persisted/buffered events strictly after `Last-Event-ID` or `?from=`, resyncing via `MESSAGES_SNAPSHOT` on cross-epoch restart or eviction. |
| `GET /snapshot?threadId=` | Returns authoritative AG-UI messages from `Conversation.context()`, latest cursor, active run metadata, pending interrupts, `pi.live`, `pi.inbox`, and `pi.usage`. |
| `GET /capabilities` | Returns AG-UI `1.0` `AgentCapabilities`. |

## Event Mapping

- **Standard AG-UI 1.0**: `RUN_STARTED`, `TEXT_MESSAGE_*`, `REASONING_*`, `TOOL_CALL_*`, `TOOL_CALL_RESULT`, `MESSAGES_SNAPSHOT`, `SUBAGENT_*`, `RUN_FINISHED` (with inclusive `TokenUsage[]` and `success` / `interrupt` / `cancelled` outcomes), `RUN_ERROR`.
- **Activities (`ACTIVITY_SNAPSHOT` / `ACTIVITY_DELTA` with RFC 6902 patches)**: `pi.tool_progress`, `pi.nested_tool`, `pi.compaction`, `pi.task_graph`.
- **Custom events (`CUSTOM`)**: `pi.generation.retry`, `pi.generation.deferred`, `pi.compaction.failed`, `pi.inbox.updated`, `pi.usage.updated`, `pi.task.sleeping`, `pi.background.status`.

## Verification

```bash
pnpm install
pnpm run typecheck
pnpm run test
pnpm run build
```

The test suite verifies the adapter against five independent oracles: official `@ag-ui/client` `enforceEvents` / `verifyEvents` / `defaultApplyEvents` / `HttpAgent` (zero warnings), `defaultApplyEvents(Stream) ≡ Conversation.context()` bisimulation, three-way differential (`Normal ≡ Disconnect/Reconnect ≡ Crash/Restart` with `min: 2, max: 3` window overflow), 100-run `fast-check` property-based state-machine fuzzing, and quantitative zero-write-amplification / slow-consumer backpressure / zero-handle-leak checks.

## License

MIT
