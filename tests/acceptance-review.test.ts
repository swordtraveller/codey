import { describe, expect, it, vi } from 'vitest'
import { reviewAcceptance, validateAcceptanceReview, type AcceptanceReviewInput } from '../src/core/acceptance-review'

const input: AcceptanceReviewInput<string> = {
  taskId: 'task-1',
  goal: 'Add a health endpoint',
  result: { state: 'completed', value: 'endpoint added' },
  artifacts: [{ artifactId: 'artifact-1', taskId: 'task-1', type: 'test', summary: 'Tests pass' }],
}
const passing = {
  decision: 'pass',
  rationale: 'The requested endpoint is implemented and verified.',
  evidence: [
    { source: 'task-result', detail: 'Execution completed successfully.' },
    { source: 'artifact', artifactId: 'artifact-1', detail: 'Test report shows passing checks.' },
  ],
  risks: [],
}

describe('acceptance review protocol', () => {
  it('passes the evaluator only a frozen task/evidence snapshot and returns a normalized decision', async () => {
    const evaluator = vi.fn((snapshot: AcceptanceReviewInput<string>) => { void snapshot; return passing })
    const review = await reviewAcceptance(input, evaluator)
    expect(review).toEqual(passing)
    expect(Object.isFrozen(evaluator.mock.calls[0][0])).toBe(true)
    expect(Object.isFrozen(evaluator.mock.calls[0][0].artifacts)).toBe(true)
    expect(review.evidence[1]).toMatchObject({ artifactId: 'artifact-1' })
    expect(Object.isFrozen(review.evidence)).toBe(true)
  })

  it('requires actionable feedback for revision and rejects references outside supplied evidence', () => {
    expect(() => validateAcceptanceReview(input, {
      decision: 'revise', rationale: 'Incomplete', feedback: 'Add an integration test.', evidence: [], risks: [],
    })).toThrow('must include evidence')
    expect(() => validateAcceptanceReview(input, {
      ...passing,
      decision: 'revise',
      feedback: 'Add an integration test.',
      evidence: [{ source: 'artifact', artifactId: 'not-provided', detail: 'Claimed test report.' }],
    })).toThrow('unavailable artifact')
  })

  it('canonicalizes a valid artifact reference when the evaluator labels its source as task-result', () => {
    const review = validateAcceptanceReview(input, {
      ...passing,
      evidence: [{ source: 'task-result', artifactId: 'artifact-1', detail: 'Test report shows passing checks.' }],
    })
    expect(review.evidence).toEqual([{ source: 'artifact', artifactId: 'artifact-1', detail: 'Test report shows passing checks.' }])
    expect(() => validateAcceptanceReview(input, {
      ...passing,
      evidence: [{ source: 'task-result', artifactId: 'not-provided', detail: 'Unverified report.' }],
    })).toThrow('unavailable artifact')
  })

  it('does not allow a failed task or another task’s artifact to be accepted', () => {
    expect(() => validateAcceptanceReview({ ...input, result: { state: 'failed', error: 'tests failed' } }, passing))
      .toThrow('must be completed')
    const foreignArtifactInput = {
      ...input,
      artifacts: [{ artifactId: 'foreign', taskId: 'other-task', type: 'test', summary: 'Not in scope' }],
    }
    expect(() => validateAcceptanceReview(foreignArtifactInput, {
      ...passing,
      evidence: [{ source: 'artifact', artifactId: 'foreign', detail: 'Foreign report.' }],
    })).toThrow('unavailable artifact')
  })
  it('ignores blank optional feedback on a final decision but still requires actionable revision feedback', () => {
    expect(validateAcceptanceReview(input, { ...passing, feedback: '   ' }).decision).toBe('pass')
    expect(() => validateAcceptanceReview(input, {
      ...passing, decision: 'revise', feedback: '  ',
    })).toThrow('feedback must be non-empty')
  })

  it('requires non-empty revision feedback and rejects invalid decisions', () => {
    expect(() => validateAcceptanceReview(input, {
      ...passing, decision: 'revise', feedback: '  ',
    })).toThrow('feedback must be non-empty')
    expect(() => validateAcceptanceReview(input, { ...passing, decision: 'approve' })).toThrow('decision')
  })

  it('rejects malformed evaluator output instead of treating it as acceptance', async () => {
    await expect(reviewAcceptance(input, () => ({ decision: 'pass' }))).rejects.toThrow('rationale')
  })
})
