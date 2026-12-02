/**
 * Original CLM system-prompt instructions tailored for DeepSeek Harness,
 * including In-Context Steering support.
 */

import type { ResolvedClmConfig } from './config.js'

export interface ClmPromptContext {
  readonly mirrorDisplayPath: string
  readonly effectiveBudgetTokens: number
  readonly config: ResolvedClmConfig
  /** Dynamic per-session steering override (e.g. via `/clm steer`), taking precedence over config. */
  readonly runtimeSteering?: string
}

export function buildClmSystemPromptSection(params: ClmPromptContext): string {
  const { mirrorDisplayPath, effectiveBudgetTokens, config, runtimeSteering } = params
  const budgetLine = effectiveBudgetTokens > 0
    ? `Active context target: ~${effectiveBudgetTokens.toLocaleString('en-US')} tokens (updated usage appears after tool runs).`
    : 'Estimated context usage appears after tool runs.'

  const gateLine = config.editGate === 'shrink'
    ? 'Edit gate (`shrink`): modifications are synced only when they decrease total token count.'
    : effectiveBudgetTokens > 0
      ? `Edit gate (\`fit\`): modifications are synced whenever the resulting context stays within ~${effectiveBudgetTokens.toLocaleString('en-US')} tokens.`
      : 'Edit gate (`fit`): keep edits concise and focused so context stays manageable.'

  const steering = (runtimeSteering ?? config.steeringInstruction).trim()
  const steeringBlock = steering.length > 0
    ? `\n### Session Steering Policy\n${steering}\n`
    : ''

  const protectedScope = config.protectInitialUser
    ? 'the system prompt and initial user message remain pinned outside the file'
    : 'the system prompt remains pinned outside the file'

  return `## Live Context Management (CLM File Mirror)

${budgetLine}

Your editable conversation state is mirrored to \`${mirrorDisplayPath}\` before every step. Whenever you modify this file with shell or file-editing tools, DeepSeek Harness validates the change and applies it directly to your live context for subsequent turns (while preserving the full append-only transcript for the user).

### Mirror Structure & Editing Guidelines
- Editable turns start at 1 and use \`[[CTX_TURN <n> role=<role>]]\` headers (${protectedScope}).
- **Edit programmatically instead of copying long text.** Use a short script or targeted file edit matched on turn headers:
\`\`\`bash
python3 - <<'PY'
import re
path = "${mirrorDisplayPath}"
data = open(path).read()
# Replace turn 4 with a compact summary:
data = re.sub(
    r"(\\[\\[CTX_TURN 4 [^\\]]*\\]\\]).*?(?=\\n\\[\\[CTX_TURN|\\Z)",
    r"\\1\\n[summary: inspected config.ts:48; root cause identified]",
    data,
    flags=re.S,
)
open(path, "w").write(data)
PY
\`\`\`
- Avoid printing the entire mirror file with \`cat\` unless necessary—its contents are already visible in your active context.
- Retain headers for turns you want to keep; clearing a turn's body drops it. Custom note blocks such as \`[[CTX_TURN 1 role=notes]]\` are supported for compact working state, TODO ledgers, or offloaded file pointers.
- ${gateLine}

### Cache-Aware Compaction Tips
- **Leave earlier stable turns intact**: untouched leading and trailing turns stay unmodified on the session surface, maximizing prefix KV cache reuse.
- **Prefer batched cleanups**: compacting a completed sub-investigation in one edit is cheaper than many tiny edits.
- **Keep durable specifics**: retain exact file paths, line numbers, error messages, and verified conclusions when condensing tool logs.${steeringBlock}`
}
