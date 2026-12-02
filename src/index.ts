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
  freezeMessage,
} from '@deepseek-ai/dsh-llm'
import type { ContentBlock, UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionSeq, ToolResultMessage } from '@deepseek-ai/dsh-session'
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
  readMirrorFile,
  removeMirrorFile,
  resolveMirrorLocation,
  writeMirrorFile,
} from './mirror.js'
import type { MirrorFileLocation } from './mirror.js'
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
  editsApplied: number
  editsRejected: number
  tokensSaved: number
  overflowRecoveries: number
}

export interface MirrorSyncOutcome {
  readonly status: 'unchanged' | 'applied' | 'rejected'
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
 * while letting the model directly edit its mirrored context file.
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
  private readonly overflowAgents = new WeakMap<Session, Agent>()

  constructor(ctx: Context, config: ClmConfig = {}) {
    super(ctx)
    this.config = resolveClmConfig(config)
    this._registerSystemPrompt()
    this._registerLifecycleHooks()
    this._registerCommands()
  }

  /** Inspect or initialize per-session CLM state. */
  getSessionState(session: Session, cwdHint?: string): SessionClmState {
    let state = this.sessionStates.get(session)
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

  /**
   * Re-render the current balanced editable surface of `session` to its mirror file.
   */
  async refreshMirror(agent: Agent, signal?: AbortSignal): Promise<EditableSurfaceSnapshot> {
    const cwd = await this._resolveWorkingDirectory(agent, signal)
    const state = this.getSessionState(agent.session, cwd)
    const nextSnapshot = renderEditableSurface(agent.session, {
      protectInitialUser: this.config.protectInitialUser,
    })

    const onDisk = readMirrorFile(state.location)
    if (onDisk === null || onDisk.sha256 !== nextSnapshot.sha256) {
      writeMirrorFile(state.location, nextSnapshot.text)
    }
    state.snapshot = nextSnapshot
    return nextSnapshot
  }

  /**
   * Check whether the model (or user) modified the mirror file and, if valid,
   * commit the minimal prefix-preserving surface replacement to `session`.
   */
  syncFromMirror(session: Session, cwdHint?: string): MirrorSyncOutcome {
    const state = this.getSessionState(session, cwdHint)
    if (state.snapshot === null) {
      return { status: 'unchanged' }
    }

    const onDisk = readMirrorFile(state.location)
    if (onDisk === null || onDisk.sha256 === state.snapshot.sha256) {
      return { status: 'unchanged' }
    }

    const plan = planSurfaceSync(state.snapshot, onDisk.text, session)
    if (plan.kind === 'noop') {
      return { status: 'unchanged' }
    }

    const measurement = this.ctx.tokenMeter.measure(session)
    const beforeTotalTokens = measurement.totalTokens
    const pressure = this.ctx.tokenMeter.contextPressure(session)
    const rawBudget = this.config.contextBudgetTokens > 0
      ? this.config.contextBudgetTokens
      : (pressure.contextWindow ?? 0)
    const effectiveLimitTokens = rawBudget > 0 ? Math.max(1, rawBudget - this.config.reserveTokens) : 0

    if (plan.kind === 'tool-result-rewrite') {
      return this._applyToolResultRewrite(session, state, plan, beforeTotalTokens, effectiveLimitTokens)
    }
    return this._applySpanReplace(session, state, plan, beforeTotalTokens, effectiveLimitTokens)
  }

  /**
   * Automatic pressure handler required by `CompactionEngine`.
   * Under CLM, normal pressure is delegated to the model via mirror edits;
   * only confirmed `context-overflow` triggers emergency fallback pruning.
   */
  override async compactIfNeeded(
    agent: CompactionAgentContext,
    trigger: CompactionTrigger,
    signal: AbortSignal,
  ): Promise<CompactionResult | null> {
    if (signal.aborted) return null
    if (trigger === 'pressure') {
      return null
    }
    if (!this.config.overflowFallback) {
      return null
    }
    return this._performOverflowFallback(agent.session)
  }

  /**
   * Explicit `/compact` handler required by `CompactionEngine`.
   * Applies any pending edits in the mirror file; if none exist, performs a
   * clean checkpoint pass only when asked on an idle session with sufficient history.
   */
  override async compactNow(
    agent: ManualCompactAgentContext,
    signal: AbortSignal,
    sourceCommandId?: CommandInvocation['commandId'],
  ): Promise<CompactionResult | null> {
    return agent.runMaintenance(async (maintenanceSignal) => {
      if (signal.aborted || maintenanceSignal.aborted) return null

      // First try syncing any edits already written to the mirror file.
      const sync = this.syncFromMirror(agent.session)
      if (sync.status === 'applied' && sync.shadowedSeqs && sync.shadowedSeqs.length > 0) {
        const state = this.getSessionState(agent.session)
        const nextSnapshot = renderEditableSurface(agent.session, {
          protectInitialUser: this.config.protectInitialUser,
        })
        writeMirrorFile(state.location, nextSnapshot.text)
        state.snapshot = nextSnapshot

        const startSeq = sync.shadowedSeqs[0]!
        const endSeq = sync.shadowedSeqs[sync.shadowedSeqs.length - 1]!
        const compactionId = brandString<CompactionId>(randomUUID())
        const saved = Math.max(0, (sync.beforeTokens ?? 0) - (sync.afterTokens ?? 0))
        return {
          compactionId,
          ...sourceCommandId === undefined ? {} : { sourceCommandId },
          startSeq,
          summarySeq: endSeq,
          endSeq,
          summary: [{ type: 'text', text: sync.note ?? 'Applied CLM mirror edits.' }],
          shadowedRange: { start: startSeq, end: endSeq },
          shadowedSeqs: [...sync.shadowedSeqs],
          shadowedTokenCount: saved,
        }
      }

      // Otherwise refresh mirror and queue a gentle reminder for the next turn.
      const state = this.getSessionState(agent.session)
      const refreshed = renderEditableSurface(agent.session, {
        protectInitialUser: this.config.protectInitialUser,
      })
      writeMirrorFile(state.location, refreshed.text)
      state.snapshot = refreshed
      return null
    })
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
    // oxlint-disable-next-line typescript/no-deprecated
    if (startIdx === 0 && session.eventAt(nodes[0]!)?.type === 'system/message') {
      throw new Error('clm compactRegion: cannot compact protected system head at surface node 0')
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

    const refreshed = renderEditableSurface(session, {
      protectInitialUser: this.config.protectInitialUser,
    })
    writeMirrorFile(state.location, refreshed.text)
    state.snapshot = refreshed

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

  private _applyToolResultRewrite(
    session: Session,
    state: SessionClmState,
    plan: Extract<SurfaceSyncPlan, { kind: 'tool-result-rewrite' }>,
    beforeTotalTokens: number,
    effectiveLimitTokens: number,
  ): MirrorSyncOutcome {
    // oxlint-disable-next-line typescript/no-deprecated
    const originalEvent = session.eventAt(plan.seq)
    if (originalEvent?.type !== 'tool/result') {
      return { status: 'unchanged' }
    }
    const originalMsg = session.deriveEventMessage(originalEvent) as ToolResultMessage
    const beforeSpanTokens = this.ctx.tokenMeter.estimateMessage(originalMsg)
    const replacementContent: ContentBlock[] = [{ type: 'text', text: plan.newText }]
    const replacementMsg = freezeMessage<ToolResultMessage>({
      ...originalMsg,
      content: replacementContent,
    })
    const afterSpanTokens = this.ctx.tokenMeter.estimateMessage(replacementMsg)
    const afterTotalTokens = Math.max(0, beforeTotalTokens - beforeSpanTokens + afterSpanTokens)

    const gate = evaluateEditGate({
      mode: this.config.editGate,
      effectiveLimitTokens,
      beforeTotalTokens,
      afterTotalTokens,
      beforeSpanTokens,
      afterSpanTokens,
      fileName: state.location.fileName,
    })

    if (!gate.accepted) {
      // Revert mirror file back to last valid snapshot.
      if (state.snapshot !== null) {
        writeMirrorFile(state.location, state.snapshot.text)
      }
      state.stats.editsRejected += 1
      return {
        status: 'rejected',
        note: gate.note,
        beforeTokens: beforeTotalTokens,
        afterTokens: afterTotalTokens,
        plan,
      }
    }

    // Shadow-price protocol: synchronously pair `compaction/prune` with replacement.
    session.append('compaction/prune', {
      shadowedRange: { start: plan.seq, end: plan.seq },
      shadowedSeqs: [plan.seq],
      shadowedTokenCount: beforeSpanTokens,
    })
    session.append('tool/result', {
      ...originalEvent.data,
      message: replacementMsg,
    }, {
      surfaceOp: { op: 'replace', startSeq: plan.seq, endSeq: plan.seq },
      sourceEventSeqs: [plan.seq],
    })

    state.stats.editsApplied += 1
    state.stats.tokensSaved += Math.max(0, beforeSpanTokens - afterSpanTokens)

    const updated = renderEditableSurface(session, {
      protectInitialUser: this.config.protectInitialUser,
    })
    writeMirrorFile(state.location, updated.text)
    state.snapshot = updated

    this.ctx.logger.info(
      `clm: in-place tool/result edit on seq ${plan.seq} (~${beforeTotalTokens} -> ~${afterTotalTokens} tokens)`,
    )

    return {
      status: 'applied',
      note: gate.note,
      beforeTokens: beforeTotalTokens,
      afterTokens: afterTotalTokens,
      shadowedSeqs: [plan.seq],
      plan,
    }
  }

  private _applySpanReplace(
    session: Session,
    state: SessionClmState,
    plan: Extract<SurfaceSyncPlan, { kind: 'span-replace' }>,
    beforeTotalTokens: number,
    effectiveLimitTokens: number,
  ): MirrorSyncOutcome {
    let beforeSpanTokens = 0
    for (const seq of plan.shadowedSeqs) {
      // oxlint-disable-next-line typescript/no-deprecated
      const ev = session.eventAt(seq)
      if (ev === undefined) continue
      const msg = session.deriveEventMessage(ev)
      if (msg !== null) {
        beforeSpanTokens += this.ctx.tokenMeter.estimateMessage(msg)
      }
    }

    const summary = `CLM context edit (${plan.shadowedSeqs.length} turns)`
    const replacementMsg = makeNoticeMessage('clm-edit', summary, plan.replacementText)
    const afterSpanTokens = this.ctx.tokenMeter.estimateMessage(replacementMsg)
    const afterTotalTokens = Math.max(0, beforeTotalTokens - beforeSpanTokens + afterSpanTokens)

    const gate = evaluateEditGate({
      mode: this.config.editGate,
      effectiveLimitTokens,
      beforeTotalTokens,
      afterTotalTokens,
      beforeSpanTokens,
      afterSpanTokens,
      fileName: state.location.fileName,
    })

    if (!gate.accepted) {
      if (state.snapshot !== null) {
        writeMirrorFile(state.location, state.snapshot.text)
      }
      state.stats.editsRejected += 1
      return {
        status: 'rejected',
        note: gate.note,
        beforeTokens: beforeTotalTokens,
        afterTokens: afterTotalTokens,
        plan,
      }
    }

    const finalSummary = `CLM edit: ~${fmt(beforeTotalTokens)} -> ${fmt(afterTotalTokens)} tokens (preserved ${plan.preservedPrefixTurns} prefix turns)`
    const committedMsg = makeNoticeMessage('clm-edit', finalSummary, plan.replacementText)

    // Shadow-price protocol: synchronously pair `compaction/prune` with surface `replace`.
    session.append('compaction/prune', {
      shadowedRange: { start: plan.startSeq, end: plan.endSeq },
      shadowedSeqs: [...plan.shadowedSeqs],
      shadowedTokenCount: beforeSpanTokens,
    })
    session.append('user/message', committedMsg, {
      surfaceOp: { op: 'replace', startSeq: plan.startSeq, endSeq: plan.endSeq },
      sourceEventSeqs: [...plan.shadowedSeqs],
    })

    state.stats.editsApplied += 1
    state.stats.tokensSaved += Math.max(0, beforeSpanTokens - afterSpanTokens)

    const updated = renderEditableSurface(session, {
      protectInitialUser: this.config.protectInitialUser,
    })
    writeMirrorFile(state.location, updated.text)
    state.snapshot = updated

    this.ctx.logger.info(
      `clm: span edit shadowed ${plan.shadowedSeqs.length} surface nodes `
      + `(prefix kept=${plan.preservedPrefixTurns}, suffix kept=${plan.preservedSuffixTurns}, `
      + `~${beforeTotalTokens} -> ~${afterTotalTokens} tokens)`,
    )

    return {
      status: 'applied',
      note: gate.note,
      beforeTokens: beforeTotalTokens,
      afterTokens: afterTotalTokens,
      shadowedSeqs: plan.shadowedSeqs,
      plan,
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

    const state = this.getSessionState(session)
    const compactionId = brandString<CompactionId>(randomUUID())
    const noticeText = `[CLM OVERFLOW RECOVERY] The previous model request exceeded the context window, `
      + `so ${shadowedSeqs.length} older surface entries (~${fmt(shadowedTokenCount)} tokens) were `
      + `automatically shadowed to recover. Please compact your remaining live context in `
      + `${state.location.displayPath} before continuing.`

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

    state.stats.overflowRecoveries += 1
    const refreshed = renderEditableSurface(session, {
      protectInitialUser: this.config.protectInitialUser,
    })
    writeMirrorFile(state.location, refreshed.text)
    state.snapshot = refreshed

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

    // 1. Pre-step: sync any out-of-band mirror edits, refresh the mirror file on disk,
    //    and inject a budget nudge if a threshold was crossed.
    ctx.on('agent/pre-step', async (
      { agent, signal },
      next,
    ): Promise<PreStepDecision> => {
      if (signal.aborted) return next()

      const cwd = await this._resolveWorkingDirectory(agent, signal)
      const sync = this.syncFromMirror(agent.session, cwd)
      await this.refreshMirror(agent, signal)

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
      if (sync.status === 'applied' && sync.note) {
        extraNotices.push(makeNoticeMessage('clm-nudge', 'CLM mirror edit applied', sync.note))
      } else if (sync.status === 'rejected' && sync.note) {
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

    // 2. Post-tool-execute: immediately detect edits to the mirror file, commit
    //    validated changes back to the session surface, and report feedback + gauge.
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
      if (sync.status === 'applied' && sync.note) {
        feedbackLines.push(sync.note)
      } else if (sync.status === 'rejected' && sync.note) {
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

      const summary = sync.status === 'applied'
        ? 'CLM context edit applied'
        : sync.status === 'rejected'
          ? 'CLM context edit rejected'
          : 'CLM context status'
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
      this.overflowAgents.set(agent.session, agent)
      const state = this.getSessionState(agent.session)
      if (state.overflowRetries >= this.config.maxOverflowRetries) {
        return next()
      }
      const generation = agent.session.surface.replaceGeneration
      const recovered = this._performOverflowFallback(agent.session)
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
        description: 'Inspect CLM mirror status, sync manual edits, or set In-Context Steering policy',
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
                `- Edit gate: ${this.config.editGate}`,
                `- Edits applied: ${info.stats.editsApplied} (rejected: ${info.stats.editsRejected}, tokens saved: ~${fmt(info.stats.tokensSaved)})`,
                `- Steering policy: ${info.steering.length > 0 ? info.steering : '(none)'}`,
              ].join('\n'),
            }
          }

          if (raw === 'refresh') {
            const snapshot = await this.refreshMirror(invocation.agent, invocation.signal)
            const state = this.getSessionState(session)
            return {
              kind: 'success',
              text: `Refreshed CLM mirror (${snapshot.turns.length} editable turns) at ${state.location.absolutePath}`,
            }
          }

          if (raw === 'sync') {
            const outcome = this.syncFromMirror(session)
            if (outcome.status === 'unchanged') {
              return { kind: 'success', text: 'No changes detected in CLM mirror file.' }
            }
            return {
              kind: outcome.status === 'applied' ? 'success' : 'error',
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
