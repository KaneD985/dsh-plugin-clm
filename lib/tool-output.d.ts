import type { Context } from '@deepseek-ai/cordis';
import type { CompactionResult } from '@deepseek-ai/dsh-compaction';
import type { Session } from '@deepseek-ai/dsh-session';
/** Replace one balanced exchange with a host checkpoint, choosing the greatest estimated saving. */
export declare function foldToolOutput(ctx: Context, session: Session, protectCount: number, sourceCommandId?: CompactionResult['sourceCommandId']): CompactionResult | null;
/** Resolve only a live host-created fold in this session. No caller-controlled path or session id. */
export declare function readToolOutput(session: Session, resultSeq: number, offset?: number): {
    resultSeq: number;
    tool: string;
    callId: import("@deepseek-ai/dsh-llm").ToolCallId;
    isError: boolean | null;
    offset: number;
    nextOffset: number | null;
    text: string;
};
export declare function registerToolOutputTools(ctx: Context): import("@deepseek-ai/dsh-tools").ToolDefinition;
//# sourceMappingURL=tool-output.d.ts.map