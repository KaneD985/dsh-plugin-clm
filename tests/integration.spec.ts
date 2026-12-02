import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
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
): void {
  session.append('step/start', { turn: 1, step })
  const callId = brandString<ToolCallId>(callIdStr)
  const assistantMsg = createMessage({
    role: 'assistant',
    content: [
      { type: 'text', text: `Running step ${step}` },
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
  session.append('tool/result', {
    turn: 1,
    step,
    message: toolMsg,
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step })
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

  ctx.tools.setExecutor({
    describe: () => ({ schemas: [] }),
    execute: async () => ({ results: [], additionalContexts: [], concludesTurn: false }),
  } as never)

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

  it('mounts as ctx.compaction, registers CLM system prompt, and mirrors editable turns', async () => {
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

  it('performs 1-to-1 in-place tool/result rewrite without touching paired assistant message', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-clm-int-'))
    tmpDirs.push(tmp)
    const { ctx, clm, session, agent } = await createTestHarness(tmp, {
      contextBudgetTokens: 32000,
    })
    contexts.push(ctx)

    appendSystemPrompt(session, 'System')
    appendUserText(session, 'Find failing test')
    appendToolExchange(session, 1, 'call-1', 'cat huge.log', 'ERROR line\n' + 'noise line '.repeat(400))
    appendToolExchange(session, 2, 'call-2', 'echo ok', 'ok')

    await clm.refreshMirror(agent)
    const { location } = clm.inspectSession(session)
    const beforeSurfaceNodes = [...session.surface.nodes]
    const beforeTokens = ctx.tokenMeter.measure(session).totalTokens

    // Model edits ONLY turn 2 (the huge tool output) via bash/python.
    const original = fs.readFileSync(location.absolutePath, 'utf8')
    const edited = original.replace(
      /(\[\[CTX_TURN 2 role=tool\]\]\n)[\s\S]*?(?=\n\n\[\[CTX_TURN 3)/,
      '$1[trimmed log: 1 ERROR line found]',
    )
    fs.writeFileSync(location.absolutePath, edited, 'utf8')

    const outcome = clm.syncFromMirror(session, tmp)
    expect(outcome.status).toBe('applied')
    expect(outcome.plan?.kind).toBe('tool-result-rewrite')

    const afterTokens = ctx.tokenMeter.measure(session).totalTokens
    expect(afterTokens).toBeLessThan(beforeTokens)

    // Verify surface length stayed identical and surrounding nodes kept exact seqs (prefix preserved!).
    expect(session.surface.nodes.length).toBe(beforeSurfaceNodes.length)
    expect(session.surface.nodes[0]).toBe(beforeSurfaceNodes[0])
    expect(session.surface.nodes[1]).toBe(beforeSurfaceNodes[1])
    expect(session.surface.nodes[2]).toBe(beforeSurfaceNodes[2]) // paired assistant untouched!
    expect(session.surface.nodes[4]).toBe(beforeSurfaceNodes[4]) // later turns untouched!

    // Verify canonical replay via dsh's official foldSurface passes with zero errors.
    const folded = foldSurface(session.snapshotEvents())
    expect(folded.nodes).toEqual([...session.surface.nodes])
  })

  it('performs prefix- and suffix-preserving balanced span replacement for multi-turn rewrites', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-clm-int-'))
    tmpDirs.push(tmp)
    const { ctx, clm, session, agent } = await createTestHarness(tmp, {
      contextBudgetTokens: 32000,
    })
    contexts.push(ctx)

    appendSystemPrompt(session, 'System')
    appendUserText(session, 'Refactor module')
    // Turn 1-2: keep untouched (prefix)
    appendToolExchange(session, 1, 'call-1', 'git status', 'clean tree')
    // Turn 3-6: bulky exploration turns to compact into one custom `role=notes` block
    appendToolExchange(session, 2, 'call-2', 'grep -rn foo src/', 'match '.repeat(300))
    appendToolExchange(session, 3, 'call-3', 'grep -rn bar src/', 'other '.repeat(300))
    // Turn 7-8: keep untouched (suffix)
    appendToolExchange(session, 4, 'call-4', 'pnpm test', '3 passed')

    await clm.refreshMirror(agent)
    const { location } = clm.inspectSession(session)
    const originalNodes = [...session.surface.nodes]
    const original = fs.readFileSync(location.absolutePath, 'utf8')

    // Collapse turns 3..6 into a single emergent `role=notes` block while keeping turns 1..2 and 7..8.
    const edited = original.replace(
      /\[\[CTX_TURN 3 role=assistant\]\][\s\S]*?(?=\n\n\[\[CTX_TURN 7 role=assistant\]\])/,
      '[[CTX_TURN 3 role=notes]]\nEXPLORATION SUMMARY: foo is in src/a.ts:12; bar is unused.',
    )
    fs.writeFileSync(location.absolutePath, edited, 'utf8')

    const outcome = clm.syncFromMirror(session, tmp)
    expect(outcome.status).toBe('applied')
    expect(outcome.plan?.kind).toBe('span-replace')
    if (outcome.plan?.kind === 'span-replace') {
      expect(outcome.plan.preservedPrefixTurns).toBe(2) // turns 1-2 kept for KV cache!
      expect(outcome.plan.preservedSuffixTurns).toBe(2) // turns 7-8 kept verbatim!
      expect(outcome.plan.shadowedSeqs.length).toBe(4)  // turns 3-6 replaced
    }

    // Protected prefix (nodes 0,1) + preserved editable prefix (nodes 2,3) keep exact seqs.
    expect(session.surface.nodes.slice(0, 4)).toEqual(originalNodes.slice(0, 4))
    // Preserved suffix (last 2 nodes) keep exact seqs.
    expect(session.surface.nodes.slice(-2)).toEqual(originalNodes.slice(-2))
    // Total surface nodes dropped from 10 to 7 (4 turns collapsed into 1).
    expect(session.surface.nodes.length).toBe(7)

    // Verify canonical foldSurface replay succeeds and original append-only log retains all raw events.
    const allEvents = session.snapshotEvents()
    const folded = foldSurface(allEvents)
    expect(folded.nodes).toEqual([...session.surface.nodes])
    expect(allEvents.length).toBeGreaterThan(originalNodes.length)
  })

  it('rejects context growth under shrink gate and reverts the mirror file on disk', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-clm-int-'))
    tmpDirs.push(tmp)
    const { ctx, clm, session, agent } = await createTestHarness(tmp, {
      editGate: 'shrink',
      contextBudgetTokens: 32000,
    })
    contexts.push(ctx)

    appendSystemPrompt(session, 'System')
    appendUserText(session, 'Task')
    appendToolExchange(session, 1, 'call-1', 'echo hi', 'hi')

    const beforeSnap = await clm.refreshMirror(agent)
    const { location } = clm.inspectSession(session)
    const beforeGen = session.surface.replaceGeneration

    // Model accidentally inflates the file instead of shrinking.
    fs.writeFileSync(location.absolutePath, beforeSnap.text + '\n' + 'bloated '.repeat(500), 'utf8')

    const outcome = clm.syncFromMirror(session, tmp)
    expect(outcome.status).toBe('rejected')
    expect(outcome.note).toContain('Edit reverted')
    expect(session.surface.replaceGeneration).toBe(beforeGen)
    // Disk file must be rolled back to the last valid snapshot.
    expect(fs.readFileSync(location.absolutePath, 'utf8')).toBe(beforeSnap.text)
    expect(clm.inspectSession(session).stats.editsRejected).toBe(1)
  })

  it('detects edits automatically in tools/post-execute and attaches feedback + gauge', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-clm-int-'))
    tmpDirs.push(tmp)
    const { ctx, clm, session, agent } = await createTestHarness(tmp, {
      contextBudgetTokens: 32000,
    })
    contexts.push(ctx)

    appendSystemPrompt(session, 'System')
    appendUserText(session, 'Investigate')
    appendToolExchange(session, 1, 'call-1', 'cat data.txt', 'data '.repeat(300))

    // Run agent/pre-step hook so mirror is refreshed before model turn.
    const preDecision = await ctx.waterfall(
      'agent/pre-step',
      {
        agent,
        messages: [],
        turn: 1,
        step: 2,
        signal: new AbortController().signal,
        modelSelection: { provider: 'mock', model: 'mock-model' },
      },
      async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [] }),
    )
    expect(preDecision.kind).toBe('enter')

    // Simulate model editing the mirror during a bash tool execution.
    const { location } = clm.inspectSession(session)
    fs.writeFileSync(location.absolutePath, '[[CTX_TURN 1 role=notes]]\nData checked and summarized.\n', 'utf8')

    const exec = {
      callId: brandString<ToolCallId>('call-edit'),
      name: 'bash',
      arguments: { command: 'python3 compact.py' },
      agent,
      signal: new AbortController().signal,
      token: Symbol('exec'),
    } as unknown as ToolExecution
    const result: ToolExecutionResult = {
      isError: false,
      value: { stdout: '' },
      content: [{ type: 'text', text: '' }],
    }

    const postDecision = await ctx.waterfall(
      'tools/post-execute',
      exec,
      result,
      async (): Promise<PostToolDecision> => ({ kind: 'accept' }),
    )

    expect(postDecision.kind).toBe('accept')
    expect(postDecision.additionalContexts?.length).toBe(1)
    const feedbackText = postDecision.additionalContexts?.[0]?.content
      .map(b => (b.type === 'text' ? b.text : ''))
      .join('\n')
    expect(feedbackText).toContain('Edit synced')
    expect(feedbackText).toContain('[CLM context:')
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

  it('excludes an in-flight unanswered tool-call tail from mirror edits to preserve tool pairing', async () => {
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

    // Editing the earlier turns while the in-flight tool call is still open succeeds cleanly.
    const { location } = clm.inspectSession(session)
    fs.writeFileSync(location.absolutePath, '[[CTX_TURN 1 role=notes]]\nCompact summary of big.txt\n', 'utf8')
    const outcome = clm.syncFromMirror(session, tmp)
    expect(outcome.status).toBe('applied')

    // The in-flight assistant message remains untouched at the surface tail!
    expect(session.surface.nodes.at(-1)).toBe(inflightEv.seq)
    expect(foldSurface(session.snapshotEvents()).nodes).toEqual([...session.surface.nodes])
  })
})
