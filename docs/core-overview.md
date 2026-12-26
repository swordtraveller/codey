# Codey Core

`createCodeyKernel` composes a run-scoped Agent Runtime, bounded Task Scheduler, ordered event bus, shared Artifact Registry and Agent Orchestrator. `runAgentLoop` drives one round for either the root scope or a child scope. Both are exported from `src/core/index.ts` and work in Node without Electron.

## Runtime contracts

The current runtime invariants, enforcement map and explicit non-goals are documented in [`core-runtime-invariants.md`](core-runtime-invariants.md).

## Execution boundary

Core admits logical model requests against the scope and round budgets. It snapshots available tools for each request, asks the context and model ports for a response, and either returns text or dispatches tools in order. It rejects oversized batches as a unit, forbids tool execution on the last request, and never executes truncated output. Newly unlocked tools become available on the next request only.

The host supplies four ports in `execution/agent-engine.ts`:

- `ContextPort` builds the prompt from host history and records assistant batches and paired tool results. The desktop adapter keeps local compression, context metrics and the final-request warning here.
- `ModelPort` returns text, calls and an optional incomplete flag. The desktop adapter handles streaming, provider retries, failover, attempt charges and token reservations inside a logical request.
- `ToolPort` supplies definitions, names, execution and optional journal callbacks. The adapter owns specific tool implementations, approvals, child report paging and progress cards. Tool failures can be reported to the model; journal failures stop the round.
- `CheckpointPort` saves state before each request, before dispatching an accepted batch and after each completed tool. A failed checkpoint stops execution without retrying side effects.

Pass the kernel's `root` or the scope supplied by `AgentExecutionPort` for shared budgets and permission checks. The desktop's legacy unscoped path has only local limits. Ports must honor `step.signal` and drain required writes before returning. The engine pairs outstanding calls on interruption, returns completed or incomplete text to the caller, and throws on terminal failure. The caller records the final reply and owns scope termination: the desktop run owner for the root, the orchestrator for each child.

`src/main/agent.ts` adapts both root and child `develop()` calls to this loop, and `src/main/parallel-agents.ts` supplies the outer `AgentExecutionPort` to the orchestrator, mapping child results to reports and artifacts. Both desktop adapters consume Core through `src/core/index.ts`; Core stays independent of desktop adapters.

## Integration and compatibility guard

`src/core/index.ts` is the host-neutral public entrypoint. Desktop wiring stays in `src/main/agent.ts` and `src/main/parallel-agents.ts`; Core must not import Electron or the desktop main/renderer layers. `tests/core-boundary.test.ts` guards this boundary and the public kernel/engine exports.

Older settings may omit custom Agent profiles. Loading defaults that field to an empty list; malformed profile lists are repaired, and bindings to removed model targets are cleared while preserving the profile. Repairs are persisted during migration, including model-free settings. The compatibility contract is covered by `tests/agent-profile-config.test.ts`, including the pre-layer single-model format.

## Verification

Run `pnpm test tests/agent-engine.test.ts tests/core-kernel.test.ts` for headless coverage. The execution test runs a root and two children with simulated model and tool ports, registers both reports, and uses the last shared request for synthesis. `tests/task-run-agent.test.ts` and `tests/parallel-agents.test.ts` exercise the desktop adapters.
