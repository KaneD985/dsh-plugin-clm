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

- **Session mirror.** Inspect the active history in `.dsh/clm/LIVE_CTX_<sessionId>.txt`. Turn headers identify each role. CLM exports the mirror from the session and restores it when an external edit is detected.
- **Recoverable tool output.** Under context pressure or on `/compact`, the host selects the eligible tool exchange with the largest estimated savings. It replaces the completed call and its plain-text result with a checkpoint containing the tool name, call ID, status and original result event number. The agent can use `clm_read_tool_output` to read that result in pages from the same session.
- **Token pressure and steering.** Token gauges and threshold reminders help the agent manage its budget. Use `/clm steer` to adjust its context-management instructions during a session.
- **Overflow recovery.** When the provider reports `CONTEXT_WINDOW_EXCEEDED`, CLM can compact older history and retry.

**Upgrading from an editable mirror.** Move any notes you want to keep to a separate project file before upgrading. Shell scripts and editor integrations that wrote the mirror must use the host's compaction operations to change active history. The mirror remains a plaintext copy inside the configured directory. Existing sessions keep their history, including edits accepted by an earlier version. Start a new session when you need a history built entirely under the new policy.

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
| `/clm` or `/clm status` | Show the mirror path, token pressure, session statistics and active steering policy |
| `/clm steer <instruction>` | Set a live natural-language context-management policy for the current session |
| `/clm steer --clear` | Clear the session steering policy |
| `/clm sync` | Check the mirror and restore external changes from the active session |
| `/clm refresh` | Force re-render the mirror file from the current live surface |
| `/compact` | Fold one eligible tool exchange if it saves at least 256 estimated tokens |

## Configuration

Configure under the `clm` entry in your profile's `cordis.patch.yml` (or via the DSH Web/Desktop Settings UI):

| Option | Default | Description |
| --- | --- | --- |
| `mirrorDir` | `".dsh/clm"` | Directory for mirrored context files (relative to workspace `cwd` or absolute) |
| `protectInitialUser` | `true` | Exclude the system prompt and initial user task from the exported history |
| `editGate` | `"fit"` | Legacy setting. Both values (`"fit"` and `"shrink"`) keep the mirror export-only |
| `contextBudgetTokens` | `0` | Explicit token budget (`0` = auto-detect from active model's context window) |
| `reserveTokens` | `2048` | Output reserve tokens subtracted from context budget |
| `nudgeRatios` | `[0.5, 0.75, 0.9]` | One-shot reminder thresholds (auto re-armed after shrinking below threshold) |
| `urgentRatio` | `0.85` | Fraction of the effective budget at which urgent reminders and automatic tool folding begin. With `0`, urgent reminders stop and folding begins at the full effective budget. |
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
