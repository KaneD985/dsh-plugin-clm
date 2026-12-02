/**
 * Atomic disk mirror management for CLM live context files.
 */

import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { sha256Hex } from './context-string.js'

export interface MirrorFileLocation {
  /** Absolute path on disk where the mirror file lives. */
  readonly absolutePath: string
  /** Display path shown to the model (workspace-relative when inside cwd, else absolute). */
  readonly displayPath: string
  /** Basename for concise feedback notices. */
  readonly fileName: string
  /** Directory containing the mirror file. */
  readonly directory: string
}

/** Sanitize a session ID into a filesystem-safe filename stem. */
export function sanitizeSessionId(sessionId: string): string {
  const cleaned = sessionId.replace(/[^A-Za-z0-9._-]/g, '_')
  return cleaned.length > 0 ? cleaned.slice(0, 80) : 'session'
}

/** Resolve mirror path for a session, preferring workspace-relative paths inside sandbox bounds. */
export function resolveMirrorLocation(
  cwd: string,
  mirrorDir: string,
  sessionId: string,
): MirrorFileLocation {
  const directory = path.isAbsolute(mirrorDir)
    ? mirrorDir
    : path.resolve(cwd, mirrorDir)
  const fileName = `LIVE_CTX_${sanitizeSessionId(sessionId)}.txt`
  const absolutePath = path.join(directory, fileName)
  const rel = path.relative(cwd, absolutePath)
  const displayPath = rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel)
    ? rel.split(path.sep).join('/')
    : absolutePath

  return {
    absolutePath,
    displayPath,
    fileName,
    directory,
  }
}

/**
 * Ensure the mirror directory exists and drops a local `.gitignore` (`*`)
 * inside it so temporary context mirrors never pollute `git status`.
 */
export function ensureMirrorDirectory(directory: string): void {
  fs.mkdirSync(directory, { recursive: true })
  const gitignorePath = path.join(directory, '.gitignore')
  if (!fs.existsSync(gitignorePath)) {
    try {
      fs.writeFileSync(gitignorePath, '*\n', { encoding: 'utf8', flag: 'wx' })
    } catch {
      // Ignore concurrent creation races or read-only errors.
    }
  }
}

/** Atomically write the mirror file to prevent partial reads by concurrent tools. */
export function writeMirrorFile(location: MirrorFileLocation, content: string): void {
  ensureMirrorDirectory(location.directory)
  const tmpPath = `${location.absolutePath}.tmp.${randomUUID()}`
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
  try {
    fs.renameSync(tmpPath, location.absolutePath)
  } finally {
    fs.rmSync(tmpPath, { force: true })
  }
}

/** Compare with host bytes using bounded reads. Disk content never enters the session. */
export function compareMirrorFile(location: MirrorFileLocation, text: string): 'equal' | 'different' | 'missing' {
  let fd: number | undefined
  try {
    const size = Buffer.byteLength(text)
    const stat = fs.lstatSync(location.absolutePath)
    if (!stat.isFile() || stat.size !== size) return 'different'
    fd = fs.openSync(location.absolutePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0))
    const opened = fs.fstatSync(fd)
    if (!opened.isFile() || opened.size !== size) return 'different'
    const expected = Buffer.from(text)
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, size))
    let offset = 0
    while (offset < size) {
      const length = fs.readSync(fd, chunk, 0, Math.min(size - offset, chunk.length), offset)
      if (length === 0 || !chunk.subarray(0, length).equals(expected.subarray(offset, offset + length))) return 'different'
      offset += length
    }
    return 'equal'
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return 'missing'
    if (code === 'ELOOP') return 'different'
    throw error
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

/** Read current mirror file content and hash, or null if absent. */
export function readMirrorFile(location: MirrorFileLocation): { readonly text: string; readonly sha256: string } | null {
  try {
    const text = fs.readFileSync(location.absolutePath, 'utf8')
    return { text, sha256: sha256Hex(text.replace(/\r\n/g, '\n')) }
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw error
  }
}

/** Best-effort cleanup of a session's mirror file. */
export function removeMirrorFile(location: MirrorFileLocation): void {
  try {
    fs.unlinkSync(location.absolutePath)
  } catch {
    // Already removed or inaccessible.
  }
}
