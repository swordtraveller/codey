import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { createAgentRuntime, type AgentRuntimeOptions } from '../src/core/runtime/agent-runtime'

const base: AgentRuntimeOptions = {
  taskId: 'property-task',
  runId: 'property-run',
  maxDepth: 3,
  timeoutMs: 60_000,
  tools: ['read'],
  delegableTools: ['read'],
  budget: { requests: 100, attempts: 100, toolCalls: 100, children: 20 },
}

type Event = 'spawn' | 'cancel' | 'finish' | 'late-finish'

function snapshotMap(kernel: ReturnType<typeof createAgentRuntime>) {
  return new Map(kernel.snapshots().map(snapshot => [snapshot.agentId, snapshot]))
}

function descendantsOf(agentId: string, parents: Map<string, string | undefined>): string[] {
  const descendants: string[] = []
  const queue = [agentId]
  while (queue.length) {
    const parent = queue.shift()!
    for (const [candidate, candidateParent] of parents) {
      if (candidateParent === parent) {
        descendants.push(candidate)
        queue.push(candidate)
      }
    }
  }
  return descendants
}

describe('Agent Runtime properties', () => {
  it('preserves terminal states, descendant cancellation, and depth monotonicity under event sequences', () => {
    fc.assert(fc.property(fc.array(fc.constantFrom<Event>('spawn', 'cancel', 'finish', 'late-finish'), {
      minLength: 1,
      maxLength: 40,
    }), events => {
      const kernel = createAgentRuntime(base)
      const parents = new Map<string, string | undefined>([[kernel.root.agentId, undefined]])
      const agentIds = () => [...parents.keys()]

      try {
        for (const [index, event] of events.entries()) {
          const ids = agentIds()
          const selected = ids[index % ids.length] ?? kernel.root.agentId
          const before = snapshotMap(kernel)

          if (event === 'spawn') {
            const parent = before.get(selected) ?? before.get(kernel.root.agentId)!
            try {
              const child = kernel.spawn(parent.agentId, { tools: [] })
              parents.set(child.agentId, parent.agentId)
              expect(child.snapshot().depthRemaining).toBe(parent.depthRemaining - 1)
            } catch {
              // Exhausted depth or child budget is a permitted no-op for this event.
            }
          } else if (event === 'cancel') {
            try { kernel.cancel(selected) } catch { /* already terminal is a permitted no-op */ }
          } else if (event === 'finish') {
            try { kernel.finish(selected, 'completed') } catch { /* already terminal is a permitted no-op */ }
          } else {
            try { kernel.finish(selected, 'failed') } catch { /* late completion must be harmless */ }
          }

          const after = snapshotMap(kernel)
          for (const [id, oldSnapshot] of before) {
            const current = after.get(id)!
            if (oldSnapshot.state !== 'running') expect(current.state).toBe(oldSnapshot.state)
            expect(current.depthRemaining).toBe(oldSnapshot.depthRemaining)
          }
          for (const [id, snapshot] of after) {
            if (snapshot.state !== 'running') {
              for (const descendant of descendantsOf(id, parents)) {
                expect(after.get(descendant)?.state).not.toBe('running')
              }
            }
          }
        }
      } finally {
        try { kernel.cancel(kernel.root.agentId) } catch { /* already terminal */ }
      }

      // Every successful spawn is represented by exactly one parent relation.
      expect(parents.size).toBe(kernel.snapshots().length)
    }), { numRuns: 100 })
  })

  it('cancelling one child never cancels its sibling, for generated sibling pairs', () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: 8 }), count => {
      const kernel = createAgentRuntime({ ...base, budget: { ...base.budget, children: count + 2 } })
      const first = kernel.spawn(kernel.root.agentId, { tools: [] })
      const second = kernel.spawn(kernel.root.agentId, { tools: [] })
      kernel.cancel(first.agentId)
      expect(first.snapshot().state).toBe('cancelled')
      expect(second.snapshot().state).toBe('running')
      expect(second.signal.aborted).toBe(false)
      kernel.cancel(kernel.root.agentId)
    }), { numRuns: 50 })
  })

  it('does not mutate a parent when spawn is rejected', () => {
    fc.assert(fc.property(fc.constantFrom<'depth' | 'children'>('depth', 'children'), reason => {
      const kernel = createAgentRuntime({
        ...base,
        maxDepth: reason === 'depth' ? 0 : base.maxDepth,
        budget: { ...base.budget, children: reason === 'children' ? 0 : base.budget.children },
      })
      const before = kernel.root.snapshot()
      expect(() => kernel.spawn(kernel.root.agentId, { tools: [] })).toThrow()
      expect(kernel.root.snapshot()).toEqual(before)
      expect(kernel.remaining().children).toBe(reason === 'children' ? 0 : base.budget.children)
      kernel.cancel(kernel.root.agentId)
    }), { numRuns: 20 })
  })
  it('keeps shared admission counters monotonic and settles a token reservation once', () => {
    fc.assert(fc.property(
      fc.integer({ min: 1, max: 8 }),
      fc.integer({ min: 1, max: 8 }),
      fc.integer({ min: 0, max: 8 }),
      (requests, attempts, actual) => {
        const kernel = createAgentRuntime({
          ...base,
          budget: { ...base.budget, requests, attempts, children: 1, toolCalls: 1 },
          tokenLimit: 20_000,
        })
        let previousRequests = requests
        while (kernel.remaining().requests > 0) {
          kernel.root.beginRequest()
          expect(kernel.remaining().requests).toBeLessThanOrEqual(previousRequests)
          previousRequests = kernel.remaining().requests
        }
        expect(() => kernel.root.beginRequest()).toThrow('requests')
        expect(kernel.remaining().requests).toBe(0)

        const secondKernel = createAgentRuntime({ ...base, tokenLimit: 20_000 })
        const secondReservation = secondKernel.root.reserveTokens(requests, attempts)!
        secondReservation.settle(actual)
        const afterFirstSettlement = secondKernel.tokensRemaining()!
        secondReservation.settle(actual + 1)
        expect(secondKernel.tokensRemaining()).toBe(afterFirstSettlement)
      }
    ), { numRuns: 50 })
  })
})
