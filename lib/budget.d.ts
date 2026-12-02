/**
 * Per-session token budget tracking and escalating compaction nudges.
 */
import type { ResolvedClmConfig } from './config.js';
export interface BudgetSnapshot {
    readonly currentTokens: number;
    /** Effective limit (context window minus reserve, or explicit budget minus reserve). 0 if unknown. */
    readonly effectiveLimitTokens: number;
    /** Raw window/budget before subtracting reserve. 0 if unknown. */
    readonly rawBudgetTokens: number;
    /** Ratio `currentTokens / effectiveLimitTokens`, or null when limit is unknown. */
    readonly ratio: number | null;
}
export declare class SessionBudgetTracker {
    private readonly firedRatios;
    /**
     * Compute budget metrics and return an optional nudge message if a threshold
     * was crossed (or persistent urgent band is active).
     */
    evaluate(currentTokens: number, modelContextWindow: number | undefined, config: ResolvedClmConfig, mirrorDisplayPath: string): {
        readonly snapshot: BudgetSnapshot;
        readonly nudge: string | null;
        readonly gauge: string;
    };
    reset(): void;
}
export declare function formatGauge(snapshot: BudgetSnapshot, mirrorDisplayPath: string): string;
//# sourceMappingURL=budget.d.ts.map