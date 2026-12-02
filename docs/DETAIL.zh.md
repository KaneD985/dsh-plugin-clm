# CLM 自主上下文管理（Context as a File）

用 **Context Language Model (CLM)** 的“上下文即文件”机制替代 DeepSeek Harness 默认的自动摘要压缩（`compaction-basic`）。

> 理念源自论文 *Context Language Models*（Shao et al., 2026, arXiv:2609.37725）及官方仓库 [facebookresearch/context-language-models](https://github.com/facebookresearch/context-language-models)。本插件为面向 DeepSeek Harness 的独立社区实现。

## 工作原理

1. 每轮推理前，插件会自动将可编辑的实时上下文镜像到 `.dsh/clm/LIVE_CTX_<sessionId>.txt`（按 `[[CTX_TURN N role=...]]` 分段），同时将系统提示词和首条用户任务锁定保护在文件之外。
2. 模型可直接使用常规 Shell / Python / 文件编辑工具裁剪冗余输出、卸载大块数据或维护紧凑状态笔记（支持自建 `role=notes` 等角色）。
3. 工具执行完成后，插件自动计算**最小前缀失效且 tool-pairing 平衡**的改动区间，通过 `dsh` 原生非破坏性替换事件（`compaction/prune` + 替换节点）同步回实时上下文，底层只追加日志与回放历史完全无损保留。

## 常用命令

- `/clm status` — 查看当前镜像文件路径、token 占用与编辑统计
- `/clm steer <策略>` — 用一句话自然语言即时调整上下文管理策略
- `/clm sync` — 将你在本地手动修改的镜像文件立即同步进会话
