/**
 * Original CLM system-prompt instructions tailored for DeepSeek Harness,
 * including In-Context Steering support.
 */

import type { ResolvedClmConfig } from './config.js'

export interface ClmPromptContext {
  readonly mirrorDisplayPath: string
  readonly effectiveBudgetTokens: number
  readonly config: ResolvedClmConfig
  /** Dynamic per-session steering override (e.g. via `/clm steer`), taking precedence over config. */
  readonly runtimeSteering?: string
}

export function buildClmSystemPromptSection(params: ClmPromptContext): string {
  const { mirrorDisplayPath, effectiveBudgetTokens, config, runtimeSteering } = params
  const budgetLine = effectiveBudgetTokens > 0
    ? `Active context target: ~${effectiveBudgetTokens.toLocaleString('en-US')} tokens (updated usage appears after tool runs).`
    : 'Estimated context usage appears after tool runs.'

  const steering = (runtimeSteering ?? config.steeringInstruction).trim()
  const steeringBlock = steering.length > 0
    ? `\n### Session Steering Policy\n${steering}\n`
    : ''

  return `## Live Context Management (CLM)

${budgetLine}

The read-only mirror at \`${mirrorDisplayPath}\` is an inspection copy of the current session. The host restores external edits from session history. Under context pressure, the host can fold a completed tool exchange into a labeled checkpoint. To inspect the original tool text, use \`clm_read_tool_output\` with the resultSeq in that checkpoint. Use the returned offset to continue reading when needed.${steeringBlock}`
}
