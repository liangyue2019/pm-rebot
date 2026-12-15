# 项目状态交接（STATUS）

> 给未来的自己或新会话看：读完这一页就能接手，不必回溯长对话。
> 最后更新：2026-12-08

## 一句话

DSH 插件 `qq-bot`：把 QQ 官方机器人接进 DeepSeek Harness，群消息经分类后登记为「问题」，在 DSH 侧栏面板查看。

## 仓库与目录

- 远程：`git@github.com:liangyue2019/pm-rebot.git`，分支 `main`
- 本地：`D:\PycharmProjects\pm-robot\qq-bot`（该目录本身即是 git 仓库根）
- 本机 profile：`desktop`，插件以 `link:` 方式安装

```
qq-bot/
├─ index.js            Host 插件（零 @deepseek-ai 依赖，纯 ESM JS）
├─ src/client/         面板源码：index.tsx / IssuePanel.tsx / types.ts
├─ build.mjs           Vite 构建 → 包装成 lazy-CJS 工厂
├─ vite.config.mjs     Vite 库模式配置
├─ dist/client.js      产物（已提交，约 233 KiB）
├─ test/smoke.mjs      15 条离线冒烟测试（无网络）
└─ docs/DETAIL.md      插件详情页
```

## 关键契约（踩过坑，别改错）

| 项 | 规则 |
| --- | --- |
| React | 必须走 `dsh.client.external` 的 `react` / `react-dom`，**不可打包第二份** |
| JSX | 用 classic 转换（`jsx: 'transform'`），避免 `react/jsx-runtime` 说明符 |
| `process.env.NODE_ENV` | Vite 库模式不替换，必须在 `define` 里声明，否则浏览器 `ReferenceError` 且**静默失效** |
| 面板注册 | `main`（keyed，key = 面板 id）放正文；`sidebar.panellist`（id 同值）放入口 |
| 构建守卫 | `build.mjs` 会拒绝含 `process.env` 或未声明 external 的产物 |
| Host 依赖 | 不 import `@deepseek-ai/*`；工具定义直接写原始 JSON Schema |

## 运行数据

- 问题库：`$DSH_HOME/qq-bot/issues.json`（默认 `~/.dsh/qq-bot/`）
- 图片证据：`$DSH_HOME/qq-bot/media/<问题编号>/`
- 凭据优先级：`config` > 进程环境变量 > `.env`（插件目录或上一级），逐字段

## 验证状态

已验证：网关连接（ready）、图片下载、引用提取、分类与 BUG 纠正规则、面板插槽注册、构建守卫、15 条测试。

未验证：面板视觉渲染（我看不到页面）、长文本分段上限的实际表现、`RESUME` 断线续传（未实现）。

## 排障入口

| 手段 | 用途 |
| --- | --- |
| `qq_bot_status` | 网关状态、模型路由、收发计数、最近错误、上轮 turn 原因 |
| `qq_debug_event` | 最近一条入站事件的原始字段（图片/引用结构） |
| `qq_issues` | 查询/改状态 |
| 重载插件 | `plugin_manager` 禁用再启用；**改客户端产物后需刷新页面** |

## 下一步候选（按价值排序）

1. `RESUME` 断线续传：现在断线重连会丢消息
2. 会话映射持久化：插件重载后 QQ↔Agent 映射重建
3. 面板写接口：点击改状态/类型（现在只读）
4. 凭据迁移到 `ctx.credentials`
5. 暗色模式：订阅客户端 `theme` 服务，切换 antd 算法

## 常用命令

```bash
cd D:/PycharmProjects/pm-robot/qq-bot
node build.mjs          # 构建（需先 pnpm install）
node test/smoke.mjs     # 测试
git push                # 仓库级 core.sshCommand 已指向系统 ssh
```

## 配置层（新增）

- `index.js` 导出 `export const Config`（schemastery 3.19.0）。Loader 据此校验插件行的 `config` 并补默认值，
  `Config.listConfigs` 能投影出 JSON Schema（实测 `status: schema`）。
- 前端配置页 `src/client/ConfigPanel.tsx` 注册到插件管理页的 `plugins.row.config`，
  key = `@local/dsh-plugin-qq-bot#qq-bot`。入口：**Plugins → 本插件 → qq-bot 行 → 配置**。
- 表单用 antd `Input` / `Input.Password` / `Input.TextArea` / `Select` / `InputNumber` / `Switch`，
  外层自带 `ConfigProvider`（zhCN + 与面板一致的色板；本包的 antd 是内置的，拿不到宿主的 Provider）。
  代价：面板产物 233 → **477 KiB**（rc-select / rc-input-number 及其图标占大头）。
- `vite.config.mjs` 的 `define` 除 `process.env.NODE_ENV` 外，还必须替换裸 `process.env`
  （个别 rc-* 依赖留着 `typeof process < "u" && process.env` 的死代码，否则构建守卫会拒绝产物）。
- 保存走 `form.mutate(ops, revision)`。字段**没有**用 `.volatile()`，所以保存会重启插件、网关短暂重连。
- 新增配置分区 `autoFix.*`（流水线占位，见 `docs/AUTO-FIX-DESIGN.md` §6）；目前只被 `resolveConfig`
  归一化，还没有消费者。
- `clientSecret` 在 schema 里标了 `.role('secret')`（投影为 `x-cordis.role = "secret"`），但仍会明文写进
  profile 的 `cordis.patch.yml`；长期仍应迁到 `ctx.credentials`。
- 新增运行依赖 `@deepseek-ai/schemastery@3.19.0`：npm 上有发布，且 Loader 用 `~standard.vendor`
  做结构化判定，所以插件自带副本不会与宿主冲突。
- **单聊（C2C）暂不开放**：`respondToC2C` 默认 `false`，且不声明 volatile，因此设置页里看不到这个开关；
  群里 `allowedGroups` 之外的消息同样静默丢弃。需要临时启用单聊时，在 profile 的
  `cordis.patch.yml` 里写 `respondToC2C: true` 并重载插件。

已验证：Config 被 Host 识别（`status: schema`）、空配置与非法枚举的校验行为、15/15 测试通过、网关 ready。
未验证：配置页的视觉与保存交互（需要刷新页面后人工确认）。

## 关键约束：设置表单只显示 volatile 字段

截图确认过一次「此插件的配置暂时不可编辑（Host 未暴露可写字段）」。根因在
`@deepseek-ai/dsh-settings/src/schema.ts` 的 `volatileForm()`：

```js
export function volatileForm(schema) {
  if (schema.meta.volatile) return plainSchema(schema)
  if (schema.type === 'object') { /* 递归 .dict，只保留子字段里能组成表单的 */ }
  return undefined            // ← 普通标量字段
}
```

`settings.describe()` 对返回 `undefined` 的行直接 `return []`。也就是说：

- **只有声明了 `.volatile()` 的字段会出现在设置表单里**，普通字段既不可见也不可写；
- 表单命名空间 `ns` = Loader entry 的 `options.id`（即行 id `qq-bot`，不是 `include:qq-bot`）；
- volatile 字段在 `apply` 拿到的 config 里是 `{ get() }` 引用（cosmokit 的
  `Symbol.for('cosmokit.volatile.write')` 协议），必须解包后才能当普通值用。

对应实现：
- `Config` 里给要能在线改的字段加了 `.volatile()`；`apiBase` / `tokenUrl` / `intents` / `issueRoute`
  以及「会话」那 9 项**不声明** volatile：它们或者在激活时固定，或只在聊天模式
  （`issueMode=false`）与新会话创建时有意义，在线改不会生效，就不该出现在表单里。
- `resolveConfig` 用 `unwrapVolatile()` 解包；`apply` 里 `config` 是 `let`，并订阅
  `settings/document-updated` 重新解析，所以热更新对闭包立即生效。
- `ConfigPanel` 只渲染 `form.state.value` 里存在的字段，避免对未投影字段写回空值。

表单现有四组：**凭据 / 连接与网关 / 问题面板 / 自动修复流水线**。
「会话」整组已移除（2026-12-08）：默认 `issueMode=true` 时插件走 `triage()` →
`ctx.llm.stream()` 分类，**不创建任何 Agent 会话**，所以 `agentPreset`/`workspace`/
`runTimeoutSeconds`/`sessionIdleMinutes`/`maxSessions`/`enableTools` 全部空转；
`provider`/`model`/`maxReplyChars` 虽仍有效，但按「不可在线改」处理，改为只在 YAML 里配。

## M1：只读分析流水线（已跑通）

触发：面板卡片上的「分析」按钮 → `POST /qq-bot/analyze {"id":N}`。

链路（`startAnalysis`）：

1. `syncRepoCache()`：`~/.dsh/qq-bot/autofix/repos/<slug>` 缓存克隆；已存在则 `fetch --tags --force`。
2. `resolveBaseBranch()` / `resolveDeployVersion()`：基线分支上 `git tag --merged` 取最新 tag
   （或 `latest-commit` / `tag-pattern`），排序用 `compareTags`（语义化，正式版 > 预发布）。
3. `prepareWorktree()`：`git worktree add --detach <root>/issue-<id> <ref>`，已存在则复用。
4. `spawnAnalysisSession()`：`sessionController.create({cwd})` → `resolveAgent` → `prompt(...)`。
   **注意 `prompt` 是 Remote 方法，必须传第二个参数 `AbortSignal`**，否则报
   `Cannot read properties of undefined (reading 'throwIfAborted')`。
5. 结论回写有两条路：agent 调 `qq_issue_pipeline`（首选）；或者会话空闲时由
   `watchAnalysisSession` 从 `agent.session.deriveMessages()` 捞最后一段文本兜底。

实测（问题 #3「图片上传失败」，仓库 agent-usage-statistics@v0.1.0）：117 秒完成，
工作区全程 `clean`、`HEAD == v0.1.0`；模型正确判定「仓库不匹配」，并指出上传逻辑其实在
本插件里，建议改 `autoFix.repoUrl` 而不是改代码——说明分析是**基于真实代码**的。

已知限制：
- `qq_issue_pipeline` 是全局注册的工具，任何会话都能调用（M1 可接受，后续可收窄到分析会话）。
- 版本解析仍用 `git tag --merged`（需要本地缓存仓库）；探测接口是近似版。
- 分析会话跑在默认 preset 下，工具集未收窄；M2 应换成专用 preset（只读 + 禁 git 写操作）。

## 自动分析（新登记的问题自动派单）

- 配置项：`autoFix.autoAnalyze`，取值 `all`（默认，全部问题）/ `high-bug`（仅高优先级 BUG）/ `off`（仅手动）。
- 触发点：`triage()` 成功 `addIssue`（及保存图片）后调用 `enqueueAutoAnalysis(issue)`；
  只有 `autoFix.enabled` 且 `repoUrl` 非空时才会入队。
- 队列：`analysisQueue` + 并发槽 `autoFix.maxConcurrent`（默认 1）；每条分析启动后
  会等到 pipeline 状态离开 `preparing`/`analyzing` 才释放并发槽，避免同时跑多个分析会话。
- **修复仍是手动**（分析完成后点「修复」）；修复会话结束后的 commit / push / 自动 draft PR 仍是自动的。
- 旧的 `autoDispatch` 字段已移除（此前只是占位、从未接线）。

## M2 / M3-C：代码修复与 compare 链接（已跑通）

用户手动在分析完成后点「修复」（`POST /qq-bot/fix {"id":N}`），流程：

1. `startFix`：校验 pipeline 状态（需 `analyzed`/`fix_failed`），工作区必须 `clean`；
   在 worktree 上建/切分支 `fix/issue-<id>`（基于解析出的 `baseSha`）。
2. `spawnFixSession`：同一个 worktree 里起新会话；brief 包含问题原文 + 上一阶段分析结论，
   要求只改工作区内的文件、不要自己 commit/push。
3. `watchFixSession`（会话空闲时触发）：`git add -A` + `git commit -m "fix(#N): …"`
   （插件用 `-c user.name=qq-bot` 显式身份），记录 `fixCommit`/`fixFiles`/`fixSummary`；
   如果没有产生改动则 `fix_failed`。
4. `publishFix`（PR 通道 C / A）：`git push <repoUrl> HEAD:refs/heads/fix/issue-<id>`，
   然后按 `autoFix.prMode`：
   - `compare-link`：生成 GitHub compare 链接
     `https://github.com/<owner>/<repo>/compare/<base>...<branch>?expand=1`，状态置 `pr_ready`；
   - `api`：用 GitHub REST API 自动创建 **draft PR**（`POST /repos/{owner}/{repo}/pulls`），
     记录 `prNumber` 与 `prUrl`（PR 的 html_url）；token 来源顺序：
     `GITHUB_TOKEN`/`GH_TOKEN` 环境变量 → `.env` → Git Credential Manager（`git credential fill`，
     不落盘、不打印）；同分支已有 open PR 时会复用；自动创建失败时保留 `fixed` + compare 链接，
     面板显示「提交 PR」可重试（`POST /qq-bot/publish`）。

状态机：`analyzing → analyzed → fixing → fixed → pr_ready`（失败为 `failed`/`fix_failed`）。

问题状态的自动流转（`open/doing/review/done`）：
- 分析完成（pipeline `analyzed`）→ 若问题仍是 `open` 则改为 `doing`（处理中）；
- 自动创建 PR 成功（记录 `prNumber`）→ 改为 `review`（待审核）；
- 插件每 60 秒调用 GitHub API 检查带 PR 的问题（`syncPrStates`）：PR 审核通过（至少一个
  APPROVED 且没有 CHANGES_REQUESTED）或已合并 → `done`（已完成）；
- 启动时 `backfillIssueStatuses()` 会按现有 pipeline 补齐旧问题状态（#1/#3 → doing，#5 → review）。
  注意：自动创建的是 draft PR，draft 状态无法被 approve，需要手动 mark ready 后再 review。

实测（问题 #5「调用统计看板记住上次选择的时间范围」，agent-usage-statistics@v0.1.0）：
分析 20 秒完成；修复 40 秒完成，改动 `client.js`（+46/-4），提交 `e15dd46b`，
远端分支 `fix/issue-5` 已存在；compare 链接：
`https://github.com/liangyue2019/agent-usage-statistics/compare/main...fix/issue-5?expand=1`。

已知限制：
- 修复会话仍用默认 preset（没有强制的只读/写边界），靠提示词 + 工作区隔离约束；M3 后续应上专用 preset。
- 没有自动化测试的仓库无法自动验证修复，只能靠会话自检 + 人工 review；`testCommand` 配置项尚未在插件侧自动执行。
- PR 通道 C 只生成 compare 链接；`autoFix.prMode = api` 可自动创建 draft PR（需要 GitHub 凭据，
  优先读环境变量/.env，其次询问 Git Credential Manager）。自动开 PR 失败时回退 compare 链接。
- 当前 profile 已把 `autoFix.prMode` 设为 `api`；问题 #5 已自动创建 draft PR #1
  （https://github.com/liangyue2019/agent-usage-statistics/pull/1）。
- `/qq-bot/*` HTTP 路由受 Host 登录令牌保护（401）；浏览器面板已登录可直接调用，脚本/curl 需带登录 cookie 或 token。
- **路由注册必须用 `ctx.inject(['webServer'], ...)` 等待服务就绪**：插件可能先于 webServer 启动，
  此时 `ctx.get('webServer')` 是 undefined，直接 `if (webServer) register(...)` 会静默跳过全部路由，
  面板表现为 `HTTP 404`（数据没丢，只是 `/qq-bot/issues` 没注册）。已在 2026-12-15 修复。
- 新增调试/编排工具 `qq_autofix`（action: analyze/fix/publish, id），便于 agent 侧触发同一套流程。


## 入口

- **问题面板右上角「设置」图标按钮 → 右侧抽屉**（推荐入口）：抽屉里就是同一份配置表单，
  数据来自客户端 `configForms.get('qq-bot')`；关闭抽屉不影响面板轮询。
- 插件管理页 **Plugins → 本插件 → 行标题（带 ›）**：官方入口，同一份表单。

抽屉的关闭控件是**自绘**的：`closable={false}` + 标题栏里自己的 × 按钮 + 底部「关闭」。
原因：antd 内置的 × 在宿主页面里点了没反应（未定位到根因），自绘节点使用同一个 `onClose` 回调，
另外留了底部按钮作为第二条路径。


