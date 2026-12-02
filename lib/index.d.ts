/**
 * Context Language Model (CLM) plugin for DeepSeek Harness.
 *
 * Mirrors each session's editable live context to a file on disk so the model
 * can natively inspect, edit, prune, and reorganize its own context using
 * ordinary shell/code tools — implementing "Context as a File" from
 * Context Language Models (Shao et al., 2026) over DeepSeek Harness's
 * append-only event log and surface replacement architecture.
 *
 * @module dsh-plugin-clm
 */
import { Context } from '@deepseek-ai/cordis';
import { CompactionEngine } from '@deepseek-ai/dsh-compaction';
import type { CompactionResult, CompactionTrigger, CompactionAgentContext, ManualCompactAgentContext } from '@deepseek-ai/dsh-compaction';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { CommandInvocation } from '@deepseek-ai/dsh-commands';
import type { Session, SessionSeq } from '@deepseek-ai/dsh-session';
import { SessionBudgetTracker } from './budget.js';
import type { BudgetSnapshot } from './budget.js';
import { ClmConfigSchema, DEFAULT_CONFIG, resolveClmConfig } from './config.js';
import type { ClmConfig, EditGateMode, ResolvedClmConfig } from './config.js';
import { computeProtectCount, findBalancedEditableEnd, parseEditedContext, planSurfaceSync, renderEditableSurface } from './context-string.js';
import type { EditableSurfaceSnapshot, ParsedSection, RenderedTurn, SurfaceSyncPlan } from './context-string.js';
import { evaluateEditGate } from './edit-gate.js';
import type { EditGateInput, EditGateResult } from './edit-gate.js';
import { readMirrorFile, removeMirrorFile, resolveMirrorLocation, writeMirrorFile } from './mirror.js';
import type { MirrorFileLocation } from './mirror.js';
import { buildClmSystemPromptSection } from './prompt.js';
export { ClmConfigSchema, DEFAULT_CONFIG, SessionBudgetTracker, buildClmSystemPromptSection, computeProtectCount, evaluateEditGate, findBalancedEditableEnd, parseEditedContext, planSurfaceSync, readMirrorFile, removeMirrorFile, renderEditableSurface, resolveClmConfig, resolveMirrorLocation, writeMirrorFile, };
export type { BudgetSnapshot, ClmConfig, EditGateInput, EditGateMode, EditGateResult, EditableSurfaceSnapshot, MirrorFileLocation, ParsedSection, RenderedTurn, ResolvedClmConfig, SurfaceSyncPlan, };
declare module '@deepseek-ai/dsh-llm' {
    interface MessageSourceMap {
        /** Model-authored CLM context replacement node. */
        'clm-edit': {
            readonly kind: 'clm-edit';
            readonly form: 'notice';
            readonly summary: string;
        };
        /** CLM token-usage gauge, edit confirmation/rejection, or compaction reminder. */
        'clm-nudge': {
            readonly kind: 'clm-nudge';
            readonly form: 'notice';
            readonly summary: string;
        };
    }
}
export interface ClmSessionStats {
    editsApplied: number;
    editsRejected: number;
    tokensSaved: number;
    overflowRecoveries: number;
}
export interface MirrorSyncOutcome {
    readonly status: 'unchanged' | 'applied' | 'rejected';
    readonly note?: string;
    readonly beforeTokens?: number;
    readonly afterTokens?: number;
    readonly shadowedSeqs?: readonly SessionSeq[];
    readonly plan?: SurfaceSyncPlan;
}
interface SessionClmState {
    location: MirrorFileLocation;
    snapshot: EditableSurfaceSnapshot | null;
    readonly budget: SessionBudgetTracker;
    steeringOverride: string | undefined;
    overflowRetries: number;
    readonly stats: ClmSessionStats;
}
/**
 * CLM Compaction Engine for DeepSeek Harness.
 *
 * Replaces fixed summary compaction (`compaction-basic`) as `ctx.compaction`
 * while letting the model directly edit its mirrored context file.
 */
export declare class ClmCompactionEngine extends CompactionEngine {
    static readonly inject: string[];
    static readonly Config: import("@deepseek-ai/schemastery").default<ClmConfig>;
    readonly config: ResolvedClmConfig;
    private readonly sessionStates;
    private readonly overflowAgents;
    constructor(ctx: Context, config?: ClmConfig);
    /** Inspect or initialize per-session CLM state. */
    getSessionState(session: Session, cwdHint?: string): SessionClmState;
    /** Set or clear a per-session In-Context Steering policy dynamically. */
    setSteering(session: Session, instruction: string | undefined): void;
    /** Read current session statistics and mirror metadata. */
    inspectSession(session: Session): {
        readonly location: MirrorFileLocation;
        readonly stats: Readonly<ClmSessionStats>;
        readonly steering: string;
        readonly budget: BudgetSnapshot;
    };
    /**
     * Re-render the current balanced editable surface of `session` to its mirror file.
     */
    refreshMirror(agent: Agent, signal?: AbortSignal): Promise<EditableSurfaceSnapshot>;
    /**
     * Check whether the model (or user) modified the mirror file and, if valid,
     * commit the minimal prefix-preserving surface replacement to `session`.
     */
    syncFromMirror(session: Session, cwdHint?: string): MirrorSyncOutcome;
    /**
     * Automatic pressure handler required by `CompactionEngine`.
     * Under CLM, normal pressure is delegated to the model via mirror edits;
     * only confirmed `context-overflow` triggers emergency fallback pruning.
     */
    compactIfNeeded(agent: CompactionAgentContext, trigger: CompactionTrigger, signal: AbortSignal): Promise<CompactionResult | null>;
    /**
     * Explicit `/compact` handler required by `CompactionEngine`.
     * Applies any pending edits in the mirror file; if none exist, performs a
     * clean checkpoint pass only when asked on an idle session with sufficient history.
     */
    compactNow(agent: ManualCompactAgentContext, signal: AbortSignal, sourceCommandId?: CommandInvocation['commandId']): Promise<CompactionResult | null>;
    /**
     * Explicitly compact a caller-specified balanced surface span (required by `CompactionEngine`).
     */
    compactRegion(start: SessionSeq, end: SessionSeq, agent: CompactionAgentContext, signal?: AbortSignal): Promise<CompactionResult>;
    private _applyToolResultRewrite;
    private _applySpanReplace;
    /**
     * Emergency fallback when an upstream provider returns `CONTEXT_WINDOW_EXCEEDED`:
     * shadows the oldest balanced half of the editable surface so the session can
     * recover without losing the system prompt, initial task, or recent working turns.
     */
    private _performOverflowFallback;
    private _registerSystemPrompt;
    private _registerLifecycleHooks;
    private _registerCommands;
    private _resolveWorkingDirectory;
    private _estimateCurrentTokens;
}
export default ClmCompactionEngine;
//# sourceMappingURL=index.d.ts.map