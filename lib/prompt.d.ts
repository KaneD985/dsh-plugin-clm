/**
 * Original CLM system-prompt instructions tailored for DeepSeek Harness,
 * including In-Context Steering support.
 */
import type { ResolvedClmConfig } from './config.js';
export interface ClmPromptContext {
    readonly mirrorDisplayPath: string;
    readonly effectiveBudgetTokens: number;
    readonly config: ResolvedClmConfig;
    /** Dynamic per-session steering override (e.g. via `/clm steer`), taking precedence over config. */
    readonly runtimeSteering?: string;
}
export declare function buildClmSystemPromptSection(params: ClmPromptContext): string;
//# sourceMappingURL=prompt.d.ts.map