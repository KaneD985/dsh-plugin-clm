import { randomUUID } from 'node:crypto';
import { brandString } from '@deepseek-ai/dsh-brand';
import { compactCheckpointSource, toolPairingBalancedAfter, toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { SessionSeq } from '@deepseek-ai/dsh-session';
import { defineTool, RUN_CODE_NAME } from '@deepseek-ai/dsh-tools';
const READ_TOOL = 'clm_read_tool_output';
const FOLD_MODEL = 'clm-tool-fold';
const PAGE_SIZE = 2048;
const MIN_TOKENS_SAVED = 256;
function originalExchange(session, callSeq, resultSeq) {
    const assistant = session.eventAt(callSeq);
    const result = session.eventAt(resultSeq);
    if (assistant?.type !== 'assistant/message' || assistant.surfaceOp !== 'append'
        || result?.type !== 'tool/result' || result.surfaceOp !== 'append'
        || result.data.step !== assistant.data.step || result.data.turn !== assistant.data.turn)
        return;
    const callMessage = assistant.data.message;
    const resultMessage = result.data.message;
    // A projection may redact or otherwise supersede the original. Never disclose the underlying bytes.
    if (session.deriveEventMessage(assistant) !== callMessage || session.deriveEventMessage(result) !== resultMessage)
        return;
    const blocks = callMessage.content.filter(block => block.type !== 'text' || block.text.length > 0);
    const call = blocks[0];
    const body = resultMessage.content[0];
    if (blocks.length !== 1 || call?.type !== 'tool-call' || call.name === READ_TOOL || call.name === RUN_CODE_NAME
        || resultMessage.source.kind !== 'tool'
        || call.id !== resultMessage.toolCallId || call.id !== resultMessage.source.callId
        || resultMessage.content.length !== 1 || body?.type !== 'text')
        return;
    // Native dispatch cites the tool/call record. Older append-only results can rely on the paired call id.
    if (result.sourceEventSeqs !== undefined) {
        const [dispatchSeq] = result.sourceEventSeqs;
        if (result.sourceEventSeqs.length !== 1 || dispatchSeq === undefined)
            return;
        const dispatch = session.eventAt(dispatchSeq);
        if (dispatch?.type !== 'tool/call' || dispatch.data.callId !== call.id || dispatch.data.name !== call.name
            || dispatch.data.step !== result.data.step || dispatch.data.turn !== result.data.turn)
            return;
    }
    return { call, callMessage, resultMessage, text: body.text };
}
/** The latest turn owns this fold. A lock inherited across a constructor seed boundary is stale. */
function foldOwner(session) {
    let turn;
    let lockReleased = false;
    for (let i = session.seq - 1; i >= 0; i--) {
        const event = session.eventAt(SessionSeq(i));
        if (!lockReleased) {
            if (event?.type === 'compaction/start')
                return undefined;
            if (event?.type === 'compaction/end' || event?.type === 'session/end-seed')
                lockReleased = true;
        }
        if (turn === undefined) {
            if (event?.type === 'turn/start')
                turn = event.data.turn;
            else if (event?.type === 'turn/end')
                turn = null;
        }
        if (turn !== undefined && lockReleased)
            break;
    }
    return { turn: turn ?? null };
}
/** Replace one balanced exchange with a host checkpoint, choosing the greatest estimated saving. */
export function foldToolOutput(ctx, session, protectCount, sourceCommandId) {
    const nodes = session.surface.nodes;
    const compactionId = brandString(randomUUID());
    const source = compactCheckpointSource(compactionId, sourceCommandId);
    let best;
    for (let i = protectCount; i + 1 < nodes.length; i++) {
        const start = nodes[i];
        const end = nodes[i + 1];
        const pair = originalExchange(session, start, end);
        if (!pair)
            continue;
        const status = pair.resultMessage.isError === undefined ? 'unreported' : pair.resultMessage.isError ? 'error' : 'success';
        const summary = [{
                type: 'text',
                text: `[CLM host checkpoint] Folded tool ${JSON.stringify(pair.call.name)}, call ${JSON.stringify(pair.call.id)}, status ${status}. Original output omitted. Read it with ${READ_TOOL}({"resultSeq":${end}}).`,
            }];
        const resultTokens = ctx.tokenMeter.estimateMessage(pair.resultMessage);
        const checkpointTokens = ctx.tokenMeter.estimateMessage(createUserMessage({ source, content: summary }));
        if (resultTokens - checkpointTokens < MIN_TOKENS_SAVED)
            continue;
        const shadowedTokenCount = ctx.tokenMeter.estimateMessage(pair.callMessage) + resultTokens;
        const saved = shadowedTokenCount - checkpointTokens;
        if ((!best || saved > best.saved) && toolPairingBalancedBefore(session, start) && toolPairingBalancedAfter(session, end)) {
            best = { start, end, summary, shadowedTokenCount, saved };
        }
    }
    if (!best)
        return null;
    const { start, end, summary, shadowedTokenCount } = best;
    const shadowedSeqs = [start, end];
    const shadowedRange = { start, end };
    const identity = { compactionId, ...(sourceCommandId === undefined ? {} : { sourceCommandId }) };
    const owner = foldOwner(session);
    if (!owner)
        return null;
    const lifecycle = { ...identity, ...owner };
    const startEvent = session.append('compaction/start', lifecycle);
    let summarySeq;
    try {
        summarySeq = session.append('compaction/summary', {
            ...identity, summary, shadowedSeqs, shadowedRange, shadowedTokenCount, provider: 'clm', model: FOLD_MODEL,
        }).seq;
        session.append('user/message', createUserMessage({ source, content: summary }), {
            surfaceOp: { op: 'replace', startSeq: start, endSeq: end },
            sourceEventSeqs: [startEvent.seq, summarySeq, start, end],
        });
    }
    catch (error) {
        session.append('compaction/end', { ...lifecycle, error: error instanceof Error ? error.message : String(error) });
        throw error;
    }
    const endEvent = session.append('compaction/end', lifecycle);
    return { ...identity, startSeq: startEvent.seq, summarySeq, endSeq: endEvent.seq, summary, shadowedSeqs, shadowedRange, shadowedTokenCount };
}
function splitsSurrogatePair(text, offset) {
    const prev = text.charCodeAt(offset - 1);
    const next = text.charCodeAt(offset);
    return prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
}
/** Resolve only a live host-created fold in this session. No caller-controlled path or session id. */
export function readToolOutput(session, resultSeq, offset = 0) {
    const target = SessionSeq(resultSeq);
    for (const seq of session.surface.nodes) {
        const checkpoint = session.eventAt(seq);
        if (checkpoint?.type !== 'user/message' || checkpoint.surfaceOp === 'append'
            || checkpoint.surfaceOp.endSeq !== target || checkpoint.data.source.kind !== 'compact-checkpoint'
            || session.deriveEventMessage(checkpoint) !== checkpoint.data)
            continue;
        // The DSH shadow-price protocol records the owning summary immediately before its replacement.
        const summary = session.eventAt(SessionSeq(seq - 1));
        const start = checkpoint.surfaceOp.startSeq;
        if (summary?.type !== 'compaction/summary' || summary.data.model !== FOLD_MODEL || summary.data.provider !== 'clm'
            || summary.data.compactionId !== checkpoint.data.source.compactionId
            || summary.data.shadowedSeqs.length !== 2 || summary.data.shadowedSeqs[0] !== start
            || summary.data.shadowedSeqs[1] !== target)
            continue;
        const pair = originalExchange(session, start, target);
        if (!pair)
            break;
        const { text } = pair;
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length || splitsSurrogatePair(text, offset)) {
            throw new Error('Invalid text page offset. Use the nextOffset returned by the previous page.');
        }
        let end = Math.min(offset + PAGE_SIZE, text.length);
        if (splitsSurrogatePair(text, end))
            end -= 1;
        return {
            resultSeq, tool: pair.call.name, callId: pair.call.id, isError: pair.resultMessage.isError ?? null,
            offset, nextOffset: end < text.length ? end : null, text: text.slice(offset, end),
        };
    }
    throw new Error('No readable CLM tool-output checkpoint for this result in the current session.');
}
export function registerToolOutputTools(ctx) {
    const reader = defineTool({
        name: READ_TOOL,
        description: 'Read original tool output referenced by a CLM host checkpoint in the current conversation. For another page, use the returned nextOffset.',
        parameters: {
            resultSeq: { type: 'integer', required: true, description: 'Result event number from the checkpoint.' },
            offset: { type: 'integer', description: 'UTF-16 offset from the preceding page. Defaults to zero.' },
        },
        isConcurrencySafe: () => true,
        output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
        async execute(args, exec) {
            exec.signal.throwIfAborted();
            if (exec.agent === undefined)
                throw new Error('This tool requires an active conversation.');
            return readToolOutput(exec.agent.session, args.resultSeq, args.offset);
        },
    });
    ctx.tools.register(reader);
    return reader;
}
//# sourceMappingURL=tool-output.js.map