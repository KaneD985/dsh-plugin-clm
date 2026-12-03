import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  SessionBudgetTracker,
  buildClmSystemPromptSection,
  evaluateEditGate,
  parseEditedContext,
  readMirrorFile,
  removeMirrorFile,
  resolveClmConfig,
  resolveMirrorLocation,
  writeMirrorFile,
} from '../src/index.js'

describe('resolveClmConfig', () => {
  it('returns sensible defaults', () => {
    const cfg = resolveClmConfig()
    expect(cfg.mirrorDir).toBe('.dsh/clm')
    expect(cfg.protectInitialUser).toBe(true)
    expect(cfg.editGate).toBe('fit')
    expect(cfg.nudgeRatios).toEqual([0.5, 0.75, 0.9])
    expect(cfg.urgentRatio).toBe(0.85)
    expect(cfg.overflowFallback).toBe(true)
  })

  it('sorts and deduplicates nudgeRatios and rejects invalid options', () => {
    const cfg = resolveClmConfig({ nudgeRatios: [0.8, 0.4, 0.8, 1.2, -0.1] })
    expect(cfg.nudgeRatios).toEqual([0.4, 0.8])
    expect(() => resolveClmConfig({ mirrorDir: '   ' })).toThrow()
    expect(() => resolveClmConfig({ urgentRatio: 1.0 })).toThrow()
  })
})

describe('parseEditedContext', () => {
  it('parses standard headers, custom roles like notes, and drops emptied turns', () => {
    const raw = [
      'Leading unheaded reminder',
      '',
      '[[CTX_TURN 1 role=notes]]',
      'STATE: best score = 0.992',
      '',
      '[[CTX_TURN 2 role=assistant]]',
      '',
      '[[CTX_TURN 3 role=tool]]',
      'kept observation',
    ].join('\n')

    const parsed = parseEditedContext(raw)
    expect(parsed).toEqual([
      { role: 'user', body: 'Leading unheaded reminder' },
      { role: 'notes', body: 'STATE: best score = 0.992' },
      { role: 'tool', body: 'kept observation' },
    ])
  })

  it('handles headerless free-text rewrites and CRLF line endings', () => {
    const parsed = parseEditedContext('## COMPACT STATE\r\nDone with phase 1.\r\n')
    expect(parsed).toEqual([{ role: 'user', body: '## COMPACT STATE\nDone with phase 1.' }])
  })
})

describe('evaluateEditGate', () => {
  it('allows growth under fit mode when within effective budget', () => {
    const res = evaluateEditGate({
      mode: 'fit',
      effectiveLimitTokens: 30000,
      beforeTotalTokens: 5000,
      afterTotalTokens: 6500,
      beforeSpanTokens: 1000,
      afterSpanTokens: 2500,
      fileName: 'LIVE_CTX_s1.txt',
    })
    expect(res.accepted).toBe(true)
    expect(res.note).toContain('Edit synced')
  })

  it('rejects growth under fit mode when exceeding budget', () => {
    const res = evaluateEditGate({
      mode: 'fit',
      effectiveLimitTokens: 30000,
      beforeTotalTokens: 28000,
      afterTotalTokens: 31000,
      beforeSpanTokens: 2000,
      afterSpanTokens: 5000,
      fileName: 'LIVE_CTX_s1.txt',
    })
    expect(res.accepted).toBe(false)
    expect(res.note).toContain('Edit reverted')
    expect(res.note).toContain('30,000-token ceiling')
  })

  it('rejects any growth under shrink mode even below budget', () => {
    const res = evaluateEditGate({
      mode: 'shrink',
      effectiveLimitTokens: 30000,
      beforeTotalTokens: 5000,
      afterTotalTokens: 5200,
      beforeSpanTokens: 1000,
      afterSpanTokens: 1200,
      fileName: 'LIVE_CTX_s1.txt',
    })
    expect(res.accepted).toBe(false)
    expect(res.note).toContain('"shrink"')
  })
})

describe('SessionBudgetTracker', () => {
  it('fires one-shot thresholds, re-arms after shrinking, and fires urgent persistently', () => {
    const cfg = resolveClmConfig({
      contextBudgetTokens: 10000,
      reserveTokens: 0,
      nudgeRatios: [0.5, 0.75],
      urgentRatio: 0.9,
    })
    const tracker = new SessionBudgetTracker()

    // Below 50%: no nudge.
    expect(tracker.evaluate(4000, undefined, cfg, '.dsh/clm/LIVE.txt').nudge).toBeNull()

    // Crosses 50%: fires once.
    const at55 = tracker.evaluate(5500, undefined, cfg, '.dsh/clm/LIVE.txt')
    expect(at55.nudge).toContain('CLM NOTICE')
    expect(at55.nudge).not.toContain('in .dsh/clm/LIVE.txt')
    expect(at55.gauge).toContain('55%')

    // Still at 60%: does not repeat 50% notice.
    expect(tracker.evaluate(6000, undefined, cfg, '.dsh/clm/LIVE.txt').nudge).toBeNull()

    // Shrinks back to 30% -> re-arms 50%.
    expect(tracker.evaluate(3000, undefined, cfg, '.dsh/clm/LIVE.txt').nudge).toBeNull()
    expect(tracker.evaluate(5200, undefined, cfg, '.dsh/clm/LIVE.txt').nudge).toContain('CLM NOTICE')

    // Hits urgent band (92%): fires on every turn persistently.
    const urgent = tracker.evaluate(9200, undefined, cfg, '.dsh/clm/LIVE.txt').nudge
    expect(urgent).toContain('CLM URGENT')
    expect(urgent).not.toContain('in .dsh/clm/LIVE.txt')
    expect(tracker.evaluate(9300, undefined, cfg, '.dsh/clm/LIVE.txt').nudge).toContain('CLM URGENT')
  })
})

describe('mirror file helpers', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('writes atomically, creates local .gitignore, detects edits, and cleans up', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-clm-unit-'))
    dirs.push(tmp)

    const loc = resolveMirrorLocation(tmp, '.dsh/clm', 'sess/01:alpha')
    expect(loc.displayPath).toMatch(/^\.dsh\/clm\/LIVE_CTX_sess_01_alpha\.txt$/)

    writeMirrorFile(loc, 'hello context\n')
    expect(fs.readFileSync(path.join(loc.directory, '.gitignore'), 'utf8')).toBe('*\n')

    const read1 = readMirrorFile(loc)
    expect(read1?.text).toBe('hello context\n')

    removeMirrorFile(loc)
    expect(readMirrorFile(loc)).toBeNull()
  })
})

describe('buildClmSystemPromptSection', () => {
  it('renders mirror path, budget, and optional In-Context Steering policy', () => {
    const cfg = resolveClmConfig({
      steeringInstruction: 'Compact at sub-question boundaries and back up before editing.',
    })
    const text = buildClmSystemPromptSection({
      mirrorDisplayPath: '.dsh/clm/LIVE_CTX_s1.txt',
      effectiveBudgetTokens: 30000,
      config: cfg,
    })
    expect(text).toContain('.dsh/clm/LIVE_CTX_s1.txt')
    expect(text).toContain('30,000 tokens')
    expect(text).toMatch(/read.only|output.only|one.way/i)
    expect(text).not.toContain('python3 -')
    expect(text).toContain('Compact at sub-question boundaries')
  })
})
