/**
 * Atomic disk mirror management for CLM live context files.
 */

import fs from 'node:fs'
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
  const tmpPath = `${location.absolutePath}.tmp.${process.pid}.${Date.now()}`
  fs.writeFileSync(tmpPath, content, 'utf8')
  fs.renameSync(tmpPath, location.absolutePath)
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
