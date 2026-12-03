/**
 * Atomic disk mirror management for CLM live context files.
 */
export interface MirrorFileLocation {
    /** Absolute path on disk where the mirror file lives. */
    readonly absolutePath: string;
    /** Display path shown to the model (workspace-relative when inside cwd, else absolute). */
    readonly displayPath: string;
    /** Basename for concise feedback notices. */
    readonly fileName: string;
    /** Directory containing the mirror file. */
    readonly directory: string;
}
/** Sanitize a session ID into a filesystem-safe filename stem. */
export declare function sanitizeSessionId(sessionId: string): string;
/** Resolve mirror path for a session, preferring workspace-relative paths inside sandbox bounds. */
export declare function resolveMirrorLocation(cwd: string, mirrorDir: string, sessionId: string): MirrorFileLocation;
/**
 * Ensure the mirror directory exists and drops a local `.gitignore` (`*`)
 * inside it so temporary context mirrors never pollute `git status`.
 */
export declare function ensureMirrorDirectory(directory: string): void;
/** Atomically write the mirror file to prevent partial reads by concurrent tools. */
export declare function writeMirrorFile(location: MirrorFileLocation, content: string): void;
/** Compare with host bytes using bounded reads. Disk content never enters the session. */
export declare function compareMirrorFile(location: MirrorFileLocation, text: string): 'equal' | 'different' | 'missing';
/** Read current mirror file content and hash, or null if absent. */
export declare function readMirrorFile(location: MirrorFileLocation): {
    readonly text: string;
    readonly sha256: string;
} | null;
/** Best-effort cleanup of a session's mirror file. */
export declare function removeMirrorFile(location: MirrorFileLocation): void;
//# sourceMappingURL=mirror.d.ts.map