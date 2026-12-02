/**
 * Configuration schema and defaults for `dsh-plugin-clm`.
 */

import z from '@deepseek-ai/schemastery'

/** Edit acceptance policy (`fit` vs `shrink`) inspired by Context Language Models (Shao et al., 2026). */
export type EditGateMode = 'fit' | 'shrink'

export interface ClmConfig {
  /**
   * Directory where per-session mirrored context files are stored.
   * Relative paths resolve against each session's working directory so the file
   * stays writable inside workspace sandboxes. Absolute paths (e.g. `/tmp/.live_ctx`)
   * are also supported.
   */
  mirrorDir?: string
  /**
   * Keep the system head (surface node 0) AND the initial user task message
   * outside the editable mirror region so the original goal cannot be lost.
   */
  protectInitialUser?: boolean
  /**
   * Edit acceptance gate:
   * - `fit` (default): accept any edit whose resulting context fits within budget
   *   (allows scoreboards, notes, and in-place state trackers).
   * - `shrink`: accept an edit only when it strictly reduces estimated context tokens.
   */
  editGate?: EditGateMode
  /**
   * Explicit context budget in tokens. `0` (default) automatically uses the
   * active model route's context window reported by `ctx.tokenMeter`.
   */
  contextBudgetTokens?: number
  /** Tokens reserved for model output when computing effective context headroom. */
  reserveTokens?: number
  /**
   * One-shot budget ratios that trigger an escalating compaction reminder.
   * Each threshold automatically re-arms once context drops below it.
   */
  nudgeRatios?: number[]
  /**
   * Budget ratio above which a persistent urgent reminder is attached on every
   * turn until the model compacts. Set to `0` to disable.
   */
  urgentRatio?: number
  /**
   * Safety net when the upstream provider rejects a request with
   * `CONTEXT_WINDOW_EXCEEDED`: automatically prune older balanced history,
   * refresh the mirror file, and retry the step.
   */
  overflowFallback?: boolean
  /** Maximum consecutive overflow fallback retries before letting the error surface. */
  maxOverflowRetries?: number
  /**
   * Optional natural-language context-management instruction appended to the
   * CLM system prompt (In-Context Steering from CLM Section 4.2 / 5.2).
   */
  steeringInstruction?: string
  /** Append a compact token-usage gauge to tool results so the model can track pressure. */
  showContextGauge?: boolean
  /** Remove a session's mirror file when its agent is disposed. */
  cleanupOnDispose?: boolean
}

export interface ResolvedClmConfig {
  readonly mirrorDir: string
  readonly protectInitialUser: boolean
  readonly editGate: EditGateMode
  readonly contextBudgetTokens: number
  readonly reserveTokens: number
  readonly nudgeRatios: readonly number[]
  readonly urgentRatio: number
  readonly overflowFallback: boolean
  readonly maxOverflowRetries: number
  readonly steeringInstruction: string
  readonly showContextGauge: boolean
  readonly cleanupOnDispose: boolean
}

export const DEFAULT_CONFIG: ResolvedClmConfig = Object.freeze({
  mirrorDir: '.dsh/clm',
  protectInitialUser: true,
  editGate: 'fit',
  contextBudgetTokens: 0,
  reserveTokens: 2048,
  nudgeRatios: Object.freeze([0.5, 0.75, 0.9]),
  urgentRatio: 0.85,
  overflowFallback: true,
  maxOverflowRetries: 3,
  steeringInstruction: '',
  showContextGauge: true,
  cleanupOnDispose: true,
})

export const ClmConfigSchema: z<ClmConfig> = z.object({
  mirrorDir: z.string().default(DEFAULT_CONFIG.mirrorDir)
    .description('Directory for mirrored live context files (relative to workspace cwd or absolute).'),
  protectInitialUser: z.boolean().default(DEFAULT_CONFIG.protectInitialUser)
    .description('Keep the initial user prompt pinned outside the editable context region.'),
  editGate: z.union([z.const('fit'), z.const('shrink')]).default(DEFAULT_CONFIG.editGate)
    .description('Accept edits that fit the budget (`fit`) or require strict reduction (`shrink`).'),
  contextBudgetTokens: z.number().step(1).min(0).default(DEFAULT_CONFIG.contextBudgetTokens)
    .description('Explicit token budget (0 = auto-detect from active model context window).'),
  reserveTokens: z.number().step(1).min(0).default(DEFAULT_CONFIG.reserveTokens)
    .description('Output reserve tokens subtracted from the model context limit.'),
  nudgeRatios: z.array(z.number().min(0.05).max(0.99)).default([...DEFAULT_CONFIG.nudgeRatios])
    .description('Budget fractions at which one-shot compaction reminders fire (re-armed after shrinking).'),
  urgentRatio: z.number().min(0).max(0.99).default(DEFAULT_CONFIG.urgentRatio)
    .description('Budget fraction above which persistent urgent reminders fire every turn (0 disables).'),
  overflowFallback: z.boolean().default(DEFAULT_CONFIG.overflowFallback)
    .description('Automatically recover from CONTEXT_WINDOW_EXCEEDED errors with safe fallback pruning.'),
  maxOverflowRetries: z.number().step(1).min(0).max(20).default(DEFAULT_CONFIG.maxOverflowRetries)
    .description('Maximum consecutive overflow fallback retries per turn.'),
  steeringInstruction: z.string().default(DEFAULT_CONFIG.steeringInstruction)
    .description('Natural-language In-Context Steering policy for how the agent should manage context.'),
  showContextGauge: z.boolean().default(DEFAULT_CONFIG.showContextGauge)
    .description('Attach a compact token-usage gauge to tool results.'),
  cleanupOnDispose: z.boolean().default(DEFAULT_CONFIG.cleanupOnDispose)
    .description('Delete the session mirror file when the agent is disposed.'),
})

export function resolveClmConfig(input: ClmConfig = {}): ResolvedClmConfig {
  const mirrorDir = (input.mirrorDir ?? DEFAULT_CONFIG.mirrorDir).trim()
  if (mirrorDir.length === 0) {
    throw new Error('dsh-plugin-clm: mirrorDir must be a non-empty path')
  }

  const editGate = input.editGate ?? DEFAULT_CONFIG.editGate
  if (editGate !== 'fit' && editGate !== 'shrink') {
    throw new Error(`dsh-plugin-clm: editGate must be "fit" or "shrink", got ${String(editGate)}`)
  }

  const contextBudgetTokens = input.contextBudgetTokens ?? DEFAULT_CONFIG.contextBudgetTokens
  if (!Number.isFinite(contextBudgetTokens) || contextBudgetTokens < 0) {
    throw new Error(`dsh-plugin-clm: contextBudgetTokens must be >= 0, got ${String(contextBudgetTokens)}`)
  }

  const reserveTokens = input.reserveTokens ?? DEFAULT_CONFIG.reserveTokens
  if (!Number.isFinite(reserveTokens) || reserveTokens < 0) {
    throw new Error(`dsh-plugin-clm: reserveTokens must be >= 0, got ${String(reserveTokens)}`)
  }

  const rawRatios = input.nudgeRatios ?? [...DEFAULT_CONFIG.nudgeRatios]
  const nudgeRatios = [...new Set(rawRatios.filter(r => Number.isFinite(r) && r > 0 && r < 1))]
    .sort((a, b) => a - b)

  const urgentRatio = input.urgentRatio ?? DEFAULT_CONFIG.urgentRatio
  if (!Number.isFinite(urgentRatio) || urgentRatio < 0 || urgentRatio >= 1) {
    throw new Error(`dsh-plugin-clm: urgentRatio must be in [0, 1), got ${String(urgentRatio)}`)
  }

  const maxOverflowRetries = input.maxOverflowRetries ?? DEFAULT_CONFIG.maxOverflowRetries
  if (!Number.isInteger(maxOverflowRetries) || maxOverflowRetries < 0) {
    throw new Error(`dsh-plugin-clm: maxOverflowRetries must be an integer >= 0`)
  }

  return Object.freeze({
    mirrorDir,
    protectInitialUser: input.protectInitialUser ?? DEFAULT_CONFIG.protectInitialUser,
    editGate,
    contextBudgetTokens: Math.floor(contextBudgetTokens),
    reserveTokens: Math.floor(reserveTokens),
    nudgeRatios: Object.freeze(nudgeRatios),
    urgentRatio,
    overflowFallback: input.overflowFallback ?? DEFAULT_CONFIG.overflowFallback,
    maxOverflowRetries,
    steeringInstruction: (input.steeringInstruction ?? DEFAULT_CONFIG.steeringInstruction).trim(),
    showContextGauge: input.showContextGauge ?? DEFAULT_CONFIG.showContextGauge,
    cleanupOnDispose: input.cleanupOnDispose ?? DEFAULT_CONFIG.cleanupOnDispose,
  })
}
