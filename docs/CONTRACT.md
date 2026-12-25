# dsh-codex-fleet 模块契约 v1（所有实现必须遵守）

参考 https://github.com/asdetycv1zzc/dsh-better-subagent.git 的「更好派发 codex 子代理」目标独立实现。
ESM (.mjs)，Node>=22，零外部运行时依赖（仅 node 内置）。所有子进程/时钟/随机/文件系统依赖可注入，单测不得真的调用 codex 或联网。
禁止 git commit（主线程统一）。只改自己写范围内文件。失败抛 CodexFleetError（lib/errors.mjs），工具层捕获转 {ok:false,code,message}。

## 背景事实（已实测，勿推翻 codex 0.174.0）
- codex 认证走 /root/.codex/config.toml，插件不依赖任何 env key。
- 新会话：codex -C <dir> -s <sandbox> [-m model] [-c model_reasoning_effort="<effort>"] exec --json --skip-git-repo-check -（prompt 从 stdin 给，末尾 -）。
- 续发：codex -C <dir> -s <sandbox> exec resume <threadId> --json --skip-git-repo-check -；threadId 不变。
- 成功流顶层类型：thread.started{thread_id}、item.started{item}、item.completed{item}、turn.started、turn.completed{usage}。
  item.type ∈ error|agent_message|reasoning|command_execution。
- 每条成功流都混着 3 条 item.type==="error" 警告（unrecognized config settings / model metadata fallback）→ 绝不能把 item.type==="error" 当失败。
- 失败形状：无效模型 exit=1 且流内有 {"type":"error"} + {"type":"turn.failed","error":{...}}；resume 不存在 thread exit=1 stdout 空 stderr "no rollout found..."；非法 sandbox exit=2 无流；超时/中断 kill 后无 turn.completed。
- 成功判据：exitCode===0 且 completed===true（看到 turn.completed）；否则 failed/timeout。
- usage 原始 {input_tokens,cached_input_tokens,cache_write_input_tokens,output_tokens,reasoning_output_tokens}；input_tokens 含缓存，归一化 inputTokens = max(0, input_tokens - cached_input_tokens - cache_write_input_tokens)。
- 记录：会话记录存插件 stateDir 下 JSONL；另可只读定位 /root/.codex/sessions/**/rollout-*-<threadId>.jsonl。
- 可用子代理/模型：默认继承本机 codex 配置；调用方可传 model/reasoningEffort。

## 数据形状
Config = { stateDir:'/root/.dsh/state/codex-fleet', codexBin:'codex', defaultCwd:'', defaultModel:'', defaultReasoningEffort:'', defaultSandbox:'read-only', defaultTimeoutMs:600000, maxConcurrency:4, maxTasksPerDispatch:500, allowDangerousSandbox:false }
SANDBOX_MODES = ['read-only','workspace-write','dangerously-bypass-approvals-and-sandbox']
Usage = { inputTokens, cachedInputTokens, cacheWriteInputTokens, outputTokens, reasoningOutputTokens }
TaskRecord = { taskId:'t1'|'t2'..., name:string, threadId:string|null, status:'queued'|'running'|'completed'|'failed'|'timeout'|'cancelled', cwd:string, model:string, reasoningEffort:string, sandbox:string, promptChars:number, promptPreview:string(<=200), startedAt:string|null, finishedAt:string|null, durationMs:number|null, exitCode:number|null, signal:string|null, finalText:string, usage:Usage|null, warnings:string[], error:string|null, recordPath:string }
Job = { jobId:'job-<base36 ts>-<4 hex>' 匹配 /^job-[a-z0-9-]{4,64}$/, kind:'dispatch'|'message', createdAt:string, updatedAt:string, state:'queued'|'running'|'completed'|'partial'|'failed'|'cancelled', cwd:string, options:{concurrency,timeoutMs,sandbox,model,reasoningEffort}, tasks:TaskRecord[] }

## 模块与导出
- lib/errors.mjs: class CodexFleetError extends Error {code}; ErrorCodes={CONFIG,INPUT,NOT_FOUND,STATE,CODEX,TIMEOUT,CANCELLED}; invariant(cond,code,msg); toFailure(err)->{ok:false,code,message}。
- lib/config.mjs: normalizeConfig(raw={},options={})->Config（校验：stateDir 绝对路径非空、codexBin 非空、defaultSandbox 合法、defaultTimeoutMs 正数、maxConcurrency 1..16、maxTasksPerDispatch 1..500）；export defaultConfig; export Config（~standard validate 同 reaction-menu 模式，validate(input) 失败返回 issues）；resolveCodexBin 可选。
- lib/codex-cli.mjs: SANDBOX_MODES; buildExecArgs({cwd,sandbox,model?,reasoningEffort?,outputSchemaPath?})->string[]; buildResumeArgs({cwd,sandbox,model?,reasoningEffort?,threadId})->string[]; parseCodexJsonl(stdout)->{events,threadId,finalText,usage,warnings,error,turnFailed,completed}; runCodex({args,stdin,timeoutMs,codexBin,spawnImpl?,cwd?,env?,maxStdoutBytes?})->Promise<{exitCode,signal,stdout,stderr,timedOut,spawnError}>（超时 SIGTERM 后短暂再 SIGKILL，清理定时器）；executeCodexTask({prompt,threadId?,cwd,sandbox,model,reasoningEffort,timeoutMs,codexBin,spawnImpl?,now?})->Promise<{ok:boolean,status:'completed'|'failed'|'timeout',exitCode,signal,timedOut,threadId,finalText,usage,warnings,error,events,stderrTail,durationMs}>（new vs resume 自动选 buildExecArgs/buildResumeArgs；绝不把 item error 警告当失败）。
- lib/jobs.mjs: createJobStore({stateDir,now?,fsImpl?})->{ ensureDir(), saveJob(job), loadJob(jobId), listJobs({limit?})->Job摘要[]（createdAt 降序）, jobFilePath(jobId) }。原子写（临时文件+rename），目录 0700/文件 0600，jobId 路径穿越守卫，单文件 <8MiB，缺文件抛 NOT_FOUND，坏 JSON 抛 STATE，loadJob 返回结构校验后的对象。
- lib/records.mjs: createRecordWriter({stateDir,now?})->{ writeTaskRecord(jobId,taskId,{meta,events,result}) , recordPath(jobId,taskId) }（JSONL：首行 {"type":"meta",...}，中间逐条事件 {"type":"event","event":...}，末尾 {"type":"result",...}）；readTaskRecord({stateDir,jobId,taskId,view='summary'|'full',start?,end?})->{jobId,taskId,view,total,events?,result}（full 分页 [start,end) 事件下标，summary 仅 meta/result 摘要）；findRolloutFile(threadId,{sessionsDir='/root/.codex/sessions'})->path|null（递归有限深度匹配 rollout-*-<threadId>.jsonl）；readRolloutMessages(threadId,{sessionsDir})->{path, messages:[{role,text}]}（缺失返回 null 或抛 NOT_FOUND，按契约实现者定并写测试）。所有超出 stateDir 的路径必须守卫（trace/越权 taskId 抛 INPUT）。
- lib/dispatcher.mjs: createDispatcher({config,deps:{spawnImpl?,now?,random?,logger?,store?,records?,runCodex?,pathExists?}})->{dispatch,status,message,read,list,cancel}。
  * dispatch({tasks,cwd?,concurrency?,sandbox?,model?,reasoningEffort?,timeoutMs?,wait=true})->Promise<Job 摘要>：tasks 1..maxTasksPerDispatch；每项 prompt 非空 <=200000 字符，name 可选，可覆盖 cwd/model/reasoningEffort/sandbox/timeoutMs；cwd 必须存在的目录（绝对或相对解析），缺省 config.defaultCwd 或 process.cwd()；sandbox dangerously-bypass 仅 config.allowDangerousSandbox===true 允许；并发池同时最多 concurrency 个（默认 config.maxConcurrency），保持 tasks 顺序；每个任务开始写 running、结束回写 completed/failed/timeout；状态更新持久化；wait=false 立即返回（后续后台继续，进程内 Promise 保留）；wait=true 等全部完成后返回最终 Job。
  * status({jobId})->Job；message({threadId,prompt,cwd?,sandbox?,model?,reasoningEffort?,timeoutMs?,wait=true})->Job（kind:'message'，单任务携带 threadId 续发）；read({jobId,taskId?,view,start,end})->records 结果（taskId 省略时取任务 0）；list({limit?})->{jobs}；cancel({jobId})->{jobId,state,cancelledTaskIds}（cancelled 任务 status='cancelled'，正在跑的通过 kill 信号终止，排队的不再启动）。
- lib/host.mjs + index.js（index.js 已建）: export const name='dsh-codex-fleet', inject=Object.freeze(['tools']), apply(ctx,config){ctx.effect(()=>mountCodexFleet(ctx,config))}; export mountCodexFleet(ctx,rawConfig,deps={})（deps.dispatcher 可注入，缺省 createDispatcher；deps.now 等透传）。用 ctx.tools.register({name,description,parameters,output,execute}) 注册六工具（args 走 JSON schema；执行结果 {ok:true,...result} 或 toFailure；ctx.effect 返回值是 dispose）。工具：codex_fleet_dispatch、codex_fleet_status、codex_fleet_message、codex_fleet_read、codex_fleet_list、codex_fleet_cancel；参数如文档末尾。
- lib/records/host 等不得在 import 时启动进程/写盘。

## 工具参数（host）
- codex_fleet_dispatch: required ['tasks']; tasks: array 1..500 of {name?, prompt(required), cwd?, model?, reasoningEffort?, sandbox?, timeoutMs?, outputSchemaPath?}; 可选 cwd, concurrency(1..16), sandbox, model, reasoningEffort, timeoutMs, wait(boolean default true)。返回 Job。
- codex_fleet_status: required ['jobId']。返回 Job。
- codex_fleet_message: required ['threadId','prompt']; 可选 cwd, sandbox, model, reasoningEffort, timeoutMs, wait=true。返回 Job。
- codex_fleet_read: required ['jobId']; 可选 taskId, view('summary'|'full' default 'summary'), start(>=0), end(>=0)。返回 records 结果。
- codex_fleet_list: 可选 limit(1..100 default 20)。返回 {jobs:[...]}。
- codex_fleet_cancel: required ['jobId']。返回 {jobId,state,cancelledTaskIds}。

## 测试约定
node:test + node:assert/strict；每个模块配 test/<name>.test.mjs；不真实 spawn codex、不真实发请求、不写真实 stateDir（用 fs.mkdtempSync(os.tmpdir())）；spawnImpl/runCodex mock；覆盖正常/异常/超时/取消/并发上限/续发/记录分页/路径穿越/错误码。不要用网络。


Batch limit 500 applies to logical tasks only; aggregate task input <=8 MiB,
initial state <=2 MiB. Unique dispatcher-owned taskId; no caller overrides,
duplicate persisted IDs rejected. Configured maxConcurrency (1..16) is a
shared in-process active ceiling over all batches, not the logical count.
Per-request concurrency may lower but not exceed it. Explicit provider
rate-limit failures close new dispatch within the current instance; no
automatic retry. For >64 tasks, full task record remains the canonical
result and status stores a bounded preview. List remains a bounded list
of jobs, but a returned job includes all up to 500 task summaries.
