# 问题面板 → 自动修复流水线：可行性分析与实现要点

> 目标：群内 @机器人 记录一个问题（BUG / 优化）后，面板上可以一键（或按规则自动）派单：
> 新开一个会话，基于 **GitHub 主分支 + 已部署版本（默认主分支最新 tag，可配正则）** 分析代码，
> 再依次派 **子 agent** 做「BUG 复现 → 代码修改 → 提交 PR」，全过程状态回写到问题面板。
>
> 本文只回答问题「能不能做、怎么做、坑在哪」，不含实现代码。
> 事实依据：本机运行中的 DSH（`DSH_PROFILE=desktop`，v 见 `$DSH_INSTALL_DIR/package.json`）的
> 服务契约、`dsh-schedule` / `dsh-agent-preset` 安装包源码，以及本机 `git` / `gh` 实测。

---

## 1. 结论

**能做，但不是全链路都能做。** 拆成 7 个环节看：

| 环节 | 可行性 | 依据 / 缺口 |
| --- | --- | --- |
| ① 记录问题时触发 | ✅ 现成 | 已有 `triage()` 写 issue store，加一个钩子即可 |
| ② 新开一个会话 | ✅ 现成 | `ctx.sessionController.create` + `resolveAgent` + `prompt`（`dsh-schedule` 就是这么实现「新会话投递」的） |
| ③ 解析「已部署版本」 | ✅ 现成 | 纯 git：`git tag --merged origin/main --sort=-v:refname` |
| ④ 派子 agent 分阶段干活 | ✅ 现成 | `ctx.subagents.startActivation`，支持 `outputSchema` 结构化回传 |
| ⑤ 隔离工作区（每个 issue 一份代码） | ⚠️ 需装实验包 | `ctx.worktrees` 契约存在，但**本 profile 未挂载**；可退化用 `git worktree add` |
| ⑥ BUG 复现 | ⚠️ 取决于产品可测性 | 这是最弱一环，见 §5.4 |
| ⑦ 提交 PR | ❌ 没有 DSH 原生能力 | `ctx.forge` **没有创建 PR 的方法**（只有观察/评审/合并）；本机 **未安装 `gh`**（git 2.43 已装） |

净结论：**④③②① 是「接线」，⑦⑤⑥ 是「新造」**。其中 ⑦ 有三条可落地路径（§6），推荐 `gh` 优先 + REST API 兜底。
建议按 M1→M3 分三期（§9），M1 只做「只读分析 + 报告回面板」，风险最低且当天可用。

---

## 2. 已验证的事实（可直接依赖）

### 2.1 创建会话并投放第一条消息

`dsh-schedule` 的 `runtime.ts` 是官方「插件如何新开会话并投递消息」的范本，逐字参考：

```js
// 1) 创建（cwd 决定工作目录，agentPreset 决定这个会话装了什么工具）
const { sessionId } = await ctx.sessionController.create({
  cwd: worktreePath,          // 可选
  agentPreset: 'issue-fixer', // 可选：预设 id
})

// 2) 拿到活的 Agent（返回 { agent } 或 { error }，不是抛异常）
const resolved = await ctx.sessionController.resolveAgent(sessionId)
if (resolved.error) throw new Error(resolved.error.code)
const agent = resolved.agent

// 3) 投递第一条消息（Remote 方法，Host 侧可直接调用；content 是 PromptContentPart[]）
await ctx.sessionController.prompt({
  requestId: crypto.randomUUID(),        // SessionRequestId（品牌化字符串）
  sessionId,
  mode: 'queue',                          // 'queue' | 'steer'
  content: [{ type: 'text', text: brief }],
})
```

要点：
- **不要自己拼 `UserMessage`**。`dsh-schedule` 用的是 `createUserMessage({...})`，那是内部包；
  我们用 `sessionController.prompt` 就绕开了消息构造（也绕开了对 `@deepseek-ai/*` 的依赖，
  保持插件「零 deepseek 依赖」的现有设计）。
- `resolveAgent` 返回的是**带 `error` 字段的结果对象**，session 不存在时不会 reject。

### 2.2 让新会话出现在左侧列表

创建出来的会话默认不挂在任何工作区下。官方做法两步：

```js
// 挂到 cwd 对应的 Workspace（失败只记日志，不阻断）
const ws = await ctx.get('workspaceRegistry')?.resolveByPath(worktreePath)
await ws?.attachSession(sessionId)

// 命名（避免列表里全是「新会话」）
ctx.get('sessionTitle')?.rename(agent.session, `[#${issue.id}] ${issue.title}`)
```

> 注意：`workspaceRegistry.resolveByPath` 只匹配**已注册**的工作区。所以 worktree 若不在其中，
> 要先 `workspaceRegistry.create(path, title)` 注册。这一步是需要实测的细节（见 §10）。

### 2.3 派子 agent（结构化回传）

```js
const act = await ctx.subagents.startActivation({
  provider: 'local',        // 本机子 agent provider，名称见 §10 待确认
  label: 'repro',           // 面板里显示的名字
  name: 'repro',            // 模型可引用的名字
  childId: crypto.randomUUID(), // 可选：预留一个会话 id
  parent: agent,            // 必须是活的 Agent ← 这就是为什么需要「协调者会话」
  cwd: worktreePath,
  prompt: [{ type: 'text', text: '复现这个 BUG……' }],
  outputSchema: { type: 'object', properties: { reproduced: { type: 'boolean' }, ... }, required: ['reproduced'] },
  signal,                   // AbortSignal
  delivery: 'caller',       // 'caller' | 'parent'：结果投递给谁
})

act.result   // Promise<SubagentResult>
//  → { output, structured?, diagnostic?, stopReason: 'completed'|'aborted'|'error'|'max-tokens'|'refusal' }
act.dispose() // 收尾
```

- **`outputSchema` → `result.structured`**：子 agent 的结论可以是**校验过的 JSON**，
  父会话不用解析散文。这是整条流水线里最值钱的一个能力。
- 配套控制面：`subagents.sendMessage`（追加指令）、`interrupt`（中止）、
  `listDescendants`（列出子会话树）。
- 子会话本身是**完整会话**（`origin: 'subagent'` + `parentSession`），有独立日志，可单独打开查看。

### 2.4 会话生命周期钩子（回写状态用）

不需要轮询日志，可用事件：

| 事件 | 用途 |
| --- | --- |
| `agent/status` | `idle ⇄ running`，判断一个阶段结束 |
| `agent/error` | 某步失败 |
| `session/event` | 每个事件提交后触发（做进度条用，慎用，量大） |
| `api-session/status` | 客户端侧关心的运行态 |

另外 `agent.whenIdle()` 返回 Promise（schedule 用它判断「这次投递跑完了」），比订阅事件更省。

### 2.5 版本解析（已部署版本 = 主分支最新 tag）

```sh
git fetch --tags --force --prune origin
# 限定「已在主分支上」的 tag，再按版本序取最新
git tag --merged origin/main --list '<可选正则或 v*>' --sort=-v:refname | head -1
```

- `--merged origin/main` 是**关键**：保证选中的 tag 是 main 的祖先，而不是某个特性分支上的。
- `-v:refname` 是版本序（`v1.10.0 > v1.9.0`）；若 tag 不是版本号风格，改用 `--sort=-creatordate`。
- 取到 tag 后再 `git rev-parse <tag>` 固化 commit sha，写进 issue 记录，复现结论才有意义。
- 用户可配 `deployRef: { mode: 'latest-tag' | 'regex' | 'branch' | 'sha', pattern? }`。
- 本机实测：`git 2.43.0`；`gh` **未安装**（`Get-Command gh` 失败）。

---

## 3. 架构：一个协调者会话 + N 个子 agent

关键约束：**子 agent 必须有一个父 Agent**（`startActivation` 的 `parent` 字段）。
而插件是消息驱动的，**没有 ambient agent**（`ctx.agents.currentInitiator()` 在 QQ 消息回调里是 `undefined`）。

所以拓扑只能是：**插件只负责「造一个会话」，会话里的 agent 自己派子 agent。**

```
QQ @机器人 消息
  │
  ├─ triage() 判定为问题 → 写 issue store（现状，不动）
  │    └─ [闸门] 自动派单 or 面板手动点「分析」
  │
  ▼
Pipeline（插件内，无 agent）
  1. resolveTarget()      git fetch + 选 tag → { ref, sha }
  2. prepareWorkspace()   git worktree add <dir> <sha> -b fix/issue-<id>
  3. createSession()      sessionController.create({ cwd, agentPreset:'issue-fixer' })
  4. announce()           workspace attach + rename
  5. dispatch()           sessionController.prompt({ content: brief })
  6. watch()              agent.whenIdle() / agent/status → 更新流水线状态
  │
  ▼
协调者会话（preset: issue-fixer，cwd = worktree）
  │  读代码、定位、写计划
  ├─ subagent #1 repro   （仅 BUG）outputSchema{ reproduced, artifact, steps }
  ├─ subagent #2 fix      outputSchema{ changed, testsPassed, diffSummary }
  └─ subagent #3 pr       commit / push / PR → outputSchema{ prUrl, branch, sha }
  │
  └─ 每阶段调用插件工具 qq_issue_update({ issueId, phase, status, ... }) → 回写面板
```

为什么不是「插件直接派子 agent」：因为没有 `parent` 可用。硬凑一个父（比如拿某个活着的会话）语义错误，
而且子会话会挂到别人的树下面。

为什么「流水线逻辑写在 preset 而不是插件代码里」：
- 阶段的提示词、工具白名单、系统提示都属于「这个会话是什么 agent」的问题，preset 是最合适的载体；
- 改流水线 = 改 YAML + 重装 bundle，不用改 JS、不用重开进程；
- 插件代码只剩「造环境 + 投递 + 收状态」，可测试性好。

**代价**：协调者会话必须是「听话」的——它要按 preset 里的剧本走。所以协议要落到**工具调用**上，
而不是靠它自己记得（见 §7）。

---

## 4. 状态机

issue 记录里新增 `pipeline` 字段：

```
                         ┌────────────┐
   (无) ──触发──▶ queued  │ 等待并发槽 │
                         └─────┬──────┘
                               ▼
        ┌──────────────▶ preparing ──失败──▶ failed
        │                      │            (错误码 + 阶段)
        │                      ▼
        │                  analyzing ──判定不需要修──▶ analyzed_only（终态）
        │                      │
        │            ┌─────────┴─────────┐
        │        (BUG)│                   │(优化/无复现要求)
        │            ▼                   ▼
        │        reproducing             │
        │            │ 复现失败            │
        │            ├──────▶ needs_info  │ (回给群里问一句)
        │            ▼                   │
        │         fixing ◀────────────────┘
        │            │
        │            ▼
        │        submitting ──▶ pr_opened（终态，带 prUrl）
        │            │
        └─ 取消/超时/错误 ──▶ failed / cancelled
```

- 每个状态迁移都带 `{ at, by: 'coordinator'|'plugin', note }`，写进 issue 记录，面板直接渲染时间线。
- `needs_info` 是重要设计：复现不了时**不要瞎改**，而是回到群里补问一句（这是产品化必须的）。
- 终态只有 `analyzed_only / pr_opened / failed / cancelled / needs_info`。

---

## 5. 逐环节实现要点

### 5.1 触发与闸门（安全第一）

默认**不自动派单**。理由：一条 QQ 群里的话直接导致「创建分支 + 改代码 + 推远端」，
一旦分类器误判（把闲聊当 BUG），代价是仓库里多个莫名其妙的 PR。

建议：
| 场景 | 默认行为 |
| --- | --- |
| `kind = bug` 且 `severity = 高` 且 `config.autoDispatch` 开启 | 自动派单 |
| 其他 | 面板卡片上出现「分析」按钮，人工点 |

闸门配置项：`autoDispatch: 'off' | 'high-bug' | 'all'`（默认 `off`）。

### 5.2 工作区隔离

每个 issue 一个 worktree，目录建议 `%LOCALAPPDATA%\pm-robot\worktrees\<repo>\issue-<id>`，
分支 `fix/issue-<id>-<slug>`（BUG）或 `perf/issue-<id>-<slug>`（优化）。

两条路：
1. **`ctx.worktrees.create(agent, { name, from })`** —— 官方实验包 `@deepseek-ai/dsh-experimental-worktree`。
   返回值 `{ path, branch, baseCommit, repositoryRoot }`，且会把调用者会话的 cwd 切过去；
   会话归档时自动回收干净的 checkout。**但本 profile 未挂载（`listConfigs` entries 为空）**，
   要用得先装这个 bundle。
2. **纯 `git worktree add`** —— 插件直接跑命令，零依赖、行为完全可控，但要自己管清理
   （issue 关闭/合并后 `git worktree remove`）。**M1/M2 建议走这条。**

主仓库本身建议用**独立镜像目录**（`git clone --mirror` 或普通 clone），不要复用用户自己的开发 checkout，
避免 fetch/分支污染。

### 5.3 会话与 preset

- `agentPreset: 'issue-fixer'`，随插件 bundle 一起装（`@deepseek-ai/dsh-agent-preset` 声明式，
  见 `references/compositions.md`）。preset 里放：
  - persona：约束「只在 worktree 内改代码；不许改 CI 配置；不许 force push」；
  - 工具白名单：bash / read / write / edit / grep / glob + `qq_issue_update`（**不含** qq_send 等其他插件工具）；
  - 预算：`maxTokens` / 最大步数。
- 模型路由：`agentDefaultModel.currentSelection()`；创建时可显式传 `agentOptions: { provider, model }`，
  建议给流水线配**便宜一档的模型**（子 agent 尤其）。
- **一个 context 只能有一个 compaction 实现**之类的前置条件不涉及此处，但要注意：
  流水线会话会长跑，务必确认该会话的压缩策略可用（本 profile `dsh-compaction-basic` 行存在）。

### 5.4 复现（最弱一环，必须先把话说清楚）

「复现」只有在**产品可被自动化验证**时才有确定含义。三档，按仓库现状选：

| 模式 | 含义 | 产物 |
| --- | --- | --- |
| `test` | 存在测试框架：子 agent 写一个**失败的测试** | 失败用例 + 输出 |
| `command` | 有可跑的命令行/脚本入口 | 复现脚本 + 日志 |
| `manual` | 只能靠人 | 复现步骤清单（此时不应该自动改代码） |

**硬约束建议**：`repro` 子 agent 返回 `reproduced: false` 时，流水线进入 `needs_info` 而不是 `fixing`。
「修一个没复现的 bug」是这条流水线最容易产出垃圾 PR 的地方。

优化类问题没有「复现」，直接进 `fixing`，但要求先给**度量基线**（改前性能数据），否则无法证明改进。

### 5.5 改代码

- 子 agent 在 worktree 里改，改完必须自己跑 `test`/`lint`（如果仓库有）。
- 提交粒度：一个 issue 一个 commit（squash），message 带 `fix(#<issueId>): ...`。
- 不允许触碰：`.github/workflows/**`、`package.json` 的 scripts、任何 secret 文件（写进 preset 的禁令 + 插件的 pre-push 校验）。

### 5.6 提交 PR —— **DSH 没有这个能力**

实测 `ctx.forge` 的方法清单里**没有 `createChangeRequest`**：`fetch / diff / merge / submitReview /
markReady / rerunChecks / updateBranch / findByHead / readiness / watch …`，全是**围绕已存在 PR** 的操作。
所以「开 PR」必须外部完成。三条路：

| 方案 | 前置 | 优点 | 缺点 |
| --- | --- | --- | --- |
| A. `gh pr create` | 装 `gh` + `gh auth login`（一次性交互） | 最省事，行为与人工一致 | 本机未装；凭证在用户 home，非 DSH 托管 |
| B. GitHub REST `POST /repos/{o}/{r}/pulls` | fine-grained PAT（`contents:write` + `pull_requests:write`） | 无需装工具；凭证可进 `ctx.credentials` | 要自己写请求/错误处理 |
| C. 只 push + 打印 compare 链接 | git 凭证即可 | 零额外凭证 | 需要人工点一下 |

推荐：**B 为主，C 兜底**；如果用户愿意装 `gh`，A 最省事。
另外两个细节：
- 一律开 **draft PR**，永不自动 merge；
- 幂等：推送前先 `ctx.forge?.findByHead(repo, branch)` 判断分支上是否已有开着的 PR，避免重复开。

### 5.7 状态回写与面板

面板目前是**只读**的。要显示流水线进度，补两条通道：

1. **写通道**：`ctx.webServer.register({ method: 'POST', path: '/api/qq-bot/issues/:id/pipeline', handler })`
   （`webServer` 服务已在，路由注册即可；现有取数通道同理）。
2. **读通道**：面板卡片加「流水线」区块 + 「打开会话」按钮（跳到该 session）。
   如果需要实时刷新，用 SSE 或 `session/event` → 本地缓存 + 客户端轮询（M2 再说）。

回写契约用**工具**而不是猜输出（见 §7）。

---

## 6. 配置文件草案（插件 Config Schema）

> 状态更新：`autoFix.*` 这一组字段**已经落地**为 `index.js` 里的 `export const Config`，
> 并出现在插件管理页的配置页上（`plugins.row.config`）。下面是等价的 YAML 形态，
> 用于说明每一项存到 profile 的 `cordis.patch.yml` 里长什么样。

```yaml
- id: qq-bot
  name: '@local/dsh-qq-bot'
  config:
    # …现有 QQ 配置…
    autoFix:
      enabled: false
      autoDispatch: 'off'            # off | high-bug | all
      maxConcurrent: 1               # 同时跑的流水线数（git 冲突 + 成本）
      repo:
        remote: 'git@github.com:owner/product.git'   # 或 https
        mirrorDir: 'C:/Users/xxx/AppData/Local/pm-robot/repo-mirror'
        baseBranch: 'main'
        deployRef:
          mode: 'latest-tag'         # latest-tag | regex | branch | sha
          pattern: '^v\\d+\\.\\d+\\.\\d+$'
        tagScope: 'merged'           # merged(=只要 main 上的) | all
      branchPrefix: 'fix/issue-'
      worktreeRoot: 'C:/Users/xxx/AppData/Local/pm-robot/worktrees'
      repro:
        mode: 'test'                 # test | command | manual
        command: 'pnpm test'
      pr:
        mode: 'api'                  # gh | api | compare-link
        draft: true
        tokenCredential: 'github/pat'
      budget:
        perIssueMinutes: 30
        perSubagentTokens: 120000
      preset: 'issue-fixer'
```

---

## 7. 回写契约：一个工具，而不是解析散文

插件向 preset 暴露一个工具（这决定整条流水线是否「可判定」）：

```jsonc
{
  "name": "qq_issue_update",
  "description": "把流水线阶段结果写回问题面板。每个阶段结束必须调用一次。",
  "parameters": {
    "type": "object",
    "properties": {
      "issueId":   { "type": "integer" },
      "phase":     { "enum": ["target", "analyze", "repro", "fix", "pr"] },
      "status":    { "enum": ["running", "ok", "failed", "blocked", "needs-info"] },
      "ref":       { "type": "string" },   // 选中的 tag / sha
      "branch":    { "type": "string" },
      "prUrl":     { "type": "string" },
      "reproduced":{ "type": "boolean" },
      "artifact":  { "type": "string" },   // 复现产物路径（失败用例/日志）
      "note":      { "type": "string" }
    },
    "required": ["issueId", "phase", "status"]
  }
}
```

- 每次调用 = 一次状态迁移落库 + 面板可见 + 写进 issue 时间线。
- `status: 'blocked'` / `'needs-info'` 会让插件自动在群里回一条（复用现有 `qq_send`）。
- 插件侧同时校验：`phase` 不能倒退、`prUrl` 必须是该 repo 的 URL、`branch` 不能是 `main`。

---

## 8. 安全与成本

| 风险 | 缓解 |
| --- | --- |
| 误判导致乱开 PR | 默认 `autoDispatch: off` + 人工点「分析」+ 只开 draft PR |
| 会话改错目录 | session 的 `cwd` 固定为 worktree；preset 禁止 `cd` 出界 |
| 推送污染主分支 | 分支名强制前缀；`pre-push` 校验拒绝 `main`；不自动 merge |
| 成本失控 | `maxConcurrent: 1` + 每子 agent token 预算 + 总时长超时（`AbortSignal` 一路贯穿） |
| git 竞争 | 每 issue 独立 worktree；同 repo 的 fetch 串行化（插件内一把 mutex） |
| 凭证泄漏 | `ctx.credentials` 存 PAT；不写进 issue 记录、不进日志 |
| 审查负担 | PR 描述自动带上「问题原文 + 复现产物 + 改了哪些文件 + 残留风险」 |

---

## 9. 分期落地

**M1（1~2 天，只读，当天可用）**
面板加「分析」按钮 → 解析 tag → worktree → 起会话（`agentPreset` 只给读权限）→ 会话把分析结论
用 `qq_issue_update` 写回 → 卡片展示分析报告 + 「打开会话」。
**不碰代码、不碰 PR。** 这一步验证的正是「会话能不能被插件造出来并驱动」这个最大不确定性。

**M2（2~3 天，本地修复）**
加 `repro` 子 agent（`outputSchema` 结构化）+ `fix` 子 agent；产物是**本地分支 + 测试通过**，
不 push。面板显示「已复现 / 已修复 / 未复现」。

**M3（2~3 天，提 PR）**
接方案 B（REST）+ C（兜底链接）；幂等检查；draft PR；PR 状态（checks）可用 `ctx.forge` 若已装
`dsh-experimental-forge-github` 则读，否则轮询 GitHub API。

---

## 10. 未验证 / 需实测的点（诚实清单）

1. **`ctx.worktrees` 在本 profile 是否可用**：`@deepseek-ai/dsh-experimental-worktree` 的
   `listConfigs` 返回 `entries: []`（未挂载）→ M1/M2 用纯 git。
2. **`ctx.forge` 是否已注册 provider**：`dsh-experimental-forge-github` 包存在，但未验证本 profile 是否启用；
   不影响「开 PR」（本来就没这个能力），只影响 PR checks 的读取方式。
3. **`subagents` 的 provider 名称**：本机有 `dsh-subagent-spawn-in-process` / `dsh-subagent-fork-in-process`，
   实际 `provider` 字符串需用 `ctx.subagents.getProvider(name)` 或 `listConfigs` 确认（不要照抄本文的 `'local'`）。
4. **`sessionController.create` / `prompt` / `resolveAgent` 是 Host 内部契约**：`dsh-schedule` 就是这么用的，
   但它们是「Host API 的 Remote 面」，不是给第三方插件承诺的稳定 API。建议在插件里包一层
   `SessionLauncher` 适配器，把 4 个调用点集中，升级时只改一处。
5. **`workspaceRegistry.resolveByPath` 对未注册路径的行为**：需要在 M1 里跑一次真实用例确认
   （未注册时应先 `workspaceRegistry.create`）。
6. **QQ 群消息里的图片如何进入新会话**：图片存在于 issue 记录（HTTP URL）。子 agent 需要看图时，
   要么由插件下载到 worktree 旁的 `docs/issues/<id>/`，要么用 `ctx.attachments.saveImage` 转成附件。
   推荐前者（简单、可审计）。

---

## 11. 需要你拍板的 4 件事

1. **目标仓库**是哪个（`owner/repo`）？主分支是 `main` 吗？它就是群友在用的那个产品吗？
2. **PR 方式**：装 `gh`（最省事）、给一个 fine-grained PAT（走 REST）、还是只 push 出链接人工开？
3. **BUG 能不能自动化复现**：这个仓库有没有能跑的测试/启动脚本？（决定 `repro.mode` 取值，也决定 M2 是否可行）
4. **闸门**：自动派单还是面板手动点？自动的话，只对「高优先级 BUG」还是全部？

---

## 12. 一页速查（实现时的调用清单）

```js
// 选版本
git fetch --tags --force --prune origin
git tag --merged origin/main --list '<regex>' --sort=-v:refname   // 取第一条

// 隔离工作区
git worktree add <wt> -b fix/issue-<id> <sha>

// 造会话
const { sessionId } = await ctx.sessionController.create({ cwd: wt, agentPreset: 'issue-fixer' })
const { agent } = await ctx.sessionController.resolveAgent(sessionId)
const ws = await ctx.get('workspaceRegistry')?.resolveByPath(wt)
await ws?.attachSession(sessionId)                 // 让会话出现在左侧工作区下
ctx.get('sessionTitle')?.rename(agent.session, `[#${id}] ${title}`)
await ctx.sessionController.prompt({ requestId: uuid(), sessionId, mode: 'queue', content: [{ type: 'text', text: brief }] })

// 等在会话内（preset 剧本）：
//   const act = await ctx.subagents.startActivation({ provider, label, parent: agent, cwd, prompt, outputSchema, signal, delivery })
//   const { structured, stopReason } = await act.result

// 回来
await agent.whenIdle()
```
