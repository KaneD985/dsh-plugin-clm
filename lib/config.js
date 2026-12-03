/**
 * Configuration schema and defaults for `dsh-plugin-clm`.
 */
import z from '@deepseek-ai/schemastery';
export const DEFAULT_CONFIG = Object.freeze({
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
});
export const ClmConfigSchema = z.object({
    mirrorDir: z.string().default(DEFAULT_CONFIG.mirrorDir)
        .description('Directory for mirrored live context files (relative to workspace cwd or absolute).'),
    protectInitialUser: z.boolean().default(DEFAULT_CONFIG.protectInitialUser)
        .description('Keep the initial user prompt pinned outside the editable context region.'),
    editGate: z.union([z.const('fit'), z.const('shrink')]).default(DEFAULT_CONFIG.editGate)
        .description('Legacy setting retained for compatibility. The mirror is output-only.'),
    contextBudgetTokens: z.number().step(1).min(0).default(DEFAULT_CONFIG.contextBudgetTokens)
        .description('Explicit token budget (0 = auto-detect from active model context window).'),
    reserveTokens: z.number().step(1).min(0).default(DEFAULT_CONFIG.reserveTokens)
        .description('Output reserve tokens subtracted from the model context limit.'),
    nudgeRatios: z.array(z.number().min(0.05).max(0.99)).default([...DEFAULT_CONFIG.nudgeRatios])
        .description('Budget fractions at which one-shot compaction reminders fire (re-armed after shrinking).'),
    urgentRatio: z.number().min(0).max(0.99).default(DEFAULT_CONFIG.urgentRatio)
        .description('Budget ratio for automatic folding and urgent reminders. Zero disables urgent reminders and folds at the full budget.'),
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
});
export function resolveClmConfig(input = {}) {
    const mirrorDir = (input.mirrorDir ?? DEFAULT_CONFIG.mirrorDir).trim();
    if (mirrorDir.length === 0) {
        throw new Error('dsh-plugin-clm: mirrorDir must be a non-empty path');
    }
    const editGate = input.editGate ?? DEFAULT_CONFIG.editGate;
    if (editGate !== 'fit' && editGate !== 'shrink') {
        throw new Error(`dsh-plugin-clm: editGate must be "fit" or "shrink", got ${String(editGate)}`);
    }
    const contextBudgetTokens = input.contextBudgetTokens ?? DEFAULT_CONFIG.contextBudgetTokens;
    if (!Number.isFinite(contextBudgetTokens) || contextBudgetTokens < 0) {
        throw new Error(`dsh-plugin-clm: contextBudgetTokens must be >= 0, got ${String(contextBudgetTokens)}`);
    }
    const reserveTokens = input.reserveTokens ?? DEFAULT_CONFIG.reserveTokens;
    if (!Number.isFinite(reserveTokens) || reserveTokens < 0) {
        throw new Error(`dsh-plugin-clm: reserveTokens must be >= 0, got ${String(reserveTokens)}`);
    }
    const rawRatios = input.nudgeRatios ?? [...DEFAULT_CONFIG.nudgeRatios];
    const nudgeRatios = [...new Set(rawRatios.filter(r => Number.isFinite(r) && r > 0 && r < 1))]
        .sort((a, b) => a - b);
    const urgentRatio = input.urgentRatio ?? DEFAULT_CONFIG.urgentRatio;
    if (!Number.isFinite(urgentRatio) || urgentRatio < 0 || urgentRatio >= 1) {
        throw new Error(`dsh-plugin-clm: urgentRatio must be in [0, 1), got ${String(urgentRatio)}`);
    }
    const maxOverflowRetries = input.maxOverflowRetries ?? DEFAULT_CONFIG.maxOverflowRetries;
    if (!Number.isInteger(maxOverflowRetries) || maxOverflowRetries < 0) {
        throw new Error(`dsh-plugin-clm: maxOverflowRetries must be an integer >= 0`);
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
    });
}
//# sourceMappingURL=config.js.map