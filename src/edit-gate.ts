/**
 * Original edit-acceptance policy (`fit` vs `shrink`) for CLM live-context edits.
 */

import type { EditGateMode } from './config.js'

export interface EditGateInput {
  readonly mode: EditGateMode
  /** Effective token ceiling (0 means auto/unbounded). */
  readonly effectiveLimitTokens: number
  /** Estimated total context tokens prior to applying the edit. */
  readonly beforeTotalTokens: number
  /** Estimated total context tokens if the edit is applied. */
  readonly afterTotalTokens: number
  /** Estimated tokens in the targeted span before the edit. */
  readonly beforeSpanTokens: number
  /** Estimated tokens in the replacement text after the edit. */
  readonly afterSpanTokens: number
  readonly fileName: string
}

export interface EditGateResult {
  readonly accepted: boolean
  readonly deltaTokens: number
  readonly note: string
}

function formatNum(value: number): string {
  return Math.max(0, Math.round(value)).toLocaleString('en-US')
}

export function evaluateEditGate(input: EditGateInput): EditGateResult {
  const deltaTokens = input.afterSpanTokens - input.beforeSpanTokens
  const increased = deltaTokens > 0

  if (increased) {
    const fitsWithinBudget = input.mode === 'fit'
      && input.effectiveLimitTokens > 0
      && input.afterTotalTokens <= input.effectiveLimitTokens

    if (!fitsWithinBudget) {
      const policyReason = input.mode === 'fit' && input.effectiveLimitTokens > 0
        ? `Result exceeds the active ${formatNum(input.effectiveLimitTokens)}-token ceiling.`
        : 'Current gate policy ("shrink") requires edits to reduce token count.'
      return {
        accepted: false,
        deltaTokens,
        note: `[CLM ${input.fileName}] Edit reverted (not applied): token estimate grew from ~${formatNum(input.beforeTotalTokens)} to ~${formatNum(input.afterTotalTokens)}. ${policyReason} Condense or drop outdated turns instead of expanding the file.`,
      }
    }
  }

  const pct = input.beforeTotalTokens > 0
    ? Math.round(((input.afterTotalTokens - input.beforeTotalTokens) / input.beforeTotalTokens) * 100)
    : 0
  const pctLabel = pct > 0 ? `+${pct}%` : `${pct}%`

  return {
    accepted: true,
    deltaTokens,
    note: `[CLM ${input.fileName}] Edit synced: live context ~${formatNum(input.beforeTotalTokens)} -> ~${formatNum(input.afterTotalTokens)} tokens (${pctLabel}).`,
  }
}
