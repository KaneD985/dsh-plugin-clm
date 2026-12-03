# CLM (Context as a File)

Replaces DeepSeek Harness's default automatic summary compaction (`compaction-basic`) with **Context Language Model (CLM)** live-context management.

> Inspired by *Context Language Models* (Shao et al., 2026, arXiv:2609.37725) and [facebookresearch/context-language-models](https://github.com/facebookresearch/context-language-models). Independent community plugin for DeepSeek Harness.

## How It Works

1. Before each step, CLM exports the current session history to `.dsh/clm/LIVE_CTX_<sessionId>.txt`. Each section starts with a `[[CTX_TURN N role=...]]` header. The system prompt and first user task are excluded by default.
2. Disk edits are discarded when detected. CLM uses the host session as the source for refreshing the mirror. Tools that write files can use a separate workspace file for notes.
3. On `/compact` or a host pressure signal, CLM looks for a completed, standalone tool call with a single text result. The result alone must exceed the checkpoint by at least 256 estimated tokens. Among eligible exchanges, CLM folds the one with the largest total savings. The session log retains the original events. The checkpoint records the tool name, call ID, status and result event sequence number. CLM skips combined calls through the reserved `run_code` transport and pages returned by its own reader.
4. While the checkpoint is in active history, the agent can call `clm_read_tool_output` with its `resultSeq`. Pass the returned `nextOffset` as `offset` to read the next page. Each call reads from the active session's log. After a context overflow, CLM first tries folding a tool exchange, then falls back to pruning older history if needed.

Automatic folding uses the configured budget or the active model's window, minus the output reserve. It starts at `urgentRatio` (85% by default), or at the full effective budget when urgent reminders are disabled. With no known budget, only the manual and overflow triggers remain available.

The mirror directory can contain sensitive conversation data. Restrict access to the active session log and host configuration when running untrusted project scripts.

## Quick Commands

- `/clm status` — inspect mirror path, token usage, and session statistics
- `/clm steer <policy>` — steer context management with a natural-language instruction
- `/clm sync` — restore any external mirror edits from the active session
