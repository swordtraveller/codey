# Codey Core formal verification

The files in this directory are executable Quint models, not product runtime code.
They model a deliberately finite abstraction of the Codey Core and are checked in CI/development alongside the TypeScript implementation.

## Shared budget model

`shared-budget.qnt` models the non-refundable run-wide request and child-creation counters. It checks that admissions never make a counter negative or exceed its configured ceiling; the concrete token reservation semantics remain covered by the deterministic and property-based TypeScript tests.

## Lifecycle model

`agent-lifecycle.qnt` models the root, one child, one grandchild and one sibling. It checks the lifecycle invariants that are easiest to state independently of Electron or provider ports:

- a scope must be spawned by a live parent;
- terminal scopes do not regain a live descendant or change their first terminal state;
- terminating a parent closes only running descendants, preserving absent and already terminal scopes;
- a child termination does not require terminating its sibling.

Run the model with:

```sh
pnpm formal:runtime
```

`quint run` explores nondeterministic traces and checks the listed invariants. The TypeScript property tests in `tests/agent-runtime.property.test.ts` then exercise the same invariants against the real runtime implementation.

This is a refinement aid, not a proof that all TypeScript code is correct. The model is intentionally small and its correspondence to `src/core/runtime/agent-runtime.ts` must remain reviewed.
