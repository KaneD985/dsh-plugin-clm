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

import { createHash } from 'node:crypto'
import type { ContentBlock, Message } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import { toolPairingBalancedAfter, toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction'

const HEADER_RE = /^\[\[CTX_TURN\s+(\d+)\s+role=([A-Za-z0-9_-]+)\]\]\s*$/gm

/** One rendered editable turn mapped back to its durable session surface node. */
export interface RenderedTurn {
  /** 1-based display index inside the editable region. */
  readonly turnNumber: number
  /** Index inside `session.surface.nodes`. */
  readonly surfaceIndex: number
  /** Durable event sequence in the session log. */
  readonly seq: SessionSeq
  /** Event type (`user/message`, `assistant/message`, `tool/result`, `developer/message`, `system/message`). */
  readonly eventType: SessionEvent['type']
  /** Display role emitted in `[[CTX_TURN N role=<role>]]`. */
  readonly role: string
  /** Rendered body text (trimmed for comparison). */
  readonly body: string
}

/** Complete snapshot of the mirrored editable surface region. */
export interface EditableSurfaceSnapshot {
  /** Number of leading surface nodes protected outside the mirror file. */
  readonly protectCount: number
  /** Exclusive upper surface index captured in this snapshot (trailing unbalanced tool calls are excluded). */
  readonly editableEndExclusive: number
  /** Surface replaceGeneration when this snapshot was rendered. */
  readonly replaceGeneration: number
  /** Surface contentGeneration when this snapshot was rendered. */
  readonly contentGeneration: number
  /** Ordered turns rendered into the mirror file. */
  readonly turns: readonly RenderedTurn[]
  /** Exact UTF-8 text written to the mirror file. */
  readonly text: string
  /** SHA-256 hex digest of `text` for fast change detection. */
  readonly sha256: string
}

/** One parsed section recovered from an arbitrarily-edited mirror file. */
export interface ParsedSection {
  /** Role label preserved from the header (including emergent custom roles such as `notes`). */
  readonly role: string
  /** Trimmed body text. */
  readonly body: string
}

/** Concrete, validated mutation plan against the current DeepSeek Harness session surface. */
export type SurfaceSyncPlan =
  | { readonly kind: 'noop' }
  | {
    /** Single `tool/result` edited in place: preserves its paired `assistant/message` and surrounding KV cache. */
    readonly kind: 'tool-result-rewrite'
    readonly seq: SessionSeq
    readonly surfaceIndex: number
    readonly newText: string
  }
  | {
    /** Minimal balanced span replacement via `compaction/prune` + replacement `user/message`. */
    readonly kind: 'span-replace'
    readonly startSeq: SessionSeq
    readonly endSeq: SessionSeq
    readonly shadowedSeqs: readonly SessionSeq[]
    readonly replacementText: string
    /** Number of unchanged leading editable turns whose KV cache prefix stays intact. */
    readonly preservedPrefixTurns: number
    /** Number of unchanged trailing editable turns kept verbatim. */
    readonly preservedSuffixTurns: number
  }

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** Serialize one `ContentBlock` into human- and code-editable plain text. */
export function renderContentBlock(block: ContentBlock): string {
  switch (block.type) {
    case 'text':
      return block.text
    case 'reasoning':
      return block.text ? `<reasoning>\n${block.text}\n</reasoning>` : ''
    case 'tool-call': {
      const argsStr = typeof block.arguments === 'string'
        ? block.arguments
        : JSON.stringify(block.arguments ?? {})
      return `[tool-call: ${block.name}] ${argsStr}`.trim()
    }
    case 'image':
      return block.offloaded ? '[image attachment (offloaded)]' : '[image attachment]'
    case 'file': {
      const att = block.attachment as { name?: string; filename?: string; mimeType?: string }
      const label = att.name ?? att.filename ?? att.mimeType ?? 'attachment'
      return `[file: ${label}]`
    }
    case 'tool-addition':
      return `[tool-added: ${block.toolName}]`
    case 'tool-removal':
      return `[tool-removed: ${block.toolName}]`
    default: {
      const fallback = block as { type?: string; text?: string }
      if (typeof fallback.text === 'string') return fallback.text
      return `[${fallback.type ?? 'block'}]`
    }
  }
}

/** Render a projected `Message` into editable body text. */
export function renderMessageBody(message: Message): string {
  const parts: string[] = []
  for (const block of message.content) {
    const rendered = renderContentBlock(block).trim()
    if (rendered.length > 0) parts.push(rendered)
  }
  return parts.join('\n').trim()
}

/**
 * Determine how many leading surface nodes stay pinned outside the editable file.
 * - Surface node 0 is ALWAYS protected when it is a `system/message` (enforced by dsh surface rules).
 * - When `protectInitialUser` is true, also pin up through the first human `user/message`
 *   so the original task contract stays intact across aggressive compactions.
 */
export function computeProtectCount(session: Session, protectInitialUser: boolean): number {
  const nodes = session.surface.nodes
  if (nodes.length === 0) return 0

  let protect = 0
  // oxlint-disable-next-line typescript/no-deprecated
  const firstEvent = session.eventAt(nodes[0]!)
  if (firstEvent?.type === 'system/message') {
    protect = 1
  }

  if (protectInitialUser) {
    for (let i = protect; i < nodes.length; i += 1) {
      // oxlint-disable-next-line typescript/no-deprecated
      const ev = session.eventAt(nodes[i]!)
      if (ev?.type === 'user/message' && ev.data.source.kind === 'user') {
        protect = i + 1
        break
      }
    }
  }

  return protect
}

/**
 * Find the largest surface prefix length `<= nodes.length` whose trailing cut is
 * tool-pairing balanced. During an active tool call batch, the in-flight
 * `assistant/message` sits at the tail without its `tool/result` yet and is
 * automatically excluded from the editable mirror until its results land.
 */
export function findBalancedEditableEnd(session: Session, protectCount: number): number {
  const nodes = session.surface.nodes
  let end = nodes.length
  while (end > protectCount) {
    const lastSeq = nodes[end - 1]!
    if (toolPairingBalancedAfter(session, lastSeq)) break
    end -= 1
  }
  return end
}

/**
 * Render the editable portion of a session's current surface into the CLM
 * headered text format.
 */
export function renderEditableSurface(
  session: Session,
  options: { readonly protectInitialUser: boolean },
): EditableSurfaceSnapshot {
  const nodes = session.surface.nodes
  const protectCount = computeProtectCount(session, options.protectInitialUser)
  const editableEndExclusive = findBalancedEditableEnd(session, protectCount)

  const turns: RenderedTurn[] = []
  const blocks: string[] = []

  for (let i = protectCount; i < editableEndExclusive; i += 1) {
    const seq = nodes[i]!
    // oxlint-disable-next-line typescript/no-deprecated
    const event = session.eventAt(seq)
    if (event === undefined) continue
    const msg = session.deriveEventMessage(event)
    if (msg === null) continue
    const body = renderMessageBody(msg)
    const turnNumber = turns.length + 1
    const role = msg.role
    turns.push({
      turnNumber,
      surfaceIndex: i,
      seq,
      eventType: event.type,
      role,
      body,
    })
    blocks.push(`[[CTX_TURN ${turnNumber} role=${role}]]\n${body}`)
  }

  const text = blocks.length > 0 ? `${blocks.join('\n\n')}\n` : ''
  return {
    protectCount,
    editableEndExclusive,
    replaceGeneration: session.surface.replaceGeneration,
    contentGeneration: session.surface.contentGeneration,
    turns,
    text,
    sha256: sha256Hex(text),
  }
}

/**
 * Tolerantly parse an arbitrarily-edited mirror file back into ordered sections.
 * - Preserves surviving `[[CTX_TURN N role=<role>]]` headers (including custom roles like `notes`).
 * - Turns stray leading/headerless text into a `user` section.
 * - Drops empty turns (emptying a turn's body removes it).
 */
export function parseEditedContext(editedText: string): ParsedSection[] {
  const normalized = editedText.replace(/\r\n/g, '\n')
  const matches = [...normalized.matchAll(HEADER_RE)]
  const sections: ParsedSection[] = []

  if (matches.length === 0) {
    const body = normalized.trim()
    if (body.length > 0) {
      sections.push({ role: 'user', body })
    }
    return sections
  }

  const firstIndex = matches[0]!.index ?? 0
  const lead = normalized.slice(0, firstIndex).trim()
  if (lead.length > 0) {
    sections.push({ role: 'user', body: lead })
  }

  for (let i = 0; i < matches.length; i += 1) {
    const match = matches[i]!
    const role = (match[2] ?? 'user').toLowerCase()
    const bodyStart = (match.index ?? 0) + match[0].length
    const bodyEnd = i + 1 < matches.length ? (matches[i + 1]!.index ?? normalized.length) : normalized.length
    const body = normalized.slice(bodyStart, bodyEnd).trim()
    if (body.length > 0) {
      sections.push({ role, body })
    }
  }

  return sections
}

function sameTurn(turn: RenderedTurn, section: ParsedSection): boolean {
  return turn.role.toLowerCase() === section.role.toLowerCase()
    && turn.body.trim() === section.body.trim()
}

/** Render a slice of edited sections into one clean replacement text payload. */
export function formatReplacementSections(sections: readonly ParsedSection[]): string {
  if (sections.length === 0) {
    return '[CLM: context region cleared by agent]'
  }
  if (sections.length === 1 && (sections[0]!.role === 'user' || sections[0]!.role === 'notes')) {
    const only = sections[0]!
    return only.role === 'notes' ? `[role=notes]\n${only.body}` : only.body
  }
  return sections
    .map(section => `[${section.role}]\n${section.body}`)
    .join('\n\n')
}

/**
 * Compute the minimal valid DeepSeek Harness surface replacement plan that
 * realizes the agent's edits to the mirror file while preserving the longest
 * untouched prefix and suffix and maintaining tool-call/result balance.
 */
export function planSurfaceSync(
  snapshot: EditableSurfaceSnapshot,
  editedText: string,
  session: Session,
): SurfaceSyncPlan {
  if (snapshot.turns.length === 0) return { kind: 'noop' }

  const normalizedEdited = editedText.replace(/\r\n/g, '\n')
  if (sha256Hex(normalizedEdited) === snapshot.sha256) {
    return { kind: 'noop' }
  }

  const editedSections = parseEditedContext(normalizedEdited)
  const originalTurns = snapshot.turns

  // Check semantic equality (e.g. only trailing whitespace changed).
  if (
    editedSections.length === originalTurns.length
    && originalTurns.every((turn, idx) => sameTurn(turn, editedSections[idx]!))
  ) {
    return { kind: 'noop' }
  }

  // Verify every turn in the snapshot still exists on the live surface at the same seq.
  const liveNodes = session.surface.nodes
  const seqSet = new Set(liveNodes)
  for (const turn of originalTurns) {
    if (!seqSet.has(turn.seq)) {
      return { kind: 'noop' }
    }
  }

  // Fast path: exact 1-to-1 rewrite of a single `tool/result` node.
  if (editedSections.length === originalTurns.length) {
    const diffIndices: number[] = []
    for (let i = 0; i < originalTurns.length; i += 1) {
      if (!sameTurn(originalTurns[i]!, editedSections[i]!)) {
        diffIndices.push(i)
      }
    }
    if (diffIndices.length === 1) {
      const idx = diffIndices[0]!
      const targetTurn = originalTurns[idx]!
      const editedSection = editedSections[idx]!
      if (targetTurn.eventType === 'tool/result' && editedSection.role === 'tool') {
        return {
          kind: 'tool-result-rewrite',
          seq: targetTurn.seq,
          surfaceIndex: targetTurn.surfaceIndex,
          newText: editedSection.body,
        }
      }
    }
  }

  // General path: find longest untouched prefix and suffix to maximize prefix KV cache reuse.
  let prefixKeep = 0
  while (
    prefixKeep < originalTurns.length
    && prefixKeep < editedSections.length
    && sameTurn(originalTurns[prefixKeep]!, editedSections[prefixKeep]!)
  ) {
    prefixKeep += 1
  }

  let suffixKeep = 0
  while (
    suffixKeep < originalTurns.length - prefixKeep
    && suffixKeep < editedSections.length - prefixKeep
    && sameTurn(
      originalTurns[originalTurns.length - 1 - suffixKeep]!,
      editedSections[editedSections.length - 1 - suffixKeep]!,
    )
  ) {
    suffixKeep += 1
  }

  let dirtyStart = prefixKeep
  let dirtyEnd = originalTurns.length - 1 - suffixKeep

  // Pure insertion between two unchanged turns: absorb one adjacent turn so we have a valid span to replace.
  if (dirtyStart > dirtyEnd) {
    if (dirtyStart > 0) {
      dirtyStart -= 1
      prefixKeep -= 1
    } else {
      dirtyEnd = 0
      suffixKeep = Math.max(0, suffixKeep - 1)
    }
  }

  // Expand dirty boundaries outward until both cuts are tool-pairing balanced.
  while (dirtyStart > 0 && !toolPairingBalancedBefore(session, originalTurns[dirtyStart]!.seq)) {
    dirtyStart -= 1
  }
  while (
    dirtyEnd < originalTurns.length - 1
    && !toolPairingBalancedAfter(session, originalTurns[dirtyEnd]!.seq)
  ) {
    dirtyEnd += 1
  }

  // Verify the final cuts are genuinely balanced; if not, refuse to corrupt tool pairing.
  const startSeq = originalTurns[dirtyStart]!.seq
  const endSeq = originalTurns[dirtyEnd]!.seq
  if (!toolPairingBalancedBefore(session, startSeq) || !toolPairingBalancedAfter(session, endSeq)) {
    return { kind: 'noop' }
  }

  // Collect every live surface node inside [startSeq .. endSeq] (inclusive).
  const liveStartIdx = liveNodes.indexOf(startSeq)
  const liveEndIdx = liveNodes.indexOf(endSeq)
  if (liveStartIdx === -1 || liveEndIdx === -1 || liveStartIdx > liveEndIdx) {
    return { kind: 'noop' }
  }
  const shadowedSeqs = liveNodes.slice(liveStartIdx, liveEndIdx + 1)

  // Map the expanded boundaries back onto editedSections so absorbed turns are preserved.
  const effectiveSuffixKeep = originalTurns.length - 1 - dirtyEnd
  const editedSliceStart = dirtyStart
  const editedSliceEnd = Math.max(editedSliceStart, editedSections.length - effectiveSuffixKeep)
  const replacementSections = editedSections.slice(editedSliceStart, editedSliceEnd)

  return {
    kind: 'span-replace',
    startSeq,
    endSeq,
    shadowedSeqs,
    replacementText: formatReplacementSections(replacementSections),
    preservedPrefixTurns: dirtyStart,
    preservedSuffixTurns: effectiveSuffixKeep,
  }
}
