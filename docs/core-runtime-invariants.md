# Agent Runtime Axioms

This document records the invariants currently enforced by the host-neutral Codey Core runtime. “Axiom” here means a contract the implementation and tests must preserve; it does not claim OS-level isolation or durable crash recovery.

## 1. Run and lifecycle

- Every scope belongs to one run and has one parent at most. Children can only be created by a live parent within the remaining depth and shared child-creation budget.
- A scope has one terminal transition. The first terminal state wins; later `finish`/`cancel` calls cannot revive or overwrite it.
- Terminating a scope seals its running descendants before abort listeners run, then aborts the sealed subtree. Terminating one child does not terminate its siblings.
- A child deadline is bounded by its parent's deadline. Expired scopes reject new work synchronously, even if the timer callback was delayed.

## 2. Shared resource accounting

- Request, provider-attempt, tool-call, child-creation and (when enabled) token budgets are run-scoped and shared across root and descendants; child completion does not refund a child slot or replenish another budget.
- Valid admissions are synchronous and charged before the corresponding operation. Request, attempt, tool-call or non-audit token exhaustion fails closed and terminates the requesting scope. Audit-only token reservation failure does not terminate it. Child-creation or depth exhaustion rejects the spawn but leaves the parent running; these are admission ceilings, not scope transitions.
- Token reservations debit input plus the allowed output before a provider call. A reservation can settle once. Valid reported usage reconciles the debit; absent/invalid usage retains the reservation. Provider overages are not hidden from later admissions.

## 3. Capability monotonicity

- A scope may use only registered tools allowed by its runtime grant. The root may be configured to allow all tools in the host registry; child grants are always explicit.
- Child tool grants are the intersection of tools requested by the host, the parent's grants, and the run's delegable-tool policy. Delegation never widens authority.
- Tool charging verifies both registration and scope permission before dispatch.

## 4. Round and side-effect boundaries

- A round admits model requests against both the run-wide and per-round limits. The final admitted request is text-only: tool calls are rejected, not dispatched.
- A tool-call batch over the configured per-request limit is rejected atomically; no member of that batch runs.
- Tool capabilities are snapshotted for a request. A capability change during dispatch cannot authorize another call in the same batch; it may be observed on a later request.
- Accepted calls execute in order. The execution loop pairs them with results—including cancelled or skipped calls—provided the host `ContextPort` can record them. Rejected batches are paired with rejection results. Never-started calls are not charged or dispatched; context-storage failure is terminal and durability remains a host responsibility.
- A tool execution error may be returned as a tool result. A checkpoint/journal failure is terminal for the loop and must not trigger replay of potentially side-effecting work.

## 5. Host boundary

- Core owns admission, lifecycle, scheduling/orchestration and the execution-loop rules. Model providers, context storage/compression, concrete tools, approval UX, and checkpoint persistence are host-provided ports.
- Ports must honor the supplied cancellation signal and finish required writes before returning. Core contracts do not sandbox untrusted plugin code, persist state by themselves, or guarantee crash recovery.
- Event observers are informational: observer failures cannot alter task execution or become an authorization decision.

## Enforcement map

| Contract area | Main implementation | Primary tests |
|---|---|---|
| Lifecycle, deadlines, cancellation, shared quotas, token reservations, delegated tools | `runtime/agent-runtime.ts` | `tests/agent-runtime.test.ts` |
| Randomized lifecycle invariants and admission no-op behavior | `runtime/agent-runtime.ts` | `tests/agent-runtime.property.test.ts` |
| Finite lifecycle state-machine abstraction | `docs/formal/agent-lifecycle.qnt` | `pnpm formal:runtime` |
| Shared admission ledger abstraction | `docs/formal/shared-budget.qnt` | `pnpm formal:runtime` |
| Request admission, tool batches, cancellation pairing, checkpoints | `execution/agent-engine.ts` | `tests/agent-engine.test.ts` |
| Child orchestration, task scheduling, ordered events, shared artifacts | `agent-orchestrator.ts`, `task/task-scheduler.ts`, `events/core-event-bus.ts`, `artifact-registry.ts` | `tests/core-kernel.test.ts`, `tests/task-scheduler.test.ts` |

## Verification boundary

The Quint model is a deliberately finite abstraction of the lifecycle state machine. It checks the stated invariants over that model; it is not a proof of the complete TypeScript implementation. `fast-check` exercises the real runtime with randomized event sequences, while the deterministic Vitest suite covers concrete accounting and host-boundary cases. Changes to lifecycle or admission semantics should update all three layers together.

Tool authorization is intentionally checked before consuming the shared tool-call quota. An unknown or unauthorized name is an invalid request, not an admitted tool call; only a registered and permitted dispatch spends `toolCalls`.

## Explicit non-axioms / open boundaries

These are not guaranteed by the current Core: OS-level sandboxing, isolation of arbitrary third-party plugins, durable persistence/recovery, exact provider token usage when a provider does not report it, context compression policy, and complete metrics/tracing/diagnostics. The host remains responsible for provider/tool policy and for correctly implementing its ports.
