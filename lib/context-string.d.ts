/**
 * Context-as-a-string serializer, tolerant parser, and prefix-preserving
 * minimal-diff surface planner for DeepSeek Harness sessions.
 *
 * Mirrors the official CLM `[[CTX_TURN N role=...]]` protocol while respecting
 * DeepSeek Harness invariants:
 * - Surface node 0 (`system/message`) is never replaced by a non-system node.
 * - Replacement boundaries are always aligned to tool-call / tool-result balance.
 * - Unchanged prefixes and suffixes stay untouched to maximize KV cache reuse
 *   and preserve native `assistant/message` + `tool/result` structure.
 */
import type { ContentBlock, Message } from '@deepseek-ai/dsh-llm';
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session';
/** One rendered editable turn mapped back to its durable session surface node. */
export interface RenderedTurn {
    /** 1-based display index inside the editable region. */
    readonly turnNumber: number;
    /** Index inside `session.surface.nodes`. */
    readonly surfaceIndex: number;
    /** Durable event sequence in the session log. */
    readonly seq: SessionSeq;
    /** Event type (`user/message`, `assistant/message`, `tool/result`, `developer/message`, `system/message`). */
    readonly eventType: SessionEvent['type'];
    /** Display role emitted in `[[CTX_TURN N role=<role>]]`. */
    readonly role: string;
    /** Rendered body text (trimmed for comparison). */
    readonly body: string;
}
/** Complete snapshot of the mirrored editable surface region. */
export interface EditableSurfaceSnapshot {
    /** Number of leading surface nodes protected outside the mirror file. */
    readonly protectCount: number;
    /** Exclusive upper surface index captured in this snapshot (trailing unbalanced tool calls are excluded). */
    readonly editableEndExclusive: number;
    /** Surface replaceGeneration when this snapshot was rendered. */
    readonly replaceGeneration: number;
    /** Surface contentGeneration when this snapshot was rendered. */
    readonly contentGeneration: number;
    /** Ordered turns rendered into the mirror file. */
    readonly turns: readonly RenderedTurn[];
    /** Exact UTF-8 text written to the mirror file. */
    readonly text: string;
    /** SHA-256 hex digest of `text` for fast change detection. */
    readonly sha256: string;
}
/** One parsed section recovered from an arbitrarily-edited mirror file. */
export interface ParsedSection {
    /** Role label preserved from the header (including emergent custom roles such as `notes`). */
    readonly role: string;
    /** Trimmed body text. */
    readonly body: string;
}
/** Concrete, validated mutation plan against the current DeepSeek Harness session surface. */
export type SurfaceSyncPlan = {
    readonly kind: 'noop';
} | {
    /** Single `tool/result` edited in place: preserves its paired `assistant/message` and surrounding KV cache. */
    readonly kind: 'tool-result-rewrite';
    readonly seq: SessionSeq;
    readonly surfaceIndex: number;
    readonly newText: string;
} | {
    /** Minimal balanced span replacement via `compaction/prune` + replacement `user/message`. */
    readonly kind: 'span-replace';
    readonly startSeq: SessionSeq;
    readonly endSeq: SessionSeq;
    readonly shadowedSeqs: readonly SessionSeq[];
    readonly replacementText: string;
    /** Number of unchanged leading editable turns whose KV cache prefix stays intact. */
    readonly preservedPrefixTurns: number;
    /** Number of unchanged trailing editable turns kept verbatim. */
    readonly preservedSuffixTurns: number;
};
export declare function sha256Hex(text: string): string;
/** Serialize one `ContentBlock` into human- and code-editable plain text. */
export declare function renderContentBlock(block: ContentBlock): string;
/** Render a projected `Message` into editable body text. */
export declare function renderMessageBody(message: Message): string;
/**
 * Determine how many leading surface nodes stay pinned outside the editable file.
 * - Surface node 0 is ALWAYS protected when it is a `system/message` (enforced by dsh surface rules).
 * - When `protectInitialUser` is true, also pin up through the first human `user/message`
 *   so the original task contract stays intact across aggressive compactions.
 */
export declare function computeProtectCount(session: Session, protectInitialUser: boolean): number;
/**
 * Find the largest surface prefix length `<= nodes.length` whose trailing cut is
 * tool-pairing balanced. During an active tool call batch, the in-flight
 * `assistant/message` sits at the tail without its `tool/result` yet and is
 * automatically excluded from the editable mirror until its results land.
 */
export declare function findBalancedEditableEnd(session: Session, protectCount: number): number;
/**
 * Render the editable portion of a session's current surface into the CLM
 * headered text format.
 */
export declare function renderEditableSurface(session: Session, options: {
    readonly protectInitialUser: boolean;
}): EditableSurfaceSnapshot;
/**
 * Tolerantly parse an arbitrarily-edited mirror file back into ordered sections.
 * - Preserves surviving `[[CTX_TURN N role=<role>]]` headers (including custom roles like `notes`).
 * - Turns stray leading/headerless text into a `user` section.
 * - Drops empty turns (emptying a turn's body removes it).
 */
export declare function parseEditedContext(editedText: string): ParsedSection[];
/** Render a slice of edited sections into one clean replacement text payload. */
export declare function formatReplacementSections(sections: readonly ParsedSection[]): string;
/**
 * Compute the minimal valid DeepSeek Harness surface replacement plan that
 * realizes the agent's edits to the mirror file while preserving the longest
 * untouched prefix and suffix and maintaining tool-call/result balance.
 */
export declare function planSurfaceSync(snapshot: EditableSurfaceSnapshot, editedText: string, session: Session): SurfaceSyncPlan;
//# sourceMappingURL=context-string.d.ts.map