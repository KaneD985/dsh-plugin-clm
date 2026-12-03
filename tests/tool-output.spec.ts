import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CompactionId } from '@deepseek-ai/dsh-compaction'
import { createMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm'
import type { AssistantMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { Session, SessionId, foldSurface } from '@deepseek-ai/dsh-session'
import { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import { describe, expect, it, vi } from 'vitest'
import { foldToolOutput, readToolOutput, registerToolOutputTools } from '../src/tool-output.js'

const ctx = { tokenMeter: { estimateMessage: TokenMeter.prototype.estimateMessage } } as Context

function appendPair(session: Session, text: string, tool = 'read_file', narration = '', args = '{}', dispatchName?: string) {
  const callId = brandString<ToolCallId>(`call-${session.surface.nodes.length}`)
  const message = createMessage({
    role: 'assistant',
    source: { kind: 'model', provider: 'mock', model: 'mock' },
    content: [
      ...narration ? [{ type: 'text' as const, text: narration }] : [],
      { type: 'tool-call', id: callId, name: tool, arguments: args },
    ],
  }) as AssistantMessage
  const call = session.append('assistant/message', { turn: 1, step: 1, stream: [], message }, { surfaceOp: 'append' })
  const dispatch = dispatchName === undefined ? undefined : session.append('tool/call', {
    turn: 1, step: 1, callId, name: dispatchName, arguments: args,
  })
  const result = session.append('tool/result', {
    turn: 1, step: 1, message: createToolResultMessage({ callId, content: [{ type: 'text', text }], isError: true }),
  }, { surfaceOp: 'append', ...(dispatch && { sourceEventSeqs: [dispatch.seq] }) })
  return { call, result }
}

describe('host tool-output folding', () => {
  it('archives the largest eligible pair and pages its exact text after replay', () => {
    const session = Session.create(SessionId('fold'))
    const small = appendPair(session, 'small output '.repeat(200))
    const original = 'x'.repeat(2047) + '😀' + '\r\nlog '.repeat(1300)
    const large = appendPair(session, original, 'read_file', '', '{}', 'read_file')
    const folded = foldToolOutput(ctx, session, 0)
    expect(folded?.shadowedSeqs).toEqual([large.call.seq, large.result.seq])
    expect(session.surface.nodes).toContain(small.result.seq)
    const checkpoint = session.deriveMessages().at(-1)
    expect(checkpoint?.role).toBe('user')
    expect(checkpoint?.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('clm_read_tool_output') })
    expect(JSON.stringify(checkpoint)).toContain('error')
    expect(foldSurface(session.snapshotEvents()).nodes).toEqual(session.surface.nodes)
    const restored = Session.create(session.id, session.snapshotEvents())
    let text = ''
    let offset: number | null = 0
    while (offset !== null) {
      const page = readToolOutput(restored, large.result.seq, offset)
      expect(page.text.length).toBeLessThanOrEqual(2048)
      expect(page.text.isWellFormed()).toBe(true)
      text += page.text
      offset = page.nextOffset
    }
    expect(text).toBe(original)
    expect(() => readToolOutput(restored, large.result.seq, original.length + 1)).toThrow()
    expect(() => readToolOutput(restored, small.result.seq)).toThrow()
    expect(() => readToolOutput(Session.create(SessionId('other')), large.result.seq)).toThrow()
  })

  it('keeps protected, narrated, readback, and small exchanges on the surface', () => {
    const session = Session.create(SessionId('ineligible'))
    const long = 'original text '.repeat(900)
    appendPair(session, long)
    appendPair(session, long, 'bash', 'Keep this finding')
    appendPair(session, long, 'clm_read_tool_output')
    appendPair(session, long, 'run_code')
    appendPair(session, 'ok')
    const before = [...session.surface.nodes]
    expect(foldToolOutput(ctx, session, 2)).toBeNull()
    expect(session.surface.nodes).toEqual(before)
  })

  it('declines a legacy replacement result, even when its body matches the original', () => {
    const session = Session.create(SessionId('legacy'))
    const { result } = appendPair(session, 'long output '.repeat(1000))
    const replacement = session.append('tool/result', result.data, {
      surfaceOp: { op: 'replace', startSeq: result.seq, endSeq: result.seq }, sourceEventSeqs: [result.seq],
    })
    expect(foldToolOutput(ctx, session, 0)).toBeNull()
    expect(() => readToolOutput(session, result.seq)).toThrow()
    expect(() => readToolOutput(session, replacement.seq)).toThrow()
  })

  it('preserves large call arguments when the output itself saves too little', () => {
    const session = Session.create(SessionId('large-call'))
    const { call, result } = appendPair(session, 'ok', 'write_file', '', JSON.stringify({ text: 'data '.repeat(2000) }))
    expect(foldToolOutput(ctx, session, 0)).toBeNull()
    expect(session.surface.nodes).toEqual([call.seq, result.seq])
  })

  it('checks the dispatched tool name when the native result cites a call event', () => {
    const session = Session.create(SessionId('dispatch'))
    appendPair(session, 'log '.repeat(2000), 'read_file', '', '{}', 'read_reference')
    expect(foldToolOutput(ctx, session, 0)).toBeNull()
  })

  it('uses the active turn and respects an outstanding compaction lock', () => {
    const session = Session.create(SessionId('lifecycle'))
    session.append('turn/start', { turn: 7 })
    appendPair(session, 'long '.repeat(1200))
    const lifecycle = { compactionId: brandString<CompactionId>('existing'), turn: 7 }
    session.append('compaction/start', lifecycle)
    expect(foldToolOutput(ctx, session, 0)).toBeNull()
    session.append('compaction/end', lifecycle)
    const fold = foldToolOutput(ctx, session, 0)!
    expect(session.eventAt(fold.startSeq)?.data).toMatchObject({ compactionId: fold.compactionId, turn: 7 })
    expect(session.eventAt(fold.endSeq)?.data).toMatchObject({ compactionId: fold.compactionId, turn: 7 })
    session.append('turn/end', { turn: 7, reason: { kind: 'interrupted' } })
    appendPair(session, 'more '.repeat(1200))
    const idle = foldToolOutput(ctx, session, 0)!
    expect(session.eventAt(idle.startSeq)?.data).toMatchObject({ turn: null })
  })

  it.each(['compaction/summary', 'compaction/end'] as const)('closes once when %s fails', (failAt) => {
    const session = Session.create(SessionId('failure'))
    session.append('turn/start', { turn: 1 })
    appendPair(session, 'long '.repeat(1200))
    const append = session.append
    const spy = vi.spyOn(session, 'append').mockImplementation(function (type, ...args) {
      if (type === failAt) throw new Error('storage unavailable')
      return Reflect.apply(append, session, [type, ...args])
    })
    expect(() => foldToolOutput(ctx, session, 0)).toThrow('storage unavailable')
    const endings = spy.mock.calls.filter(([type]) => type === 'compaction/end')
    expect(endings).toHaveLength(1)
    if (failAt === 'compaction/summary') {
      expect(endings[0]![1]).toMatchObject({ turn: 1, error: 'storage unavailable' })
    }
  })

  it('keeps multi-call batches and structured tool results intact', () => {
    const session = Session.create(SessionId('batch'))
    const callIds = ['left', 'right'].map(id => brandString<ToolCallId>(id))
    const message = createMessage({
      role: 'assistant', source: { kind: 'model', provider: 'mock', model: 'mock' },
      content: callIds.map(id => ({ type: 'tool-call', id, name: 'read_file', arguments: '{}' })),
    }) as AssistantMessage
    session.append('assistant/message', { turn: 1, step: 1, stream: [], message }, { surfaceOp: 'append' })
    const long = 'output '.repeat(2000)
    for (const callId of callIds) {
      session.append('tool/result', {
        turn: 1, step: 1, message: createToolResultMessage({ callId, content: [{ type: 'text', text: long }], isError: false }),
      }, { surfaceOp: 'append' })
    }
    const callId = brandString<ToolCallId>('multi-block')
    session.append('assistant/message', {
      turn: 1, step: 2, stream: [], message: createMessage({
        role: 'assistant', source: message.source,
        content: [{ type: 'tool-call', id: callId, name: 'read_file', arguments: '{}' }],
      }) as AssistantMessage,
    }, { surfaceOp: 'append' })
    session.append('tool/result', {
      turn: 1, step: 2, message: createToolResultMessage({
        callId, content: [{ type: 'text', text: 'header' }, { type: 'text', text: long }], isError: false,
      }),
    }, { surfaceOp: 'append' })
    const before = [...session.surface.nodes]
    expect(foldToolOutput(ctx, session, 0)).toBeNull()
    expect(session.surface.nodes).toEqual(before)
  })

  it('registers a session-scoped reader that renders host metadata and original text for the model', async () => {
    const session = Session.create(SessionId('registered'))
    const { result } = appendPair(session, 'saved text '.repeat(350))
    foldToolOutput(ctx, session, 0)
    let reader: ToolDefinition | undefined
    const registered = registerToolOutputTools({ tools: { register(tool: ToolDefinition) { reader = tool } } } as Context)
    expect(registered).toBe(reader)
    expect(reader?.name).toBe('clm_read_tool_output')
    const args = { resultSeq: result.seq }
    const run = { signal: new AbortController().signal, agent: { session } } as ToolRunContext
    const page = await reader!.execute(args, run)
    expect(page).toMatchObject({ tool: 'read_file', isError: true, nextOffset: 2048 })
    const expectedPage = readToolOutput(session, result.seq)
    expect(page).toEqual(expectedPage)
    expect(reader!.output.render(args, expectedPage)).toEqual([{ type: 'text', text: JSON.stringify(page) }])
    await expect(reader!.execute(args, { ...run, agent: undefined })).rejects.toThrow('active conversation')
  })
})
