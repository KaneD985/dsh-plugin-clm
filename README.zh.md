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

- **会话镜像。** 在 `.dsh/clm/LIVE_CTX_<sessionId>.txt` 中查看当前历史，各段标题标明消息角色。插件从会话导出镜像，检测到外部编辑后会重新生成文件。
- **可读回的工具输出。** 收到上下文压力信号或执行 `/compact` 时，宿主从符合条件的工具调用中选出预计节省 token 最多的一次。它将已完成的调用和纯文本结果折叠为一条记录，注明工具名、调用 ID、执行状态和原始结果事件序号。模型可通过 `clm_read_tool_output` 在同一会话中分页读回原文。
- **用量提醒与引导。** 插件显示 token 用量，在跨过预算阈值时发出提醒。`/clm steer` 可在会话中调整模型管理上下文的指令。
- **溢出恢复。** 模型服务返回 `CONTEXT_WINDOW_EXCEEDED` 时，CLM 可以压缩较早的历史后重试。

**从可编辑镜像升级。** 升级前请将需要保留的笔记移到单独的项目文件。原先直接写镜像的脚本和编辑器集成，需要改用宿主的压缩操作来更新会话。镜像仍会以明文保存在配置的目录中。已有会话保留旧版本曾接受的改动。需要让所有历史都符合新策略时，请新建会话。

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
| `/clm` 或 `/clm status` | 查看镜像路径、token 用量、会话统计与当前引导策略 |
| `/clm steer <自然语言策略>` | 为当前会话实时设置上下文管理引导策略（如“每个子任务完成后清理该子任务上下文”） |
| `/clm steer --clear` | 清除当前会话的自定义 Steering 策略 |
| `/clm sync` | 检查镜像，发现外部改动时从当前会话重新导出 |
| `/clm refresh` | 强制从当前会话 surface 重新渲染镜像文件 |
| `/compact` | 折叠一组符合条件的工具调用与结果，预计至少节省 256 个 token 时生效 |

## 配置项

可在 profile 的 `cordis.patch.yml` 的 `clm` 条目下或 DSH 设置页配置：

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `mirrorDir` | `".dsh/clm"` | 镜像文件目录（相对工作区 `cwd` 或绝对路径） |
| `protectInitialUser` | `true` | 将系统提示词和首条用户任务排除在导出的历史之外 |
| `editGate` | `"fit"` | 兼容旧配置。`"fit"` 和 `"shrink"` 均保持镜像为单向导出 |
| `contextBudgetTokens` | `0` | 显式 token 预算（`0` = 自动使用当前模型上下文窗口） |
| `reserveTokens` | `2048` | 为模型输出预留的 token 余量 |
| `nudgeRatios` | `[0.5, 0.75, 0.9]` | 阶梯式一次性提醒阈值（压回阈值下方后自动重新布防） |
| `urgentRatio` | `0.85` | 用量达到有效预算的该比例时，发出紧急提醒并尝试自动折叠。取 `0` 时关闭紧急提醒，达到全部有效预算时才尝试折叠。 |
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
