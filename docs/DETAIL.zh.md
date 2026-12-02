# CLM 自主上下文管理（Context as a File）

用 **Context Language Model (CLM)** 的“上下文即文件”机制替代 DeepSeek Harness 默认的自动摘要压缩（`compaction-basic`）。

> 理念源自论文 *Context Language Models*（Shao et al., 2026, arXiv:2609.37725）及官方仓库 [facebookresearch/context-language-models](https://github.com/facebookresearch/context-language-models)。本插件为面向 DeepSeek Harness 的独立社区实现。

## 工作原理

1. 每步推理前，CLM 将当前会话历史导出到 `.dsh/clm/LIVE_CTX_<sessionId>.txt`。各段以 `[[CTX_TURN N role=...]]` 为标题，默认省略系统提示词和首条用户任务。
2. 检测到磁盘镜像被编辑时，插件会丢弃改动，按宿主会话内容重新导出。脚本和文件编辑工具可以将工作笔记写在单独的项目文件中。
3. 执行 `/compact` 或宿主报告上下文压力时，CLM 会查找已完成的独立工具调用，要求结果仅含一个文本块，且结果本身比折叠记录至少多 256 个估算 token。插件从符合条件的调用中选出预计总节省量最大的一组。会话日志保留原始事件，折叠记录标明工具名、调用 ID、执行状态和结果事件序号。 CLM 会跳过通过保留工具 `run_code` 发起的组合调用，以及原文读取工具自己返回的分页。
4. 折叠记录仍在当前上下文中时，模型可将其 `resultSeq` 传给 `clm_read_tool_output`，从当前会话日志中读回原文。将返回的 `nextOffset` 作为 `offset` 传入即可获取下一页。发生上下文溢出时，CLM 会先尝试折叠工具调用，必要时再裁剪较早的历史。

自动折叠的有效预算等于配置的预算或当前模型的上下文窗口减去输出预留量。默认用量达到 85% 时开始尝试折叠。将 `urgentRatio` 设为零时，阈值为全部有效预算。缺少预算信息时，仍可手动执行 `/compact`，也可以在实际溢出时触发折叠。

镜像目录可能包含敏感对话。运行不受信任的项目脚本时，应限制脚本对宿主会话日志与配置的访问。

## 常用命令

- `/clm status` — 查看当前镜像文件路径、token 用量与会话统计
- `/clm steer <策略>` — 用一句话自然语言即时调整上下文管理策略
- `/clm sync` — 检查镜像，发现外部改动时从当前会话重新导出
