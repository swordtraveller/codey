import type { TaskArtifact } from './artifact-registry'
import type { TaskState } from '../shared/task-state'
import type { AgentScope } from './runtime/agent-runtime'

export type AcceptanceEvidence = Readonly<{
  source: 'task-result' | 'artifact'
  detail: string
  artifactId?: string
}>

export type AcceptanceReviewInput<T> = Readonly<{
  taskId: string
  goal: string
  result: Readonly<{ state: TaskState; value?: T; error?: string }>
  artifacts: readonly TaskArtifact[]
}>

export type AcceptanceReview = Readonly<{
  decision: 'pass' | 'revise' | 'human_review'
  rationale: string
  evidence: readonly AcceptanceEvidence[]
  risks: readonly string[]
  feedback?: string
}>

/** Resource-only capability granted to an evaluator for one bounded review request. */
export type AcceptanceReviewBudget = Readonly<Pick<AgentScope,
  'agentId' | 'signal' | 'beginRequest' | 'chargeAttempt' | 'reserveTokens'>>

/** Deliberately narrow port: evaluators receive evidence, not runtime, tools, or mutation handles. */
export type AcceptanceEvaluator<T> = (
  input: AcceptanceReviewInput<T>,
  budget?: AcceptanceReviewBudget,
) => Promise<unknown> | unknown

function nonEmptyText(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Acceptance review ${field} must be non-empty`)
}

/** Validates an untrusted evaluator response and binds artifact evidence to the supplied task snapshot. */
export function validateAcceptanceReview<T>(
  input: AcceptanceReviewInput<T>,
  candidate: unknown,
): AcceptanceReview {
  if (!input.taskId.trim() || !input.goal.trim()) throw new Error('Acceptance review input requires taskId and goal')
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    throw new Error('Invalid acceptance review')
  }
  const review = candidate as Record<string, unknown>
  if (review.decision !== 'pass' && review.decision !== 'revise' && review.decision !== 'human_review') {
    throw new Error('Invalid acceptance review decision')
  }
  if (review.decision === 'pass' && input.result.state !== 'completed') {
    throw new Error('A task must be completed before it can pass acceptance')
  }
  nonEmptyText(review.rationale, 'rationale')
  if (!Array.isArray(review.evidence) || review.evidence.length === 0) {
    throw new Error('Acceptance review must include evidence')
  }
  if (!Array.isArray(review.risks) || review.risks.some(risk => typeof risk !== 'string' || !risk.trim())) {
    throw new Error('Acceptance review risks must be non-empty strings')
  }

  const artifactIds = new Set(input.artifacts
    .filter(artifact => artifact.taskId === input.taskId)
    .map(artifact => artifact.artifactId))
  const evidence = review.evidence.map((item): AcceptanceEvidence => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Invalid acceptance evidence')
    const entry = item as Record<string, unknown>
    nonEmptyText(entry.detail, 'evidence detail')
    // Some models attach a valid artifactId but leave source at task-result.
    // Canonicalize that unambiguous case while still binding the reference to this task.
    if (entry.source === 'task-result' && entry.artifactId === undefined) {
      return Object.freeze({ source: 'task-result', detail: entry.detail })
    }
    if ((entry.source === 'artifact' || entry.source === 'task-result')
      && typeof entry.artifactId === 'string' && artifactIds.has(entry.artifactId)) {
      return Object.freeze({ source: 'artifact', detail: entry.detail, artifactId: entry.artifactId })
    }
    throw new Error('Acceptance evidence references an unavailable artifact')
  })

  let feedback: string | undefined
  if (review.decision === 'revise') {
    nonEmptyText(review.feedback, 'feedback')
    feedback = review.feedback
  } else if (typeof review.feedback === 'string' && review.feedback.trim()) {
    feedback = review.feedback
  } else if (review.feedback !== undefined && typeof review.feedback !== 'string') {
    throw new Error('Acceptance review feedback must be text')
  }

  return Object.freeze({
    decision: review.decision,
    rationale: review.rationale,
    evidence: Object.freeze(evidence),
    risks: Object.freeze([...review.risks as string[]]),
    ...(feedback !== undefined ? { feedback } : {}),
  })
}

/** Runs one read-only acceptance review; it does not retry, mutate, or schedule task execution. */
export async function reviewAcceptance<T>(
  input: AcceptanceReviewInput<T>,
  evaluate: AcceptanceEvaluator<T>,
  budget?: AcceptanceReviewBudget,
): Promise<AcceptanceReview> {
  const snapshot: AcceptanceReviewInput<T> = Object.freeze({
    taskId: input.taskId,
    goal: input.goal,
    result: Object.freeze({ ...input.result }),
    artifacts: Object.freeze(input.artifacts.map(artifact => Object.freeze({
      ...artifact,
      ...(artifact.evidence ? { evidence: Object.freeze([...artifact.evidence]) } : {}),
      ...(artifact.affectedFiles ? { affectedFiles: Object.freeze([...artifact.affectedFiles]) } : {}),
    }))),
  })
  return validateAcceptanceReview(snapshot, await evaluate(snapshot, budget))
}
