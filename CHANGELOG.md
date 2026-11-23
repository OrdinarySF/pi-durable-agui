# Changelog

## 0.1.0

- Initial implementation of `pi-durable-agui` targeting `@earendil-works/pi-durable@1.6.0` and AG-UI `1.0`.
- `PiDurableAguiProjector` and `projectPiDurable` with live ↔ snapshot ID conservation (`msg-task-<taskId>`, `msg-tool-<toolCallId>`, `agui.user`), authoritative `ContextView` projection (`head`, `ContextEdit`s, excluded stop reasons), RFC 6902 activity diffs, subagent attribution, and strict `stripToSpec` sanitization.
- Zero-write-amplification bounded `MemoryEventLog` with epoch-stamped cursors (`v1.<epoch>.<seq>`), automatic cross-epoch / eviction snapshot resync, and pull-based Web Streams SSE backpressure.
- Coalescing-safe `PiDurableAguiController` built on `Harness.observeConversation`, `ConversationTranscript` gap-filling, and causal `Submission.wait()` run boundaries.
- Native suspendable HITL approvals via `ToolPark` + `ApprovalSignal` (`requestToolApproval`) with atomic `tx.doc` + `tx.signal` resolution and zero `TaskRecord.restarts` across restarts.
- Framework-agnostic Web Fetch handler (`POST /run`, `POST /control`, `GET /events`, `GET /snapshot`, `GET /capabilities`).
