# dsh-plugin-clm

面向 [DeepSeek Harness (`dsh`)](https://github.com/deepseek-ai/deepseek-harness) 的 **Context Language Model (CLM)** 插件组合包。

[English](./README.md)

> **来源致谢与声明（Attribution & Credits）**
>
> 本项目是面向 DeepSeek Harness (`dsh`) 的独立社区 TypeScript 实现，核心思想与机制源自论文 **[Context Language Models](https://arxiv.org/abs/2609.37725)**（Shao et al., 2026）以及华盛顿大学、Meta Superintelligence Labs、MIT、Trillium Labs 开源的官方参考仓库 **[facebookresearch/context-language-models](https://github.com/facebookresearch/context-language-models)**。
>
> *Context as a File* 范式、编辑门控与 In-Context Steering 的原创贡献均归属于原论文作者与上游项目团队。本仓库未直接复制上游代码，为独立社区插件，与 Meta Platforms, Inc. 及 DeepSeek AI 无官方隶属或背书关系。详见 [NOTICE](./NOTICE)。

---

## 核心特性

- **实时上下文镜像文件（Context as a File）**：将每个会话的可编辑实时上下文镜像为 `.dsh/clm/LIVE_CTX_<sessionId>.txt`（按 `[[CTX_TURN N role=...]]` 分段，自动写入目录级 `.gitignore` 避免污染仓库 `git status`）。
- **接管默认自动压缩**：组合包自动禁用固定摘要后端 `compaction-basic`，以 `ClmCompactionEngine` 注册为 `ctx.compaction`，让模型直接通过常规 Shell/Python/文件工具自主删减冗余输出、卸载大块内容、维护工作状态表或自建 `role=notes` 笔记。
- **最小前缀失效同步（Prefix-Preserving Minimal Diff）**：
  - 单个 `tool/result` 改写走 1-to-1 原地替换快速路径，不触碰配对的 `assistant/message`；
  - 跨轮次改写自动保留最长未改动前缀与后缀（最大化复用 KV Cache），自动对齐 `tool-call` / `tool-result` 平衡边界，并自动保护未闭合的活跃工具调用尾部。
- **100% 无损回放兼容**：仅使用 `dsh` 标准原生事件（`compaction/prune`、`user/message`、`tool/result`），底层只追加日志、Web UI 历史记录与回放全部不受影响，即使后续卸载插件历史会话仍可正常打开。
- **编辑门控（`fit` / `shrink`）与阶梯提醒**：防止误操作导致上下文膨胀（被拒时自动回滚磁盘镜像文件），提供紧凑的 token 压力仪表与自动重新布防的阈值提醒。
- **自然语言即时调控（In-Context Steering）**：通过 `/clm steer <指令>` 随时用一句话改变模型的上下文管理策略。
- **上下文溢出兜底保护**：遭遇上游 `CONTEXT_WINDOW_EXCEEDED` 时自动安全折叠早期平衡历史并重试。

## 安装方式

要求 DeepSeek Harness `>=0.2.0-0`、Node.js `>=22.19.0`。本仓库已包含预编译的 `lib/` 产物，通过 GitHub 地址安装时**免构建脚本、开箱即用**。

### 方式一：在 DSH Desktop / Web 客户端界面安装（推荐）

打开左侧边栏的 **插件（Plugins）** 页，点击安装并输入：

```text
github:KaneD985/dsh-plugin-clm
```

### 方式二：通过命令行安装

按需将 `desktop` 替换为 `web` 或你的自定义 profile 名称：

```bash
dsh plugin --profile desktop add github:KaneD985/dsh-plugin-clm
```

启用后会自动关闭默认的 `compaction-basic` 并挂载 `dsh-plugin-clm`。

## 交互命令

| 命令 | 说明 |
| --- | --- |
| `/clm` 或 `/clm status` | 查看当前镜像文件路径、token 压力、编辑统计与 Steering 策略 |
| `/clm steer <自然语言策略>` | 为当前会话实时设置上下文管理引导策略（如“每个子任务完成后清理该子任务上下文”） |
| `/clm steer --clear` | 清除当前会话的自定义 Steering 策略 |
| `/clm sync` | 立即把你在编辑器中手动修改的镜像文件同步回会话上下文 |
| `/clm refresh` | 强制从当前会话 surface 重新渲染镜像文件 |
| `/compact` | 同步待提交的镜像编辑（或刷新镜像文件） |

## 配置项

可在 profile 的 `cordis.patch.yml` 的 `clm` 条目下或 DSH 设置页配置：

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `mirrorDir` | `".dsh/clm"` | 镜像文件目录（相对工作区 `cwd` 或绝对路径） |
| `protectInitialUser` | `true` | 将系统提示词与首条用户任务固定在可编辑区之外 |
| `editGate` | `"fit"` | `"fit"`（预算内允许任意编辑）或 `"shrink"`（严格要求缩减） |
| `contextBudgetTokens` | `0` | 显式 token 预算（`0` = 自动使用当前模型上下文窗口） |
| `reserveTokens` | `2048` | 为模型输出预留的 token 余量 |
| `nudgeRatios` | `[0.5, 0.75, 0.9]` | 阶梯式一次性提醒阈值（压回阈值下方后自动重新布防） |
| `urgentRatio` | `0.85` | 超过该比例时每轮发出紧急压缩提醒（`0` 关闭） |
| `overflowFallback` | `true` | 遇到 `CONTEXT_WINDOW_EXCEEDED` 时启用安全溢出兜底 |
| `maxOverflowRetries` | `3` | 单轮连续溢出兜底最大重试次数 |
| `steeringInstruction` | `""` | 默认自然语言上下文管理引导策略 |
| `showContextGauge` | `true` | 每次工具返回后附带紧凑 token 用量状态条 |
| `cleanupOnDispose` | `true` | Agent 销毁时自动清理对应的镜像文件 |

> **1M 上下文窗口使用建议**：默认 `contextBudgetTokens: 0` 会沿用模型完整窗口（如 1M 时 50% 提醒要到 ~500K tokens 才触发）。如果希望模型更积极保持上下文精简、降低调用成本，建议将 `contextBudgetTokens` 设为 `64000` 或 `128000`，或配置一条默认 `steeringInstruction`。

## 安全边界说明

CLM 范式会将活跃上下文镜像为工作区内的可写文件（`.dsh/clm/LIVE_CTX_<sessionId>.txt`），因此同一目录下具有写权限的其他进程理论上也能修改该文件。建议仅在**受信任的工作区或隔离容器沙箱**内使用本插件，避免在未隔离环境下执行不可信脚本。

## 本地开发与验证

```bash
pnpm install
pnpm run typecheck
pnpm run build
pnpm run test
```

## 学术引用

如果你喜欢 Context Language Models 的理念，请引用原论文并关注官方项目 [facebookresearch/context-language-models](https://github.com/facebookresearch/context-language-models)：

```bibtex
@article{shao2026clm,
  title={Context Language Models},
  author={Shao, Rulin and Shen, Shannon Zejiang and Yin, Junjie Oscar and Li, Yuetai and Wang, Minheng and Ivison, Hamish and Poovendran, Radha and Lambert, Nathan and Xiao, Teng and Lewis, Mike and Yih, Wen-tau and Zettlemoyer, Luke and Koh, Pang Wei},
  journal={arXiv preprint arXiv:2609.37725},
  year={2026}
}
```

## 开源协议

MIT — 详见 [LICENSE](./LICENSE) 与 [NOTICE](./NOTICE)。
