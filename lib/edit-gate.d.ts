/**
 * Original edit-acceptance policy (`fit` vs `shrink`) for CLM live-context edits.
 */
import type { EditGateMode } from './config.js';
export interface EditGateInput {
    readonly mode: EditGateMode;
    /** Effective token ceiling (0 means auto/unbounded). */
    readonly effectiveLimitTokens: number;
    /** Estimated total context tokens prior to applying the edit. */
    readonly beforeTotalTokens: number;
    /** Estimated total context tokens if the edit is applied. */
    readonly afterTotalTokens: number;
    /** Estimated tokens in the targeted span before the edit. */
    readonly beforeSpanTokens: number;
    /** Estimated tokens in the replacement text after the edit. */
    readonly afterSpanTokens: number;
    readonly fileName: string;
}
export interface EditGateResult {
    readonly accepted: boolean;
    readonly deltaTokens: number;
    readonly note: string;
}
export declare function evaluateEditGate(input: EditGateInput): EditGateResult;
//# sourceMappingURL=edit-gate.d.ts.map