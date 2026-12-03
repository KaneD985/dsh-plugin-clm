# dsh-plugin-clm

**Context Language Model (CLM)** plugin bundle for [DeepSeek Harness (`dsh`)](https://github.com/deepseek-ai/deepseek-harness).

[中文文档](./README.zh.md)

> **Attribution & Credits**
>
> This project is an independent, community-maintained TypeScript implementation for DeepSeek Harness inspired by the paper **[Context Language Models](https://arxiv.org/abs/2609.37725)** (Shao et al., 2026) and the official reference repository **[facebookresearch/context-language-models](https://github.com/facebookresearch/context-language-models)** by researchers at the University of Washington, Meta Superintelligence Labs, MIT, and Trillium Labs.
>
> All credit for the *Context as a File* paradigm, edit-gating concepts, and In-Context Steering belongs to the original authors. This plugin contains no copied source code from `facebookresearch/context-language-models` and is not affiliated with or officially endorsed by Meta Platforms, Inc. or DeepSeek AI. See [NOTICE](./NOTICE) for full details.

---

## Features

- **Context as a File**: Mirrors each session's editable live context to `.dsh/clm/LIVE_CTX_<sessionId>.txt` using `[[CTX_TURN N role=...]]` headers (with an automatic local `.gitignore` so your repository stays clean).
- **Direct Model Agency**: Replaces fixed automatic summarization (`compaction-basic`) with `ClmCompactionEngine` (`ctx.compaction`), letting the model prune stale outputs, offload large payloads, create custom note blocks (e.g. `role=notes`), or maintain compact working state via ordinary shell/file tools.
- **Prefix-Preserving Minimal Diff Sync**:
  - Single `tool/result` edits perform a 1-to-1 in-place surface replacement without disturbing the paired `assistant/message`.
  - Multi-turn edits preserve the longest untouched leading prefix and trailing suffix (maximizing KV cache reuse), automatically align boundaries to tool-call/tool-result balance, and protect in-flight unanswered tool calls.
- **Non-Destructive & Replay-Safe**: Built purely on DeepSeek Harness's standard append-only log and surface replacement events (`compaction/prune`, `user/message`, `tool/result`), so your full transcript, Web UI history, and replay stay 100% intact even if the plugin is later removed.
- **Edit Gate (`fit` / `shrink`) & Escalating Nudges**: Guards against accidental context inflation (with automatic file rollback) and attaches compact token gauges and re-arming threshold reminders.
- **In-Context Steering (`/clm steer`)**: Change the agent's context-management policy on the fly with a single natural-language instruction.
- **Overflow Safety Net**: Automatically recovers from `CONTEXT_WINDOW_EXCEEDED` errors via balanced fallback pruning.

## Installation

Requires DeepSeek Harness `>=0.2.0-0` and Node.js `>=22.19.0`. Prebuilt `lib/` artifacts are tracked in this repository so GitHub installation works out of the box without running build scripts.

### Option 1: Install in DSH Desktop / Web UI (Recommended)

Open **Plugins** in the left sidebar, click **Install**, and enter:

```text
github:KaneD985/dsh-plugin-clm
```

### Option 2: Install via CLI

Replace `desktop` with `web` (or your target profile name):

```bash
dsh plugin --profile desktop add github:KaneD985/dsh-plugin-clm
```

Enabling the bundle automatically disables `compaction-basic` and mounts `dsh-plugin-clm` as `ctx.compaction`.

## Slash Commands

| Command | Description |
| --- | --- |
| `/clm` or `/clm status` | Show mirror path, token pressure, edit gate, edit stats, and active steering policy |
| `/clm steer <instruction>` | Set a live natural-language context-management policy for the current session |
| `/clm steer --clear` | Clear the session steering policy |
| `/clm sync` | Sync manual edits made to the mirror file immediately |
| `/clm refresh` | Force re-render the mirror file from the current live surface |
| `/compact` | Sync pending mirror edits (or refresh the mirror file) |

## Configuration

Configure under the `clm` entry in your profile's `cordis.patch.yml` (or via the DSH Web/Desktop Settings UI):

| Option | Default | Description |
| --- | --- | --- |
| `mirrorDir` | `".dsh/clm"` | Directory for mirrored context files (relative to workspace `cwd` or absolute) |
| `protectInitialUser` | `true` | Pin both the system prompt and the first human prompt outside the editable file |
| `editGate` | `"fit"` | `"fit"` (accept edits fitting budget) or `"shrink"` (strictly require reduction) |
| `contextBudgetTokens` | `0` | Explicit token budget (`0` = auto-detect from active model's context window) |
| `reserveTokens` | `2048` | Output reserve tokens subtracted from context budget |
| `nudgeRatios` | `[0.5, 0.75, 0.9]` | One-shot reminder thresholds (auto re-armed after shrinking below threshold) |
| `urgentRatio` | `0.85` | Persistent per-turn urgent reminder threshold (`0` disables) |
| `overflowFallback` | `true` | Enable automatic balanced recovery on `CONTEXT_WINDOW_EXCEEDED` |
| `maxOverflowRetries` | `3` | Maximum consecutive overflow fallback retries per turn |
| `steeringInstruction` | `""` | Default natural-language In-Context Steering policy |
| `showContextGauge` | `true` | Append compact token gauge to tool results |
| `cleanupOnDispose` | `true` | Remove session mirror file when the agent is disposed |

> **Tip for 1M-context models**: With `contextBudgetTokens: 0`, the 50% reminder will not fire until ~500K tokens. If you prefer proactive context hygiene and lower token costs, set `contextBudgetTokens` to a tighter target such as `64000` or `128000`, or configure a default `steeringInstruction`.

## Security & Trust Boundary

Because CLM intentionally mirrors active conversation state to a writable file (`.dsh/clm/LIVE_CTX_<sessionId>.txt`) inside the workspace, any process running with write access to that directory can modify the mirror file. Use this plugin in **trusted workspaces or isolated container sandboxes**, and avoid running untrusted build/test scripts in the same directory without isolation.

## Development

```bash
pnpm install
pnpm run typecheck
pnpm run build
pnpm run test
```

## Citation

If you find the Context Language Models paradigm useful, please cite the original paper and visit [facebookresearch/context-language-models](https://github.com/facebookresearch/context-language-models):

```bibtex
@article{shao2026clm,
  title={Context Language Models},
  author={Shao, Rulin and Shen, Shannon Zejiang and Yin, Junjie Oscar and Li, Yuetai and Wang, Minheng and Ivison, Hamish and Poovendran, Radha and Lambert, Nathan and Xiao, Teng and Lewis, Mike and Yih, Wen-tau and Zettlemoyer, Luke and Koh, Pang Wei},
  journal={arXiv preprint arXiv:2609.37725},
  year={2026}
}
```

## License

MIT — see [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
