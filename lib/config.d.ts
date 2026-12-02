/**
 * Configuration schema and defaults for `dsh-plugin-clm`.
 */
import z from '@deepseek-ai/schemastery';
/** Edit acceptance policy (`fit` vs `shrink`) inspired by Context Language Models (Shao et al., 2026). */
export type EditGateMode = 'fit' | 'shrink';
export interface ClmConfig {
    /**
     * Directory where per-session mirrored context files are stored.
     * Relative paths resolve against each session's working directory so the file
     * stays writable inside workspace sandboxes. Absolute paths (e.g. `/tmp/.live_ctx`)
     * are also supported.
     */
    mirrorDir?: string;
    /**
     * Keep the system head (surface node 0) AND the initial user task message
     * outside the editable mirror region so the original goal cannot be lost.
     */
    protectInitialUser?: boolean;
    /**
     * Edit acceptance gate:
     * - `fit` (default): accept any edit whose resulting context fits within budget
     *   (allows scoreboards, notes, and in-place state trackers).
     * - `shrink`: accept an edit only when it strictly reduces estimated context tokens.
     */
    editGate?: EditGateMode;
    /**
     * Explicit context budget in tokens. `0` (default) automatically uses the
     * active model route's context window reported by `ctx.tokenMeter`.
     */
    contextBudgetTokens?: number;
    /** Tokens reserved for model output when computing effective context headroom. */
    reserveTokens?: number;
    /**
     * One-shot budget ratios that trigger an escalating compaction reminder.
     * Each threshold automatically re-arms once context drops below it.
     */
    nudgeRatios?: number[];
    /**
     * Budget ratio above which a persistent urgent reminder is attached on every
     * turn until the model compacts. Set to `0` to disable.
     */
    urgentRatio?: number;
    /**
     * Safety net when the upstream provider rejects a request with
     * `CONTEXT_WINDOW_EXCEEDED`: automatically prune older balanced history,
     * refresh the mirror file, and retry the step.
     */
    overflowFallback?: boolean;
    /** Maximum consecutive overflow fallback retries before letting the error surface. */
    maxOverflowRetries?: number;
    /**
     * Optional natural-language context-management instruction appended to the
     * CLM system prompt (In-Context Steering from CLM Section 4.2 / 5.2).
     */
    steeringInstruction?: string;
    /** Append a compact token-usage gauge to tool results so the model can track pressure. */
    showContextGauge?: boolean;
    /** Remove a session's mirror file when its agent is disposed. */
    cleanupOnDispose?: boolean;
}
export interface ResolvedClmConfig {
    readonly mirrorDir: string;
    readonly protectInitialUser: boolean;
    readonly editGate: EditGateMode;
    readonly contextBudgetTokens: number;
    readonly reserveTokens: number;
    readonly nudgeRatios: readonly number[];
    readonly urgentRatio: number;
    readonly overflowFallback: boolean;
    readonly maxOverflowRetries: number;
    readonly steeringInstruction: string;
    readonly showContextGauge: boolean;
    readonly cleanupOnDispose: boolean;
}
export declare const DEFAULT_CONFIG: ResolvedClmConfig;
export declare const ClmConfigSchema: z<ClmConfig>;
export declare function resolveClmConfig(input?: ClmConfig): ResolvedClmConfig;
//# sourceMappingURL=config.d.ts.map