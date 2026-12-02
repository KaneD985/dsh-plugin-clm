/**
 * Context Language Model (CLM) plugin for DeepSeek Harness.
 *
 * Exports a session's live context for inspection and folds eligible tool output
 * directly from the host's append-only event log.
 *
 * @module dsh-plugin-clm
 */

import { randomUUID } from 'node:crypto'
import { Context, Service } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  CompactionEngine,
  compactCheckpointSource,
  toolPairingBalancedAfter,
  toolPairingBalancedBefore,
} from '@deepseek-ai/dsh-compaction'
import type { CompactionId, CompactionResult, CompactionTrigger, CompactionAgentContext, ManualCompactAgentContext } from '@deepseek-ai/dsh-compaction'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { CommandDefinitionId, CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  boundContextSummary,
  createUserMessage,
} from '@deepseek-ai/dsh-llm'
import type { ContentBlock, UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionSeq } from '@deepseek-ai/dsh-session'
import type { PostToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-token-meter'
import type {} from '@deepseek-ai/dsh-working-directory'

import { SessionBudgetTracker } from './budget.js'
import type { BudgetSnapshot } from './budget.js'
import { ClmConfigSchema, DEFAULT_CONFIG, resolveClmConfig } from './config.js'
import type { ClmConfig, EditGateMode, ResolvedClmConfig } from './config.js'
import {
  computeProtectCount,
  findBalancedEditableEnd,
  parseEditedContext,
  planSurfaceSync,
  renderEditableSurface,
} from './context-string.js'
import type { EditableSurfaceSnapshot, ParsedSection, RenderedTurn, SurfaceSyncPlan } from './context-string.js'
import { evaluateEditGate } from './edit-gate.js'
import type { EditGateInput, EditGateResult } from './edit-gate.js'
import {
  compareMirrorFile,
  readMirrorFile,
  removeMirrorFile,
  resolveMirrorLocation,
  writeMirrorFile,
} from './mirror.js'
import type { MirrorFileLocation } from './mirror.js'
import { foldToolOutput, registerToolOutputTools } from './tool-output.js'
import { buildClmSystemPromptSection } from './prompt.js'

export {
  ClmConfigSchema,
  DEFAULT_CONFIG,
  SessionBudgetTracker,
  buildClmSystemPromptSection,
  computeProtectCount,
  evaluateEditGate,
  findBalancedEditableEnd,
  parseEditedContext,
  planSurfaceSync,
  readMirrorFile,
  removeMirrorFile,
  renderEditableSurface,
  resolveClmConfig,
  resolveMirrorLocation,
  writeMirrorFile,
}
export type {
  BudgetSnapshot,
  ClmConfig,
  EditGateInput,
  EditGateMode,
  EditGateResult,
  EditableSurfaceSnapshot,
  MirrorFileLocation,
  ParsedSection,
  RenderedTurn,
  ResolvedClmConfig,
  SurfaceSyncPlan,
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Model-authored CLM context replacement node. */
    'clm-edit': {
      readonly kind: 'clm-edit'
      readonly form: 'notice'
      readonly summary: string
    }
    /** CLM token-usage gauge, edit confirmation/rejection, or compaction reminder. */
    'clm-nudge': {
      readonly kind: 'clm-nudge'
      readonly form: 'notice'
      readonly summary: string
    }
  }
}

export interface ClmSessionStats {
  /** @deprecated Disk edits are never applied. */
  editsApplied: number
  editsRejected: number
  /** @deprecated Savings from the former disk-edit path. */
  tokensSaved: number
  overflowRecoveries: number
}

export interface MirrorSyncOutcome {
  readonly status: 'unchanged' | 'applied' | 'rejected' | 'unavailable'
  readonly note?: string
  readonly beforeTokens?: number
  readonly afterTokens?: number
  readonly shadowedSeqs?: readonly SessionSeq[]
  readonly plan?: SurfaceSyncPlan
}

interface SessionClmState {
  location: MirrorFileLocation
  snapshot: EditableSurfaceSnapshot | null
  readonly budget: SessionBudgetTracker
  steeringOverride: string | undefined
  overflowRetries: number
  readonly stats: ClmSessionStats
}

function fmt(n: number): string {
  return Math.max(0, Math.round(n)).toLocaleString('en-US')
}

function makeNoticeMessage(
  kind: 'clm-edit' | 'clm-nudge',
  summary: string,
  text: string,
): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: {
      kind,
      form: 'notice',
      summary: boundContextSummary(summary),
    },
  })
}

/**
 * CLM Compaction Engine for DeepSeek Harness.
 *
 * Replaces fixed summary compaction (`compaction-basic`) as `ctx.compaction`
 * and projects the resulting active history to an inspection-only file.
 */
export class ClmCompactionEngine extends CompactionEngine {
  static readonly inject = [
    'llm',
    'sessionProjections',
    'sessions',
    'systemPrompt',
    'tokenMeter',
    'tools',
  ]

  static readonly Config = ClmConfigSchema

  readonly config: ResolvedClmConfig
  private readonly sessionStates = new WeakMap<Session, SessionClmState>()
  private readonly outputReader: ReturnType<typeof registerToolOutputTools>

  constructor(ctx: Context, config: ClmConfig = {}) {
    super(ctx)
    this.config = resolveClmConfig(config)
    this.outputReader = registerToolOutputTools(ctx)
    this._registerSystemPrompt()
    this._registerLifecycleHooks()
    this._registerCommands()
  }

  /** Inspect or initialize per-session CLM state. */
  getSessionState(session: Session, cwdHint?: string): SessionClmState {
    let state = this.sessionStates.get(session)
    if (state !== undefined && cwdHint === undefined) return state
    const cwd = cwdHint ?? session.header?.cwd ?? process.cwd()
    const location = resolveMirrorLocation(cwd, this.config.mirrorDir, String(session.id))
    if (state === undefined) {
      state = {
        location,
        snapshot: null,
        budget: new SessionBudgetTracker(),
        steeringOverride: undefined,
        overflowRetries: 0,
        stats: {
          editsApplied: 0,
          editsRejected: 0,
          tokensSaved: 0,
          overflowRecoveries: 0,
        },
      }
      this.sessionStates.set(session, state)
    } else if (state.location.absolutePath !== location.absolutePath) {
      state.location = location
      state.snapshot = null
    }
    return state
  }

  /** Set or clear a per-session In-Context Steering policy dynamically. */
  setSteering(session: Session, instruction: string | undefined): void {
    const state = this.getSessionState(session)
    const trimmed = instruction?.trim()
    state.steeringOverride = trimmed && trimmed.length > 0 ? trimmed : undefined
  }

  /** Read current session statistics and mirror metadata. */
  inspectSession(session: Session): {
    readonly location: MirrorFileLocation
    readonly stats: Readonly<ClmSessionStats>
    readonly steering: string
    readonly budget: BudgetSnapshot
  } {
    const state = this.getSessionState(session)
    const currentTokens = this._estimateCurrentTokens(session)
    const pressure = this.ctx.tokenMeter.contextPressure(session)
    const { snapshot } = state.budget.evaluate(
      currentTokens,
      pressure.contextWindow,
      this.config,
      state.location.displayPath,
    )
    return {
      location: state.location,
      stats: { ...state.stats },
      steering: state.steeringOverride ?? this.config.steeringInstruction,
      budget: snapshot,
    }
  }

  /** Refresh the file from the current session, including after a restart. */
  async refreshMirror(agent: Agent, signal?: AbortSignal): Promise<EditableSurfaceSnapshot> {
    const cwd = await this._resolveWorkingDirectory(agent, signal)
    const state = this.getSessionState(agent.session, cwd)
    return this._exportMirror(agent.session, state).snapshot
  }

  /** Compatibility entry point. Disk bytes can never become session events. */
  syncFromMirror(session: Session, cwdHint?: string): MirrorSyncOutcome {
    const state = this.getSessionState(session, cwdHint)
    try {
      const { rejected } = this._exportMirror(session, state)
      if (!rejected) return { status: 'unchanged' }
      return { status: 'rejected', note: 'CLM restored the read-only mirror from the current session.' }
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (typeof code !== 'string' || !(error as NodeJS.ErrnoException).syscall) throw error
      this.ctx.logger.warn(`clm: mirror export unavailable (${code})`)
      return { status: 'unavailable', note: 'CLM could not refresh the inspection mirror.' }
    }
  }

  private _exportMirror(session: Session, state: SessionClmState) {
    const previous = state.snapshot
    const surface = session.surface
    const snapshot = previous !== null && previous.contentGeneration === surface.contentGeneration
      && previous.editableEndExclusive === surface.nodes.length
      ? previous
      : renderEditableSurface(session, { protectInitialUser: this.config.protectInitialUser })

    const baseline = previous ?? snapshot
    const comparison = compareMirrorFile(state.location, baseline.text)
    const rejected = previous !== null && comparison === 'different'
    if (comparison !== 'equal' || snapshot.sha256 !== baseline.sha256) {
      writeMirrorFile(state.location, snapshot.text)
    }
    state.snapshot = snapshot
    if (rejected) state.stats.editsRejected += 1
    return { snapshot, rejected }
  }

  override async compactIfNeeded(
    agent: CompactionAgentContext,
    trigger: CompactionTrigger,
    signal: AbortSignal,
  ): Promise<CompactionResult | null> {
    if (signal.aborted) return null
    if (trigger === 'pressure') {
      const window = this.config.contextBudgetTokens || this.ctx.tokenMeter.contextPressure(agent.session).contextWindow
      if (!window) return null
      const threshold = Math.max(1, window - this.config.reserveTokens) * (this.config.urgentRatio || 1)
      if (this._estimateCurrentTokens(agent.session) < threshold) return null
      return this._foldOne(agent)
    }
    if (!this.config.overflowFallback) return null
    return this._recoverOverflow(agent)
  }

  override async compactNow(
    agent: ManualCompactAgentContext,
    signal: AbortSignal,
    sourceCommandId?: CommandInvocation['commandId'],
  ): Promise<CompactionResult | null> {
    return agent.runMaintenance(async (maintenanceSignal) => {
      if (signal.aborted || maintenanceSignal.aborted) return null
      const folded = this._foldOne(agent, sourceCommandId)
      if (folded === null) this.syncFromMirror(agent.session)
      return folded
    })
  }

  private _foldOne(agent: CompactionAgentContext, sourceCommandId?: CommandInvocation['commandId']): CompactionResult | null {
    if (this.ctx.tools.executable(this.outputReader.name, agent) !== this.outputReader) return null
    const { session } = agent
    const protectCount = computeProtectCount(session, this.config.protectInitialUser)
    const result = foldToolOutput(this.ctx, session, protectCount, sourceCommandId)
    if (result !== null) this.syncFromMirror(session)
    return result
  }

  private _recoverOverflow(agent: CompactionAgentContext): CompactionResult | null {
    const { session } = agent
    const result = this._foldOne(agent) ?? this._performOverflowFallback(session)
    if (result !== null) this.getSessionState(session).stats.overflowRecoveries += 1
    return result
  }

  /**
   * Explicitly compact a caller-specified balanced surface span (required by `CompactionEngine`).
   */
  override async compactRegion(
    start: SessionSeq,
    end: SessionSeq,
    agent: CompactionAgentContext,
    signal?: AbortSignal,
  ): Promise<CompactionResult> {
    signal?.throwIfAborted()
    const session = agent.session
    const nodes = session.surface.nodes
    const startIdx = nodes.indexOf(start)
    const endIdx = nodes.indexOf(end)
    if (startIdx === -1 || endIdx === -1 || startIdx > endIdx) {
      throw new Error(`clm compactRegion: invalid surface range ${start}..${end}`)
    }
    if (startIdx < computeProtectCount(session, this.config.protectInitialUser)) {
      throw new Error('clm compactRegion: cannot compact the protected session prefix')
    }
    if (!toolPairingBalancedBefore(session, start) || !toolPairingBalancedAfter(session, end)) {
      throw new Error(`clm compactRegion: surface range ${start}..${end} is not tool-pairing balanced`)
    }

    const shadowedSeqs = nodes.slice(startIdx, endIdx + 1)
    let shadowedTokenCount = 0
    for (const seq of shadowedSeqs) {
      // oxlint-disable-next-line typescript/no-deprecated
      const ev = session.eventAt(seq)
      if (ev === undefined) continue
      const msg = session.deriveEventMessage(ev)
      if (msg !== null) shadowedTokenCount += this.ctx.tokenMeter.estimateMessage(msg)
    }

    const state = this.getSessionState(session)
    const compactionId = brandString<CompactionId>(randomUUID())
    const summaryText = `[CLM COMPACTED REGION] ${shadowedSeqs.length} surface items (~${fmt(shadowedTokenCount)} tokens) were compacted. Live context mirror: ${state.location.displayPath}`
    const summaryBlocks: ContentBlock[] = [{ type: 'text', text: summaryText }]
    const checkpointMsg = createUserMessage({
      content: summaryBlocks,
      source: compactCheckpointSource(compactionId),
    })

    const startEvent = session.append('compaction/start', { compactionId, turn: null })
    const summaryEvent = session.append('compaction/summary', {
      compactionId,
      summary: summaryBlocks,
      shadowedRange: { start, end },
      shadowedSeqs: [...shadowedSeqs],
      shadowedTokenCount,
      provider: agent.options.provider ?? 'clm',
      model: agent.options.model ?? 'clm-file-editor',
    })
    session.append('user/message', checkpointMsg, {
      surfaceOp: { op: 'replace', startSeq: start, endSeq: end },
      sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...shadowedSeqs],
    })
    const endEvent = session.append('compaction/end', { compactionId, turn: null })

    this.syncFromMirror(session)

    return {
      compactionId,
      startSeq: startEvent.seq,
      summarySeq: summaryEvent.seq,
      endSeq: endEvent.seq,
      summary: summaryBlocks,
      shadowedRange: { start, end },
      shadowedSeqs: [...shadowedSeqs],
      shadowedTokenCount,
    }
  }

  /**
   * Emergency fallback when an upstream provider returns `CONTEXT_WINDOW_EXCEEDED`:
   * shadows the oldest balanced half of the editable surface so the session can
   * recover without losing the system prompt, initial task, or recent working turns.
   */
  private _performOverflowFallback(session: Session): CompactionResult | null {
    const nodes = session.surface.nodes
    const protectCount = computeProtectCount(session, this.config.protectInitialUser)
    const editableEnd = findBalancedEditableEnd(session, protectCount)
    const editableCount = editableEnd - protectCount
    if (editableCount < 2) return null

    // Target pruning approximately the oldest half of the editable region on a balanced boundary.
    let endIdx = protectCount + Math.max(0, Math.floor(editableCount / 2) - 1)
    while (endIdx < editableEnd - 1 && !toolPairingBalancedAfter(session, nodes[endIdx]!)) {
      endIdx += 1
    }
    if (!toolPairingBalancedBefore(session, nodes[protectCount]!) || !toolPairingBalancedAfter(session, nodes[endIdx]!)) {
      return null
    }

    const startSeq = nodes[protectCount]!
    const endSeq = nodes[endIdx]!
    const shadowedSeqs = nodes.slice(protectCount, endIdx + 1)

    let shadowedTokenCount = 0
    for (const seq of shadowedSeqs) {
      // oxlint-disable-next-line typescript/no-deprecated
      const ev = session.eventAt(seq)
      if (ev === undefined) continue
      const msg = session.deriveEventMessage(ev)
      if (msg !== null) shadowedTokenCount += this.ctx.tokenMeter.estimateMessage(msg)
    }

    const compactionId = brandString<CompactionId>(randomUUID())
    const noticeText = `[CLM OVERFLOW RECOVERY] The previous model request exceeded the context window, `
      + `so ${shadowedSeqs.length} older surface entries (~${fmt(shadowedTokenCount)} tokens) were `
      + 'automatically shadowed to recover. Original events remain in the session history.'

    const checkpointMsg = createUserMessage({
      content: [{ type: 'text', text: noticeText }],
      source: compactCheckpointSource(compactionId),
    })

    session.append('compaction/prune', {
      shadowedRange: { start: startSeq, end: endSeq },
      shadowedSeqs: [...shadowedSeqs],
      shadowedTokenCount,
    })
    const replacement = session.append('user/message', checkpointMsg, {
      surfaceOp: { op: 'replace', startSeq, endSeq },
      sourceEventSeqs: [...shadowedSeqs],
    })

    this.syncFromMirror(session)

    this.ctx.logger.warn(
      `clm: overflow fallback shadowed ${shadowedSeqs.length} surface nodes (~${shadowedTokenCount} tokens)`,
    )

    return {
      compactionId,
      startSeq,
      summarySeq: replacement.seq,
      endSeq: replacement.seq,
      summary: [{ type: 'text', text: noticeText }],
      shadowedRange: { start: startSeq, end: endSeq },
      shadowedSeqs: [...shadowedSeqs],
      shadowedTokenCount,
    }
  }

  private _registerSystemPrompt(): void {
    this.ctx.systemPrompt.section({
      name: 'clm:context-as-a-file',
      order: 750,
      interpolate: false,
      text: (assembleCtx) => {
        const ctxWithSession = assembleCtx as { session?: Session; agent?: Agent }
        const session = ctxWithSession.session ?? ctxWithSession.agent?.session
        const state = session ? this.getSessionState(session) : undefined
        const mirrorDisplayPath = state
          ? state.location.displayPath
          : `${this.config.mirrorDir.replace(/\/+$/, '')}/LIVE_CTX_<session>.txt`
        const pressure = session ? this.ctx.tokenMeter.contextPressure(session) : {}
        const rawBudget = this.config.contextBudgetTokens > 0
          ? this.config.contextBudgetTokens
          : (pressure.contextWindow ?? 0)
        const effectiveBudgetTokens = rawBudget > 0
          ? Math.max(1, rawBudget - this.config.reserveTokens)
          : 0

        return buildClmSystemPromptSection({
          mirrorDisplayPath,
          effectiveBudgetTokens,
          config: this.config,
          runtimeSteering: state?.steeringOverride,
        })
      },
    })
  }

  private _registerLifecycleHooks(): void {
    const { ctx } = this

    // Refresh the inspection mirror before each step and report context pressure.
    ctx.on('agent/pre-step', async (
      { agent, signal },
      next,
    ): Promise<PreStepDecision> => {
      if (signal.aborted) return next()

      const cwd = await this._resolveWorkingDirectory(agent, signal)
      const sync = this.syncFromMirror(agent.session, cwd)
      await this.compactIfNeeded(agent, 'pressure', signal)

      const decision = await next()
      if (decision.kind === 'reject') return decision

      const state = this.getSessionState(agent.session, cwd)
      const currentTokens = this._estimateCurrentTokens(agent.session)
      const pressure = ctx.tokenMeter.contextPressure(agent.session)
      const { nudge } = state.budget.evaluate(
        currentTokens,
        pressure.contextWindow,
        this.config,
        state.location.displayPath,
      )

      const extraNotices: UserMessage[] = []
      if (sync.status === 'rejected' && sync.note) {
        extraNotices.push(makeNoticeMessage('clm-nudge', 'CLM mirror edit rejected', sync.note))
      }
      if (nudge !== null) {
        extraNotices.push(makeNoticeMessage('clm-nudge', 'CLM context budget notice', nudge))
      }

      if (extraNotices.length === 0) return decision
      return {
        ...decision,
        messages: [...decision.messages, ...extraNotices],
      }
    })

    // Restore a changed mirror after tool execution and report the budget.
    ctx.on('tools/post-execute', async (
      exec: ToolExecution,
      _result: Readonly<ToolExecutionResult>,
      next: () => Promise<PostToolDecision>,
    ): Promise<PostToolDecision> => {
      const decision = await next()
      if (exec.agent === undefined || exec.signal.aborted) return decision

      const agent = exec.agent
      const cwd = await this._resolveWorkingDirectory(agent, exec.signal)
      const state = this.getSessionState(agent.session, cwd)
      const sync = this.syncFromMirror(agent.session, cwd)

      const feedbackLines: string[] = []
      if (sync.status === 'rejected' && sync.note) {
        feedbackLines.push(sync.note)
      }

      const currentTokens = this._estimateCurrentTokens(agent.session)
      const pressure = ctx.tokenMeter.contextPressure(agent.session)
      const { gauge, nudge } = state.budget.evaluate(
        currentTokens,
        pressure.contextWindow,
        this.config,
        state.location.displayPath,
      )

      if (this.config.showContextGauge) {
        feedbackLines.push(gauge)
      }
      if (nudge !== null) {
        feedbackLines.push(nudge)
      }

      if (feedbackLines.length === 0) return decision

      const summary = sync.status === 'rejected' ? 'CLM mirror restored' : 'CLM context status'
      const feedbackMsg = makeNoticeMessage('clm-nudge', summary, feedbackLines.join('\n'))
      const existing = decision.additionalContexts ?? []
      return {
        ...decision,
        additionalContexts: [...existing, feedbackMsg],
      }
    })

    // 3. Overflow fallback on CONTEXT_WINDOW_EXCEEDED.
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') {
        const state = this.sessionStates.get(agent.session)
        if (state !== undefined) state.overflowRetries = 0
      }
    })

    ctx.on('session/event', (session, event) => {
      if (event.type !== 'assistant/message') return
      const state = this.sessionStates.get(session)
      if (state !== undefined) state.overflowRetries = 0
    })

    ctx.on('agent/request-error', async ({ agent, failure, signal }, next) => {
      if (!this.config.overflowFallback || failure.code !== CONTEXT_WINDOW_EXCEEDED_CODE || signal.aborted) {
        return next()
      }
      const state = this.getSessionState(agent.session)
      if (state.overflowRetries >= this.config.maxOverflowRetries) {
        return next()
      }
      const generation = agent.session.surface.replaceGeneration
      const recovered = this._recoverOverflow(agent)
      if (recovered === null || agent.session.surface.replaceGeneration <= generation) {
        return next()
      }
      state.overflowRetries += 1
      return { kind: 'retry' }
    })

    // 4. Clean up mirror file on agent disposal.
    ctx.on('agent/disposed', ({ agent }) => {
      if (!this.config.cleanupOnDispose) return
      const state = this.sessionStates.get(agent.session)
      if (state !== undefined) {
        removeMirrorFile(state.location)
      }
    })
  }

  private _registerCommands(): void {
    this.ctx.inject(['commands'], (cmdCtx) => {
      cmdCtx.effect(() => cmdCtx.commands.register({
        definitionId: brandString<CommandDefinitionId>('dsh-plugin-clm:clm'),
        name: 'clm',
        description: 'Inspect or refresh the CLM mirror and set session steering',
        input: {
          hint: 'status | steer <policy> | sync | refresh',
        },
        handler: async (invocation: CommandInvocation): Promise<CommandResult> => {
          const raw = invocation.rawInput.trim()
          const session = invocation.agent.session

          if (raw.length === 0 || raw === 'status') {
            const info = this.inspectSession(session)
            const budgetStr = info.budget.effectiveLimitTokens > 0
              ? `${fmt(info.budget.currentTokens)} / ${fmt(info.budget.effectiveLimitTokens)} tokens (${Math.round((info.budget.ratio ?? 0) * 100)}%)`
              : `${fmt(info.budget.currentTokens)} tokens (auto window pending)`
            return {
              kind: 'success',
              text: [
                `CLM Status`,
                `- Mirror file: ${info.location.absolutePath}`,
                `- Context usage: ${budgetStr}`,
                `- Mirror access: output only`,
                `- External edits discarded: ${info.stats.editsRejected}`,
                `- Steering policy: ${info.steering.length > 0 ? info.steering : '(none)'}`,
              ].join('\n'),
            }
          }

          if (raw === 'refresh') {
            const snapshot = await this.refreshMirror(invocation.agent, invocation.signal)
            const state = this.getSessionState(session)
            return {
              kind: 'success',
              text: `Refreshed CLM mirror (${snapshot.turns.length} visible turns) at ${state.location.absolutePath}`,
            }
          }

          if (raw === 'sync') {
            const outcome = this.syncFromMirror(session)
            if (outcome.status === 'unchanged') {
              return { kind: 'success', text: 'No changes detected in CLM mirror file.' }
            }
            return {
              kind: 'error',
              text: outcome.note ?? `Sync result: ${outcome.status}`,
            }
          }

          if (raw.startsWith('steer')) {
            const rest = raw.slice('steer'.length).trim()
            if (rest === '--clear' || rest === 'clear' || rest.length === 0) {
              this.setSteering(session, undefined)
              return { kind: 'success', text: 'Cleared session CLM steering policy.' }
            }
            this.setSteering(session, rest)
            return { kind: 'success', text: `Updated session CLM steering policy:\n${rest}` }
          }

          return {
            kind: 'error',
            text: 'Usage: /clm [status | refresh | sync | steer <instruction> | steer --clear]',
          }
        },
      }), 'clm.command')
    })
  }

  private async _resolveWorkingDirectory(agent: Agent, signal?: AbortSignal): Promise<string> {
    const wd = this.ctx.get('workingDirectory')
    if (wd !== undefined && signal !== undefined) {
      try {
        return await wd.ensure(agent, signal)
      } catch {
        // Fall through to header/process cwd.
      }
    }
    return agent.session.header?.cwd ?? process.cwd()
  }

  private _estimateCurrentTokens(session: Session): number {
    try {
      return this.ctx.tokenMeter.measure(session).totalTokens
    } catch {
      return 0
    }
  }
}

export default ClmCompactionEngine
