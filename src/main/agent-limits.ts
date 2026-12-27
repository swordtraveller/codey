import type { AgentBudget } from '../core/runtime/agent-runtime'
import {
  defaultAgentLimitsConfig,
  maximumAgentLimit,
  type AgentLimitsConfig,
  type RuntimeModelConfig,
} from '../shared/types'

export function normalizeAgentLimitsConfig(
  value?: Partial<AgentLimitsConfig>,
): AgentLimitsConfig {
  return {
    ...(value?.tokensPerRound !== undefined ? { tokensPerRound: value.tokensPerRound } : {}),
    modelRequestsPerRound: Math.floor(
      value?.modelRequestsPerRound ?? defaultAgentLimitsConfig.modelRequestsPerRound,
    ),
    toolCallsPerRequest: Math.floor(
      value?.toolCallsPerRequest ?? defaultAgentLimitsConfig.toolCallsPerRequest,
    ),
  }
}

export function isValidAgentLimitsConfig(value: AgentLimitsConfig): boolean {
  return (value.tokensPerRound === undefined || (Number.isSafeInteger(value.tokensPerRound) && value.tokensPerRound >= 0)) &&
    Number.isInteger(value.modelRequestsPerRound) &&
    value.modelRequestsPerRound >= 1 &&
    value.modelRequestsPerRound <= maximumAgentLimit &&
    Number.isInteger(value.toolCallsPerRequest) &&
    value.toolCallsPerRequest >= 1 &&
    value.toolCallsPerRequest <= maximumAgentLimit
}

/** One logical completion may try each endpoint, its configured retries and one
 * compatibility retry. Audits run at most once per admitted tool invocation.
 * Freeze the upper bound at run creation, never per worker or retry. */
export function runBudget(limits: AgentLimitsConfig, model: RuntimeModelConfig, audit?: RuntimeModelConfig, selectableModels: readonly RuntimeModelConfig[] = []): AgentBudget {
  const attempts = (target: RuntimeModelConfig): number => target.chain.length * (target.retriesPerModel + 2)
  const maxModelAttempts = Math.max(attempts(model), ...selectableModels.map(attempts))
  const requests = limits.modelRequestsPerRound
  const toolCalls = requests * limits.toolCallsPerRequest
  return {
    requests, toolCalls, children: 0,
    attempts: requests * maxModelAttempts + (audit ? toolCalls * attempts(audit) : 0),
  }
}
