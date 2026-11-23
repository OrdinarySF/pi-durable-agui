# pi-durable-agui

Projection, cursor replay, and Web Fetch/SSE adapter from [`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable) to the [AG-UI](https://docs.ag-ui.com/) protocol (`1.0`).

Pi Durable storage stays the single source of truth for conversation history, tool tasks, queued input (`pi.inbox`), compaction, sleep/signals, and crash recovery. Frontend clients speak standard AG-UI (`@ag-ui/client` `HttpAgent`, CopilotKit, or TanStack AI client) without importing Pi Durable or Chord types.

## Installation

```bash
pnpm add pi-durable-agui @earendil-works/pi-durable @earendil-works/pi-ai @earendil-works/chord
```

## Architecture

```text
Pi Durable Harness / Conversation
  ├── Conversation.watch() + ConversationView
  ├── pi.live / pi.inbox / pi.usage
  └── TaskGraph
        │
        ▼
PiDurableAguiProjector   (stable IDs, snapshot/compaction, RFC 6902 activity diffs, stripToSpec)
        │
        ▼
AguiEventLog             (persist-before-emit: DurableDocEventLog or MemoryEventLog)
        │
        ▼
PiDurableAguiController  (RunAgentInput, requestId idempotency, detached runs, control plane, HITL)
        │
        ▼
createAguiFetchHandler   (POST /run, POST /control, GET /events, GET /snapshot, GET /capabilities)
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

// Framework-agnostic Web Fetch handler (Node HTTP, Hono, Cloudflare Workers, Next.js Route Handlers)
export const handleRequest = createAguiFetchHandler(controller, {
  basePath: "/api/agui",
});
```

Connect from the official AG-UI client:

```ts
import { HttpAgent } from "@ag-ui/client";

const agent = new HttpAgent({
  url: "http://localhost:3000/api/agui/run",
  threadId: "thread-1",
});

agent.addMessage({ id: "u-1", role: "user", content: "Hello" });
const result = await agent.runAgent({ runId: "run-1" });
```

## HTTP Endpoints

`createAguiFetchHandler(controller, options)` serves five endpoints:

| Method & Path | Purpose |
| --- | --- |
| `POST /run` | Accepts AG-UI `RunAgentInput`, submits only the latest user message (or `resume` answers) with `requestId` idempotency, streams SSE events with `id:` cursors. |
| `POST /control` | Durable control actions: `prompt`, `steer`, `followUp`, `abort`, `answer` (approval resumes and Pi Durable signals). |
| `GET /events?threadId=&from=` | Replays persisted events strictly after `Last-Event-ID` or `?from=`, then follows live output. Re-attaches automatically after a process restart without re-running submissions. |
| `GET /snapshot?threadId=` | Returns authoritative AG-UI messages (post-compaction/reset), latest cursor, active run status, pending interrupts, `pi.live`, `pi.inbox`, and `pi.usage`. |
| `GET /capabilities` | Returns AG-UI `1.0` `AgentCapabilities`. |

## Low-Level Projector API

If you manage transport yourself, use `PiDurableAguiProjector` or `projectPiDurable` directly:

```ts
import { PiDurableAguiProjector, projectPiDurable } from "pi-durable-agui";

const projector = new PiDurableAguiProjector({
  threadId: "thread-1",
  runId: "run-1",
});

const events = projector.push({ kind: "view", view });
```

## Event Mapping

### Standard AG-UI Events

- **Transcript / Compaction / Reset**: `MESSAGES_SNAPSHOT` (re-emitted whenever a `pi.compaction` or `pi.reset` head marker rewrites active context)
- **Assistant text**: `TEXT_MESSAGE_START` → `TEXT_MESSAGE_CONTENT` → `TEXT_MESSAGE_END`
- **Thinking**: `REASONING_START` → `REASONING_MESSAGE_START` → `REASONING_MESSAGE_CONTENT` → `REASONING_MESSAGE_END` → `REASONING_END`
- **Tool calls**: `TOOL_CALL_START` → `TOOL_CALL_ARGS` → `TOOL_CALL_END` → `TOOL_CALL_RESULT`
- **Subagents**: `SUBAGENT_STARTED` / `SUBAGENT_FINISHED` / `SUBAGENT_ERROR` with `subagentRunId` attribution
- **Approvals / HITL**: `RUN_FINISHED` with `outcome: { type: "interrupt", interrupts }`, resumed via `RunAgentInput.resume` or `POST /control` `answer`
- **Terminal & Usage**: unique `RUN_FINISHED` (with inclusive AG-UI `TokenUsage[]`) or `RUN_ERROR`

### Pi Durable Extension Events

- **Activities (`ACTIVITY_SNAPSHOT` / `ACTIVITY_DELTA` with RFC 6902 patches)**:
  - `pi.tool_progress` (`pi.live.tools`)
  - `pi.nested_tool` (`pi.live.nestedTools`)
  - `pi.compaction` (`pi.live.compactions`)
  - `pi.task_graph` (`TaskGraph` live nodes, sleep deadlines, signal waits)
- **Custom events (`CUSTOM`)**:
  - `pi.generation.retry`
  - `pi.generation.deferred`
  - `pi.compaction.failed`
  - `pi.inbox.updated`
  - `pi.usage.updated`
  - `pi.task.sleeping`
  - `pi.background.status`

All outbound events pass through `stripToSpec()` so Pi Durable, Chord, or host-internal fields never leak onto the AG-UI wire.

## Development

```bash
pnpm install
pnpm run typecheck
pnpm run test
pnpm run build
```

## License

MIT
