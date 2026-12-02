/**
 * Per-session token budget tracking and escalating compaction nudges.
 */
export class SessionBudgetTracker {
    firedRatios = new Set();
    /**
     * Compute budget metrics and return an optional nudge message if a threshold
     * was crossed (or persistent urgent band is active).
     */
    evaluate(currentTokens, modelContextWindow, config, mirrorDisplayPath) {
        const rawBudgetTokens = config.contextBudgetTokens > 0
            ? config.contextBudgetTokens
            : (modelContextWindow ?? 0);
        const effectiveLimitTokens = rawBudgetTokens > 0
            ? Math.max(1, rawBudgetTokens - config.reserveTokens)
            : 0;
        const ratio = effectiveLimitTokens > 0 ? currentTokens / effectiveLimitTokens : null;
        const snapshot = {
            currentTokens,
            effectiveLimitTokens,
            rawBudgetTokens,
            ratio,
        };
        const gauge = formatGauge(snapshot, mirrorDisplayPath);
        if (ratio === null) {
            return { snapshot, nudge: null, gauge };
        }
        // Re-arm any threshold that the model has compacted back below.
        for (const fired of [...this.firedRatios]) {
            if (ratio < fired) {
                this.firedRatios.delete(fired);
            }
        }
        // Persistent urgent reminder when near the ceiling.
        if (config.urgentRatio > 0 && ratio >= config.urgentRatio) {
            const pct = Math.round(ratio * 100);
            return {
                snapshot,
                gauge,
                nudge: `[CLM URGENT] Context is at ~${fmt(currentTokens)} / ${fmt(effectiveLimitTokens)} tokens (${pct}%). Compact stale turns in ${mirrorDisplayPath} immediately to avoid hitting the context limit.`,
            };
        }
        // One-shot escalating reminders at configured thresholds.
        let highestNewThreshold = null;
        for (const threshold of config.nudgeRatios) {
            if (ratio >= threshold && !this.firedRatios.has(threshold)) {
                this.firedRatios.add(threshold);
                highestNewThreshold = threshold;
            }
        }
        if (highestNewThreshold !== null) {
            const pct = Math.round(ratio * 100);
            return {
                snapshot,
                gauge,
                nudge: `[CLM NOTICE] Context reached ~${fmt(currentTokens)} / ${fmt(effectiveLimitTokens)} tokens (${pct}%). Consider compacting superseded outputs or dead ends in ${mirrorDisplayPath} at a convenient boundary.`,
            };
        }
        return { snapshot, nudge: null, gauge };
    }
    reset() {
        this.firedRatios.clear();
    }
}
function fmt(n) {
    return Math.max(0, Math.round(n)).toLocaleString('en-US');
}
export function formatGauge(snapshot, mirrorDisplayPath) {
    if (snapshot.effectiveLimitTokens > 0 && snapshot.ratio !== null) {
        const pct = Math.round(snapshot.ratio * 100);
        return `[CLM context: ~${fmt(snapshot.currentTokens)} / ${fmt(snapshot.effectiveLimitTokens)} tokens (${pct}%) | mirror: ${mirrorDisplayPath}]`;
    }
    return `[CLM context: ~${fmt(snapshot.currentTokens)} tokens | mirror: ${mirrorDisplayPath}]`;
}
//# sourceMappingURL=budget.js.map