# Changelog

## 0.1.0

- Initial release of `pi-durable-agui`.
- Core `PiDurableAguiProjector` and `projectPiDurable` with stable IDs, text, reasoning, streamed/committed tool calls, tool results, subagent attribution, compaction/reset snapshot projection, and unique terminal semantics.
- Strict AG-UI 1.0 `stripToSpec` sanitizer compatible with `@ag-ui/client` `enforceEvents` and `verifyEvents`.
- Durable-specific event projection for `pi.live` (tools, nested tools, retries, deferred polling, compactions), `pi.inbox`, `pi.usage`, and `TaskGraph` (sleep/signals/background tasks).
- Persist-before-emit `MemoryEventLog` and `DurableDocEventLog` with cursor replay (`Last-Event-ID` / `?from=`) and SSE framing.
- `PiDurableAguiController` and framework-agnostic `createAguiFetchHandler` supporting `POST /run`, `POST /control`, `GET /events`, `GET /snapshot`, `GET /capabilities`, detached runs, `requestId` idempotency, AG-UI interrupt/resume approvals, and process-restart recovery.
