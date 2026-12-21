# Codey Core

`createCodeyKernel` is the run-scoped composition root for the Agent Runtime, bounded Task Scheduler, ordered event bus, shared Artifact Registry, and Agent Orchestrator. The Core modules use plain TypeScript/Node APIs and can be exercised without starting Electron.

## Host boundary

The Core owns task/agent lifecycle, cancellation propagation, scheduling, event order, and artifact identity. Host adapters provide model execution, tool dispatch, context construction, persistence, and UI updates through the orchestrator execution port and event subscription. The current `parallel-agents.ts` adapter implements the `AgentExecutionPort` by supplying `develop()` for child execution and maps Core events onto existing progress cards and run-journal records.

The model loop remains host-owned for now because it coordinates Codey's provider failover, context worker, tool permissions, project state, persistence, and renderer progress. The stable execution port is now defined in `execution/agent-execution.ts`; moving the full model loop behind that port is a separate follow-up. The Core does not import Electron or those application services.

## Verification

Core runtime, scheduler, event bus, artifact registry, and orchestration are covered by plain Vitest tests. The desktop adapter is additionally covered by the existing `parallel-agents` suite and the normal TypeScript/Electron build.