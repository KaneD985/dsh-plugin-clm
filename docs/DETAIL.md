# CLM (Context as a File)

Replaces DeepSeek Harness's default automatic summary compaction (`compaction-basic`) with **Context Language Model (CLM)** live-context management.

> Inspired by *Context Language Models* (Shao et al., 2026, arXiv:2609.37725) and [facebookresearch/context-language-models](https://github.com/facebookresearch/context-language-models). Independent community plugin for DeepSeek Harness.

## How It Works

1. Before each step, the plugin mirrors your editable conversation history to `.dsh/clm/LIVE_CTX_<sessionId>.txt` using `[[CTX_TURN N role=...]]` headers while keeping the system prompt and initial user task protected.
2. The agent edits that file directly using ordinary shell or file tools to summarize old exploration traces, offload large payloads, or keep compact state/notes (including custom roles such as `role=notes`).
3. After tool execution, the plugin computes a prefix-preserving, tool-pairing-safe diff and commits the update as non-destructive DeepSeek Harness surface replacement events (`compaction/prune` + replacement node). Your underlying append-only session log stays completely intact.

## Quick Commands

- `/clm status` — inspect mirror path, token usage, and edit stats
- `/clm steer <policy>` — steer context management with a natural-language instruction
- `/clm sync` — apply manual edits you made directly to the mirror file
