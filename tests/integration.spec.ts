import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { LlmRuntime, CONTEXT_WINDOW_EXCEEDED_CODE, createMessage, createUserMessage, freezeMessage } from '@deepseek-ai/dsh-llm'
import type { AssistantMessage, SystemMessage, ToolCallId, ToolResultMessage } from '@deepseek-ai/dsh-llm'
import { SessionStore, SessionId, foldSurface } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import { executeToolBatch, ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import type { PostToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { CommandRuntime } from '@deepseek-ai/dsh-commands'
import type { CommandId } from '@deepseek-ai/dsh-commands'
import ClmCompactionEngine from '../src/index.js'
import type { ClmConfig } from '../src/index.js'

/** Build a lightweight fake Agent backed by a real DeepSeek Harness Session. */
function makeAgent(session: Session): Agent {
  return {
    id: session.id,
    session,
    options: { provider: 'mock', model: 'mock-model' },
    async runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
      return task(new AbortController().signal)
    },
  } as unknown as Agent
}

function appendSystemPrompt(session: Session, text: string): void {
  const sysMsg = createMessage({
    role: 'system',
    content: [{ type: 'text', text }],
    source: { kind: 'system-prompt' },
  }) as SystemMessage
  session.append('system/message', { turn: 1, step: 1, message: sysMsg }, { surfaceOp: 'append' })
}

function appendUserText(session: Session, text: string): void {
  const userMsg = createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
  session.append('user/message', userMsg, { surfaceOp: 'append' })
}

function appendToolExchange(
  session: Session,
  step: number,
  callIdStr: string,
  command: string,
  output: string,
  narration = `Running step ${step}`,
) {
  session.append('step/start', { turn: 1, step })
  const callId = brandString<ToolCallId>(callIdStr)
  const assistantMsg = createMessage({
    role: 'assistant',
    content: [
      ...narration ? [{ type: 'text' as const, text: narration }] : [],
      { type: 'tool-call', id: callId, name: 'bash', arguments: JSON.stringify({ command }) },
    ],
    source: { kind: 'model', provider: 'mock', model: 'mock-model' },
  }) as AssistantMessage
  session.append('assistant/message', {
    turn: 1,
    step,
    message: assistantMsg,
    stream: [],
  }, { surfaceOp: 'append' })

  const toolMsg = freezeMessage<ToolResultMessage>(createMessage({
    role: 'tool',
    toolCallId: callId,
    content: [{ type: 'text', text: output }],
    source: { kind: 'tool', callId },
    isError: false,
  }) as ToolResultMessage)
  const result = session.append('tool/result', {
    turn: 1,
    step,
    message: toolMsg,
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step })
  return result.seq
}

/** Minimal stub for workingDirectory so tests point directly to a temp workspace. */
class TestWorkingDirectory extends Service {
  constructor(ctx: Context, private readonly dir: string) {
    super(ctx, 'workingDirectory' as never)
  }
  async ensure(): Promise<string> {
    return this.dir
  }
}

async function createTestHarness(workspaceDir: string, clmConfig: ClmConfig = {}) {
  const ctx = new Context()
  ctx.plugin(LlmRuntime)
  ctx.plugin(SessionStore)
  ctx.plugin(SessionProjectionRegistry)
  ctx.plugin(SystemPrompt)
  ctx.plugin(TokenMeter)
  ctx.plugin(ToolsService)
  ctx.plugin(AgentRegistry)
  ctx.plugin(CommandRuntime)
  ctx.plugin(TestWorkingDirectory, workspaceDir)
  ctx.plugin(ClmCompactionEngine, clmConfig)

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for ctx.compaction')), 3000)
    ctx.inject(['compaction', 'commands', 'tools'], () => {
      clearTimeout(timer)
      resolve()
    })
  })

  const pipeline = new ToolExecutionPipeline(ctx)
  ctx.tools.setExecutor({
    describe: () => ({ schemas: ctx.tools.schemas() }),
    execute: input => executeToolBatch(input, pipeline, () => 1),
  })

  const clm = ctx.compaction as ClmCompactionEngine
  const session = ctx.sessions.create(SessionId('test-session-1'), {
    meta: { cwd: workspaceDir },
  })
  const agent = makeAgent(session)
  return { ctx, clm, session, agent }
}

describe('ClmCompactionEngine integration with real DeepSeek Harness services', () => {
  const tmpDirs: string[] = []
  const contexts: Context[] = []

  afterEach(async () => {
    for (const ctx of contexts.splice(0)) {
      await ctx.fiber.dispose()
    }
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('mounts as ctx.compaction, registers CLM system prompt, and mirrors selected turns', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-clm-int-'))
    tmpDirs.push(tmp)
    const { ctx, clm, session, agent } = await createTestHarness(tmp, {
      contextBudgetTokens: 32000,
      steeringInstruction: 'Always preserve exact file paths when compacting.',
    })
    contexts.push(ctx)

    appendSystemPrompt(session, 'Base system prompt')
    appendUserText(session, 'Initial user task: fix parser bug')
    appendToolExchange(session, 1, 'call-1', 'ls -la', 'file1.ts\nfile2.ts')

    const snapshot = await clm.refreshMirror(agent)
    expect(snapshot.protectCount).toBe(2) // system + initial user protected
    expect(snapshot.turns).toHaveLength(2) // assistant + tool result
    expect(snapshot.text).toContain('[[CTX_TURN 1 role=assistant]]')
    expect(snapshot.text).toContain('[tool-call: bash]')
    expect(snapshot.text).toContain('[[CTX_TURN 2 role=tool]]')
    expect(snapshot.text).toContain('file1.ts')
    expect(snapshot.text).not.toContain('Initial user task: fix parser bug')

    const assembly = await ctx.systemPrompt.assemble({ agent })
    const clmSection = assembly.sections.find(s => s.name === 'clm:context-as-a-file')
    expect(clmSection).toBeDefined()
    expect(clmSection?.text).toContain('.dsh/clm/LIVE_CTX_test-session-1.txt')
    expect(clmSection?.text).toContain('Always preserve exact file paths')
  })

  it.each(['fit', 'shrink'] as const)('keeps original tool messages when the mirror changes under %s', async editGate => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-clm-int-'))
    tmpDirs.push(tmp)
    const { ctx, clm, session, agent } = await createTestHarness(tmp, { editGate })
    contexts.push(ctx)
    appendSystemPrompt(session, 'System')
    appendUserText(session, 'List files')
    appendToolExchange(session, 1, 'call-1', 'ls', 'README.md and LICENSE')
    const snapshot = await clm.refreshMirror(agent)
    const { location } = clm.inspectSession(session)
    const originalMessages = session.deriveMessages()
    const originalNodes = [...session.surface.nodes]
    const originalSeq = session.seq

    fs.writeFileSync(location.absolutePath, snapshot.text.replace('README.md and LICENSE', 'README.md'))
    expect(clm.syncFromMirror(session, tmp).status).toBe('rejected')
    expect(session.seq).toBe(originalSeq)
    expect(session.surface.nodes).toEqual(originalNodes)
    expect(session.deriveMessages()).toEqual(originalMessages)
    expect(fs.readFileSync(location.absolutePath, 'utf8')).toBe(snapshot.text)
    expect(clm.inspectSession(session).stats.editsRejected).toBe(1)
  })

  it('restores a divergent mirror from the live session including later turns', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-clm-int-'))
    tmpDirs.push(tmp)
    const { ctx, clm, session, agent } = await createTestHarness(tmp)
    contexts.push(ctx)
    appendSystemPrompt(session, 'System')
    appendUserText(session, 'Review documentation')
    appendToolExchange(session, 1, 'call-1', 'ls', 'README.md')
    await clm.refreshMirror(agent)
    const { location } = clm.inspectSession(session)
    appendUserText(session, 'Also review the license')
    const messages = session.deriveMessages()
    fs.writeFileSync(location.absolutePath, 'Local draft note')

    expect(clm.syncFromMirror(session, tmp).status).toBe('rejected')
    expect(session.deriveMessages()).toEqual(messages)
    const restored = fs.readFileSync(location.absolutePath, 'utf8')
    expect(restored).toContain('Also review the license')
    expect(restored).not.toContain('Local draft note')
    expect(clm.syncFromMirror(session, tmp).status).toBe('unchanged')
  })

  it.each(['pre-step', 'post-execute', 'sync', 'compact'] as const)(
    'keeps an out-of-band note out of the model context via %s', async entry => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-clm-int-'))
      tmpDirs.push(tmp)
      const { ctx, clm, session, agent } = await createTestHarness(tmp, { contextBudgetTokens: 32000 })
      contexts.push(ctx)
      appendSystemPrompt(session, 'System')
      appendUserText(session, 'Inspect the workspace')
      appendToolExchange(session, 1, 'call-1', 'ls', 'README.md')
      const snapshot = await clm.refreshMirror(agent)
      const { location } = clm.inspectSession(session)
      const originalMessages = session.deriveMessages()
      const originalNodes = [...session.surface.nodes]
      const draft = 'Local draft note'
      fs.writeFileSync(location.absolutePath, draft)
      const signal = new AbortController().signal

      switch (entry) {
        case 'pre-step': {
          const decision = await ctx.waterfall(
            'agent/pre-step',
            { agent, messages: [], turn: 1, step: 2, signal, modelSelection: { provider: 'mock', model: 'mock-model' } },
            async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [] }),
          )
          expect(decision.kind).toBe('enter')
          if (decision.kind === 'enter') expect(JSON.stringify(decision.messages)).not.toContain(draft)
          break
        }
        case 'post-execute': {
          const exec = {
            callId: brandString<ToolCallId>('call-2'), name: 'bash', arguments: { command: 'ls' },
            agent, signal, token: Symbol('exec'),
          } as unknown as ToolExecution
          const result: ToolExecutionResult = { isError: false, value: {}, content: [] }
          const decision = await ctx.waterfall(
            'tools/post-execute', exec, result, async (): Promise<PostToolDecision> => ({ kind: 'accept' }),
          )
          expect(decision.kind).toBe('accept')
          expect(JSON.stringify(decision.additionalContexts)).toContain('[CLM context:')
          expect(JSON.stringify(decision.additionalContexts)).not.toContain(draft)
          break
        }
        case 'sync': {
          const command = ctx.commands.find(agent, 'clm')!
          const response = await command.handler({
            commandId: brandString<CommandId>('cmd-sync'), rawInput: 'sync', attachments: [], agent, signal,
          })
          expect(response.text).not.toContain(draft)
          break
        }
        case 'compact':
          await clm.compactNow(agent, signal)
          break
      }

      expect(session.surface.nodes).toEqual(originalNodes)
      expect(session.deriveMessages()).toEqual(originalMessages)
      expect(foldSurface(session.snapshotEvents()).nodes).toEqual(originalNodes)
      expect(fs.readFileSync(location.absolutePath, 'utf8')).toBe(snapshot.text)
    },
  )

  it.each(['manual', 'pressure'] as const)('reads a %s checkpoint through the registered tool', async trigger => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-clm-int-'))
    tmpDirs.push(tmp)
    const { ctx, session, agent, clm } = await createTestHarness(tmp, {
      contextBudgetTokens: 2000, reserveTokens: 0,
    })
    contexts.push(ctx)
    appendSystemPrompt(session, 'System')
    appendUserText(session, 'Inspect the log')
    const output = 'log entry\n'.repeat(1600)
    const resultSeq = appendToolExchange(session, 1, 'call-log', 'cat log.txt', output, '')
    const signal = new AbortController().signal
    await clm.refreshMirror(agent)

    if (trigger === 'manual') {
      const result = await clm.compactNow(agent, signal)
      expect(result?.shadowedSeqs).toContain(resultSeq)
    } else {
      await ctx.waterfall('agent/pre-step', {
        agent, messages: [], turn: 1, step: 2, signal, modelSelection: { provider: 'mock', model: 'mock-model' },
      }, async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [] }))
    }
    const messages = session.deriveMessages()
    expect(messages.map(message => message.role)).toEqual(['system', 'user', 'user'])
    const checkpoint = messages.at(-1)!
    expect(checkpoint.source.kind).toBe('compact-checkpoint')
    expect(checkpoint.content).toEqual([{ type: 'text', text: expect.stringContaining(`"resultSeq":${resultSeq}`) }])

    const seqAfterFold = session.seq
    const { results } = await ctx.tools.execute({ agent, signal, calls: [{
      type: 'tool-call', name: 'clm_read_tool_output', id: brandString<ToolCallId>('call-read'),
      arguments: JSON.stringify({ resultSeq }),
    }] })
    expect(results).toHaveLength(1)
    const read = results[0]!.result
    expect(read.isError).toBe(false)
    const content = read.content[0]
    expect(content?.type).toBe('text')
    if (content?.type !== 'text') throw new Error('Expected a text readback')
    const page = JSON.parse(content.text)
    expect(page).toMatchObject({ tool: 'bash', callId: 'call-log', resultSeq, offset: 0, isError: false })
    expect(page.nextOffset).toBeGreaterThan(0)
    expect(page.text).toBe(output.slice(0, page.nextOffset))
    await clm.refreshMirror(agent)
    expect(clm.syncFromMirror(session, tmp).status).toBe('unchanged')
    expect(session.seq).toBe(seqAfterFold)
  })

  it('preserves a long tool exchange when this agent cannot execute the checkpoint reader', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-clm-int-'))
    tmpDirs.push(tmp)
    const { ctx, session, agent, clm } = await createTestHarness(tmp)
    contexts.push(ctx)
    appendSystemPrompt(session, 'System')
    appendUserText(session, 'Inspect a log')
    appendToolExchange(session, 1, 'call-log', 'cat log.txt', 'log entry\n'.repeat(1600), '')
    const originalNodes = [...session.surface.nodes]
    const originalSeq = session.seq
    const executable = ToolsService.prototype.executable
    const mask = vi.spyOn(ToolsService.prototype, 'executable').mockImplementation(function (this: ToolsService, name, scope, toolSet) {
      if (name === 'clm_read_tool_output' && scope === agent) return undefined
      return executable.call(this, name, scope, toolSet)
    })
    try {
      expect(await clm.compactNow(agent, new AbortController().signal)).toBeNull()
      expect(session.seq).toBe(originalSeq)
      expect(session.surface.nodes).toEqual(originalNodes)
    } finally {
      mask.mockRestore()
    }
  })

  it('continues the step and keeps a readable manual checkpoint when mirror export is unavailable', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-clm-int-'))
    tmpDirs.push(tmp)
    fs.writeFileSync(path.join(tmp, 'occupied'), 'existing file')
    const { ctx, session, agent, clm } = await createTestHarness(tmp, { mirrorDir: 'occupied' })
    contexts.push(ctx)
    appendSystemPrompt(session, 'System')
    appendUserText(session, 'Inspect a log')
    const output = 'log entry\n'.repeat(1600)
    const resultSeq = appendToolExchange(session, 1, 'call-log', 'cat log.txt', output, '')
    const signal = new AbortController().signal
    const decision = await ctx.waterfall('agent/pre-step', {
      agent, messages: [], turn: 1, step: 2, signal, modelSelection: { provider: 'mock', model: 'mock-model' },
    }, async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [] }))
    expect(decision.kind).toBe('enter')
    expect(session.surface.nodes.at(-1)).toBe(resultSeq)
    expect(clm.syncFromMirror(session, tmp).status).toBe('unavailable')

    const folded = await clm.compactNow(agent, signal)
    expect(folded?.shadowedSeqs).toContain(resultSeq)
    const { results } = await ctx.tools.execute({ agent, signal, calls: [{
      type: 'tool-call', name: 'clm_read_tool_output', id: brandString<ToolCallId>('call-read'),
      arguments: JSON.stringify({ resultSeq }),
    }] })
    expect(results[0]?.result.isError).toBe(false)
    expect(results[0]?.result).toMatchObject({ value: { resultSeq, text: expect.stringContaining('log entry\n') } })
  })

  it.each([64000, 0])('leaves eligible results intact at low or unknown pressure (budget %i)', async budget => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-clm-int-'))
    tmpDirs.push(tmp)
    const { ctx, session, agent } = await createTestHarness(tmp, { contextBudgetTokens: budget, reserveTokens: 0 })
    contexts.push(ctx)
    appendSystemPrompt(session, 'System')
    appendUserText(session, 'Inspect the log')
    const resultSeq = appendToolExchange(session, 1, 'call-log', 'cat log.txt', 'log entry\n'.repeat(1600), '')
    const beforeSeq = session.seq
    await ctx.waterfall('agent/pre-step', {
      agent, messages: [], turn: 1, step: 2, signal: new AbortController().signal,
      modelSelection: { provider: 'mock', model: 'mock-model' },
    }, async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [] }))
    expect(session.seq).toBe(beforeSeq)
    expect(session.surface.nodes.at(-1)).toBe(resultSeq)
    expect(session.deriveMessages().at(-1)?.role).toBe('tool')
  })

  it('recovers from CONTEXT_WINDOW_EXCEEDED via overflow fallback and respects retry cap', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-clm-int-'))
    tmpDirs.push(tmp)
    const { ctx, clm, session, agent } = await createTestHarness(tmp, {
      overflowFallback: true,
      maxOverflowRetries: 1,
    })
    contexts.push(ctx)

    appendSystemPrompt(session, 'System')
    appendUserText(session, 'Long session')
    appendToolExchange(session, 1, 'call-1', 'cmd1', 'output 1 '.repeat(100))
    appendToolExchange(session, 2, 'call-2', 'cmd2', 'output 2 '.repeat(100))
    appendToolExchange(session, 3, 'call-3', 'cmd3', 'output 3 '.repeat(100))

    const beforeLen = session.surface.nodes.length
    const action1 = await ctx.waterfall(
      'agent/request-error',
      {
        agent,
        turn: 1,
        step: 4,
        provider: 'mock',
        failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE, message: 'context length exceeded' },
        retryPolicy: undefined,
        signal: new AbortController().signal,
      },
      async () => undefined,
    )
    expect(action1).toEqual({ kind: 'retry' })
    expect(session.surface.nodes.length).toBeLessThan(beforeLen)
    expect(clm.inspectSession(session).stats.overflowRecoveries).toBe(1)

    // Second consecutive overflow exceeds maxOverflowRetries=1 -> falls through to undefined.
    const action2 = await ctx.waterfall(
      'agent/request-error',
      {
        agent,
        turn: 1,
        step: 4,
        provider: 'mock',
        failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE, message: 'context length exceeded' },
        retryPolicy: undefined,
        signal: new AbortController().signal,
      },
      async () => undefined,
    )
    expect(action2).toBeUndefined()
  })

  it('supports /clm status, steer, sync commands and compactRegion', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-clm-int-'))
    tmpDirs.push(tmp)
    const { ctx, clm, session, agent } = await createTestHarness(tmp)
    contexts.push(ctx)

    appendSystemPrompt(session, 'System')
    appendUserText(session, 'Task')
    appendToolExchange(session, 1, 'call-1', 'ls', 'a\nb')
    await clm.refreshMirror(agent)

    const cmd = ctx.commands.find(agent, 'clm')
    expect(cmd).toBeDefined()

    const invoke = (rawInput: string) => cmd!.handler({
      commandId: brandString<CommandId>('cmd-1'),
      rawInput,
      attachments: [],
      agent,
      signal: new AbortController().signal,
    })

    const steerRes = await invoke('steer Compact after every completed subtask.')
    expect(steerRes.kind).toBe('success')
    expect(clm.inspectSession(session).steering).toBe('Compact after every completed subtask.')

    const statusRes = await invoke('status')
    expect(statusRes.kind).toBe('success')
    expect(statusRes.text).toContain('Compact after every completed subtask.')

    // Verify compactRegion contract works cleanly on balanced editable span.
    const editableNodes = session.surface.nodes.slice(2)
    const regionRes = await clm.compactRegion(editableNodes[0]!, editableNodes[1]!, agent)
    expect(regionRes.shadowedSeqs).toEqual(editableNodes)
    expect(foldSurface(session.snapshotEvents()).nodes).toEqual([...session.surface.nodes])
  })

  it('excludes an unanswered tool-call tail from the mirror', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-clm-int-'))
    tmpDirs.push(tmp)
    const { ctx, clm, session, agent } = await createTestHarness(tmp, {
      contextBudgetTokens: 32000,
    })
    contexts.push(ctx)

    appendSystemPrompt(session, 'System')
    appendUserText(session, 'Task')
    appendToolExchange(session, 1, 'call-1', 'cat big.txt', 'verbose '.repeat(250))

    // Append an in-flight assistant tool-call whose tool/result has NOT landed yet.
    session.append('step/start', { turn: 1, step: 2 })
    const inflightId = brandString<ToolCallId>('call-inflight')
    const inflightAssistant = createMessage({
      role: 'assistant',
      content: [
        { type: 'text', text: 'Editing context now' },
        { type: 'tool-call', id: inflightId, name: 'bash', arguments: '{"command":"edit"}' },
      ],
      source: { kind: 'model', provider: 'mock', model: 'mock-model' },
    }) as AssistantMessage
    const inflightEv = session.append('assistant/message', {
      turn: 1,
      step: 2,
      message: inflightAssistant,
      stream: [],
    }, { surfaceOp: 'append' })

    // Mirror must stop before the unbalanced in-flight assistant message.
    const snap = await clm.refreshMirror(agent)
    expect(snap.turns).toHaveLength(2)
    expect(snap.turns.some(t => t.seq === inflightEv.seq)).toBe(false)

    // The in-flight assistant message remains untouched at the surface tail!
    expect(session.surface.nodes.at(-1)).toBe(inflightEv.seq)
    expect(foldSurface(session.snapshotEvents()).nodes).toEqual([...session.surface.nodes])
  })
})
