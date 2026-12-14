# dsh-codex-fleet

把 Codex CLI 当作 DeepSeek Harness (DSH) 的批量子代理来派发：一次派多个任务并行跑、随时查状态、向已有会话续发消息、读取运行记录、取消任务。

> 参考 asdetycv1zzc/dsh-better-subagent 的目标独立实现，走 codex exec --json 通道（无需官方 codex provider 暴露 prepareContinuable）。

## 前置条件

- DSH >= 0.2.0、Node >= 22（仅用内置模块，零外部依赖）
- 本机已安装 codex CLI 并已配置认证（默认 ~/.codex/config.toml）。插件不读取/不依赖任何环境变量密钥。
- 本机实测版本：codex 0.174.0。

## 安装

在本机 DSH profile 的 node_modules 放入构建产物（或 npm pack 后安装），再执行 `dsh --profile web --dump-config` 确认 dsh-codex-fleet 已加载。cordis.patch.yml 默认 config: {}，即可用默认配置启用。

## 配置

| 键 | 默认值 | 说明 |
|---|---|---|
| stateDir | /root/.dsh/state/codex-fleet | 任务与记录落盘目录（0700/0600） |
| codexBin | codex | codex 可执行文件 |
| defaultCwd | "" | 未指定 cwd 时的默认工作目录（空则用进程 cwd） |
| defaultModel / defaultReasoningEffort | "" | 透传给 codex（-m / -c model_reasoning_effort="..."） |
| defaultSandbox | read-only | read-only / workspace-write / dangerously-bypass-approvals-and-sandbox |
| defaultTimeoutMs | 600000 | 单个任务超时（毫秒） |
| maxConcurrency | 4 | 并发池大小（1..16） |
| maxTasksPerDispatch | 16 | 单次 dispatch 最大任务数（1..64） |
| allowDangerousSandbox | false | 只有显式 true 才允许危险沙箱 |

## 工具

- codex_fleet_dispatch({tasks:[{name?,prompt,cwd?,model?,reasoningEffort?,sandbox?,timeoutMs?}], cwd?, concurrency?, sandbox?, model?, reasoningEffort?, timeoutMs?, wait?}) — 批量并行派发 codex 任务，返回 Job（wait 默认 true；false 时立即返回 jobId 后台继续）。
- codex_fleet_status({jobId}) — 查看 Job 与各任务状态/结果。
- codex_fleet_message({threadId, prompt, cwd?, sandbox?, model?, reasoningEffort?, timeoutMs?, wait?}) — 向已有 codex 线程续发消息（codex exec resume <threadId>，threadId 不变）。
- codex_fleet_read({jobId, taskId?, view:"summary"|"full", start?, end?}) — 读取任务记录（summary 只给结果；full 按事件下标分页；另有只读 fallback 读取 ~/.codex/sessions/**/rollout-*-<threadId>.jsonl）。
- codex_fleet_list({limit?}) — 最近的任务列表。
- codex_fleet_cancel({jobId}) — 取消排队/运行中的任务（SIGTERM，短延迟后 SIGKILL）。

所有工具成功返回 {ok:true, ...}，失败返回 {ok:false, code, message}（code：CONFIG/INPUT/NOT_FOUND/STATE/CODEX/TIMEOUT/CANCELLED）。

## 行为约定（实测 codex 0.174.0）

- 新建：codex -C <cwd> -s <sandbox> [-m model] exec --json --skip-git-repo-check -，prompt 走 stdin。
- 续发：codex -C <cwd> -s <sandbox> exec resume <threadId> --json --skip-git-repo-check -。
- 成功判据：退出码 0 且流中出现 turn.completed。Codex 每次成功流都会混入 3 条 item.type === "error" 的警告（未识别配置 / 模型元数据兜底），插件只把它们记入 warnings，不当作失败。
- 失败：turn.failed / 顶层 {"type":"error"} / 退出码非 0 / 无 turn.completed / 超时。
- usage：inputTokens = input_tokens - cached_input_tokens - cache_write_input_tokens（input_tokens 含缓存）。
- 任务落盘：<stateDir>/jobs/<jobId>.json、<stateDir>/records/<jobId>-<taskId>.jsonl（首行 meta、逐条 event、末行 result）。

## 安全说明

- 默认 read-only 沙箱；dangerously-bypass-approvals-and-sandbox 需在配置显式打开 allowDangerousSandbox: true。
- 任务 prompt 限制 200000 字符、单次最多 16 个任务、并发 1..16。
- 插件在 import 时不会 spawn 进程或写文件；所有子进程/时钟/随机/文件系统依赖均可注入以便测试。

## 测试

npm test（node:test，全部 mock，不真实调用 codex、不联网）、npm run check、npm pack。

## License

MIT
