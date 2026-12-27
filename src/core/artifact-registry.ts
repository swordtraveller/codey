import { randomUUID } from 'node:crypto'

export type TaskArtifact = Readonly<{
  artifactId: string
  taskId: string
  type: string
  summary: string
  evidence?: readonly string[]
  affectedFiles?: readonly string[]
  confidence?: number
  validationStatus?: string
}>

export type TaskArtifactDraft = Omit<TaskArtifact, 'artifactId' | 'taskId'> & { artifactId?: string }

export type ArtifactRegistry = Readonly<{
  publish(taskId: string, draft: TaskArtifactDraft): TaskArtifact
  get(artifactId: string): TaskArtifact | undefined
  forTask(taskId: string): readonly TaskArtifact[]
  snapshot(): readonly TaskArtifact[]
}>

/** Run-scoped artifact ownership and identity, shared by all task batches in a kernel. */
export function createArtifactRegistry(): ArtifactRegistry {
  const artifacts = new Map<string, TaskArtifact>()
  const taskArtifacts = new Map<string, string[]>()

  return Object.freeze({
    publish(taskId, draft) {
      if (!taskId || !draft || typeof draft.type !== 'string' || !draft.type || typeof draft.summary !== 'string') {
        throw new Error('Invalid task artifact')
      }
      const artifactId = draft.artifactId || randomUUID()
      if (artifacts.has(artifactId)) throw new Error(`Duplicate artifact id: ${artifactId}`)
      const artifact: TaskArtifact = Object.freeze({
        artifactId,
        taskId,
        type: draft.type,
        summary: draft.summary,
        ...(draft.evidence ? { evidence: Object.freeze([...draft.evidence]) } : {}),
        ...(draft.affectedFiles ? { affectedFiles: Object.freeze([...draft.affectedFiles]) } : {}),
        ...(draft.confidence !== undefined ? { confidence: draft.confidence } : {}),
        ...(draft.validationStatus ? { validationStatus: draft.validationStatus } : {}),
      })
      artifacts.set(artifactId, artifact)
      const ids = taskArtifacts.get(taskId) ?? []
      ids.push(artifactId)
      taskArtifacts.set(taskId, ids)
      return artifact
    },
    get: artifactId => artifacts.get(artifactId),
    forTask: taskId => (taskArtifacts.get(taskId) ?? []).map(id => artifacts.get(id)!),
    snapshot: () => Array.from(artifacts.values()),
  })
}