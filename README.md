# qq-bot（骨架版）

QQ 官方机器人 ↔ DeepSeek Harness 的桥接插件。设计说明与配置项见 [docs/DETAIL.md](docs/DETAIL.md)。

## 目录结构

```
qq-bot/
├─ index.js            # Host 插件：网关客户端、会话路由、两个工具
├─ package.json        # dsh.bundle.patch 指向下面的 patch
├─ cordis.patch.yml    # 插入一行 qq-bot 插件行
├─ locale/{en,zh}.json # 插件管理页的标题与描述
├─ icon.svg            # 插件图标
└─ docs/DETAIL.md      # 插件详情页正文
```

## 安装状态

已安装到本机 `desktop` profile（bundle `@local/dsh-plugin-qq-bot`，安装结果 `application: applied`），在插件管理页可以看到「QQ 机器人」这一项。

插件行 id 是 `qq-bot`。改配置时在 profile 的 `cordis.patch.yml` 里加一条覆盖行（`config` 整体替换，需要写全）：

```yaml
# C:\Users\10319\.dsh\profiles\desktop\cordis.patch.yml
- id: qq-bot
  name: "@local/dsh-plugin-qq-bot"
  config:
    appId: '你的 AppID'
    clientSecret: '你的 AppSecret'
    agentPreset: 'standard'                    # 可选
    workspace: 'D:\PycharmProjects\pm-robot'   # 可选
```

未填凭证时插件保持待配置状态：只打一条告警，不连接 QQ、不注册工具。

## 凭据来源：三选一，可逐字段混用

优先级：**`cordis.patch.yml` 的 config > 进程环境变量 > 插件目录 `.env`**。

**方式一：config（最直接）**

```yaml
- id: qq-bot
  name: "@local/dsh-plugin-qq-bot"
  config:
    appId: '你的 AppID'
    clientSecret: '你的 AppSecret'
```

**方式二：`.env`（推荐，不碰 profile）**

按顺序查找，用第一个存在的：

1. `QQBOT_DOTENV` 指定的路径
2. `qq-bot/.env`（插件目录）
3. `pm-robot/.env`（工作区根目录，即插件目录的上一级）

```bash
cp qq-bot/.env.example qq-bot/.env    # 或者在工作区根目录建 .env
```

两种位置都行，文件里只放这两个键即可：

```
QQBOT_APP_ID=你的AppID
QQBOT_CLIENT_SECRET=你的AppSecret
```

工作区根的 `.env` 由根目录的 `.gitignore` 负责忽略；插件目录的由 `qq-bot/.gitignore` 忽略。改完 `.env` 需要重载插件（禁用再启用）——插件只在 `apply` 时读一次文件。

**方式三：进程环境变量**

| 环境变量 | 对应配置 |
| --- | --- |
| `QQBOT_APP_ID` | `appId` |
| `QQBOT_CLIENT_SECRET` | `clientSecret` |

服务器上用 systemd `Environment=` 最自然。桌面版要先 `setx`，然后**完全退出并重启 DSH**——改配置不会重读已有进程的环境变量。

> 不要用 `!!js process.env.X` 写在 patch 里：取值不可靠，已实测不成立。

三种方式都不需要时把 `appId`/`clientSecret` 留空，插件保持待配置状态：只打一条告警，不连 QQ、不注册工具。


## 已验证 / 未验证

已验证（本机）：

- `node --check index.js` 语法通过
- 离线冒烟测试 10/10（`node test/smoke.mjs`）
- 安装后 `application: applied`，插件行已挂载
- 用指向本地不可达端口的临时探针配置，确认 `qq_send` / `qq_bot_status` 真的出现在工具表——说明插件被加载且注册成功
- 覆盖行 id `qq-bot` 生效
- **真实凭据下网关连上了**：`qq_bot_status` 返回 `网关=ready（dsh-robot）`，说明取 token → 网关 → identify → READY 整条链路可用
- 凭据来源链路：config → 进程环境变量 → `.env`，逐字段判定，含 `.env` 命中与缺失两种情况
- **真实凭据从工作区根 `.env` 读取成功**：`qq_bot_status` 返回 `appId 来源=dotenv, secret 来源=dotenv`、`.env 已读取 D:\PycharmProjects\pm-robot\.env`，且 `网关=ready（dsh-robot）`
- 模型路由：程序创建的 Agent 不继承默认模型，插件改为读取 `ctx.agentDefaultModel` 并显式传 `agentOptions`
- 失败可诊断：`qq_bot_status` 会报告最近一次失败发生在哪个阶段（`session` / `run` / `reply`）、上一轮 `turn` 的结束原因与错误原文

未验证：收到真实群消息后完成一次完整的 Agent 回复（模型路由已修复，等待实机验证），以及长文本分段与 5 次被动回复上限的实际表现。

## 客户端面板的构建

面板用 TypeScript + TSX 写，esbuild 打包成 DSH 要求的 lazy-CJS 工厂格式：

| 命令 | 作用 |
| --- | --- |
| `pnpm install` | 安装 antd / vite / typescript |
| `pnpm build` | Vite 构建 → 包装 → `dist/client.js`（约 254 KiB） |
| `pnpm typecheck` | `tsc --noEmit` |

源码在 `src/client/`：`index.tsx`（插件入口、两个插槽注册）、`IssuePanel.tsx`（antd 面板）、`types.ts`。

### 打包器与体积

当前用 **Vite 8（Rolldown + Oxc 压缩）** 构建。Vite 8 起内置 esbuild 被移除，`minify: 'esbuild'` 需单独安装 esbuild，因此改用 `minify: 'oxc'`。

体积演进：

| 阶段 | 原始 | gzip | brotli |
| --- | --- | --- | --- |
| 手写 JS（零依赖） | 12 KiB | — | — |
| antd 全量（Card + Typography 等） | 494.7 KiB | 161.4 KiB | 134.0 KiB |
| 去掉 Card / Typography，卡片手写 | 253.5 KiB | 83.0 KiB | 69.6 KiB |
| 修正 `process.env` 替换后（dev 分支被摇掉） | **233.3 KiB** | **77.4 KiB** | **65.2 KiB** |

### 构建陷阱：Vite 库模式的 `process.env.NODE_ENV`

Vite 的库模式**故意不替换** `process.env.NODE_ENV`（留给使用方决定）。antd 与 rc-* 里有 89 处 `process.env.NODE_ENV !== 'production'` 之类的判断，浏览器没有 `process`，模块加载时直接抛 `ReferenceError` —— 表现不是报错弹窗，而是**插件静默失效**：`apply` 从不执行，侧栏入口凭空消失。

必须在 `vite.config.mjs` 显式声明：

```js
define: { 'process.env.NODE_ENV': '"production"' }
```

`build.mjs` 因此加了两道守卫，任何一条不满足就直接让构建失败：

1. 产物里出现 `process.env` → 报错
2. 产物 `require` 了未声明 external 的模块 → 报错

另外：用 Node 模拟模块表测产物时，**要把 `process` 参数置为 undefined**，否则 Node 自带 `process`，测试会假通过。


结论：**体积的决定因素是用了多少个 antd 组件，不是打包器**。证据：

- 同一组件集下，esbuild 与 Vite 产物几乎一致（494.7 vs 506.3 KiB，brotli 134.0 vs 134.1）
- 深路径导入 vs barrel 导入：480.6 KiB vs 480.6 KiB，一个字节都不差
- 单组件地板价：无 antd 0.7 KiB、ConfigProvider 81.5、Button 130.8、Segmented 88.0、Image 153.9、Card 280.6、Typography 270.1
- antd v5 是 CSS-in-JS，样式引擎和主题 token 是运行时，必须进 JS

`Card` 和 `Typography` 各占 270–280 KiB，却只用来画"圆角边框"和"文字样式"，所以改成手写 div，直接用去一半体积。



**关键约束**：`react` 与 `react-dom` 通过 `dsh.client.external` 向宿主模块表申请，**不打进产物**。打包第二份 React 会让 antd 的 hooks 落在另一个 React 实例上，直接崩。构建后检查过：产物里 `require("react")` 出现 269 次、`require("react-dom")` 7 次，没有任何内联的 React 源码。

改动 `src/` 后必须 `pnpm build` 再刷新页面。`dist/client.js` 要提交进仓库——否则别人 clone 下来没有可加载的客户端产物（`dist/client.bundle.cjs` 是中间文件，已忽略）。

组件库用 **Ant Design 5**：`ConfigProvider` 统一主题与中文 locale，`Segmented` 做状态过滤，`Image.PreviewGroup` 提供点击放大，`Tag` / `Card` / `Empty` / `Alert` / `Spin` 负责其余展示。



群里的消息不再直接进聊天，而是先过一次**分类**：

```
群 @ 消息
  → 分类器（独立 Agent 会话）判断是否是需要登记的问题
      ├─ 是 → 写到问题库，回复「已登记问题 #N（缺陷/优化建议）：标题」
      └─ 否 → 回复配置里的默认文本（defaultReply）
```

- **分类器**：直接调用 `ctx.llm.stream()`，**不创建任何 Session**——分类不应该在侧栏留下可见对话。按 `issueKinds` 判定 `bug` / 优化建议，并给出优先级 `high` / `medium` / `low`（显示为高/中/低）；解析失败或没有 llm 服务时回退关键词规则（宁可漏记，不乱记）。
- **图片与引用**：入站事件里的图片会带鉴权下载到 `$DSH_HOME/qq-bot/media/<问题编号>/`，通过 `/qq-bot/media/...` 只读路由在面板里预览。实测结构：图片在 `msg_elements[].attachments`（**不是**顶层 `attachments`），被引用消息在 `parallel_message.msg_nodes`，引用标记在 `message_scene.ext` 的 `ref_msg_idx=...`。**注意**：机器人协议拿不到 QQ 客户端界面，所以记录的是图片原图与引用文本，不是聊天窗口截图。
- **优先级**：`bug` 由分类器给出高/中/低（高=阻塞主流程或数据错误或多人受影响；中=功能异常但可绕行；低=体验/文案/小建议），非 bug 固定为低。
- **问题库**：`~/.dsh/qq-bot/issues.json`（`$DSH_HOME/qq-bot/` 下），可用 `issueStorePath` 改路径。
- **面板**：左侧栏顶部菜单（插件 / 自动化任务 / 调用统计 那一排）新增「问题」入口，点击后主区域显示面板；展示编号、类型、状态、标题、摘要与提交者，每 15 秒刷新一次，右下角显示问题库路径。
- **数据接口**：Host 注册只读路由 `GET /qq-bot/issues`（可用 `issueRoute` 改），返回 `{ nextId, issues, storePath }`。
- **查询/改状态**：`qq_issues` 工具，`action: list` 查看，`action: update` 配合 `id` + `status`（open / doing / done）。

面板是客户端插件，沿用「调用统计」同样的扩展方式：`main`（keyed）注册面板正文，`sidebar.panellist` 用同一个 id 注册侧栏入口（侧栏负责按钮与标签，插件只画图标）。点「返回对话」调用 `ctx.layout.selectPanel(null)` 回到会话。

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `issueMode` | `true` | 关闭后退回原来的聊天模式 |
| `defaultReply` | 内置文案 | 判定为「不是问题」时的回复 |
| `issueKinds` | `['bug','optimization']` | 允许登记的类型 |
| `issueStorePath` | `$DSH_HOME/qq-bot/issues.json` | 问题库路径 |
| `issueRoute` | `/qq-bot/issues` | 面板数据路由 |

## 排错

**QQ 里收到「（本轮没有生成可发送的文本回复；turn=error，…）」**

说明消息收到、会话建好、Agent 跑过一轮，但没有产出文本。括号里已经带上 `turn` 结束原因，常见几种：

| turn 原因 | 含义 | 处理 |
| --- | --- | --- |
| `error` + `has no provider/model` | Agent 没有模型路由 | 已修：插件会读取默认模型；也可在配置里显式填 `provider`/`model` |
| `error` + 其他 | 模型调用失败（鉴权、额度、网络） | 按错误原文处理；可先用 `qq_bot_status` 确认模型解析结果 |
| `blocked` | 审批没有应答者 | QQ 会话没有 UI 应答审批，需要放宽权限或换只读 Agent |
| `aborted` / `disposed` | 运行被取消 | 检查是否重载了插件或关闭了会话 |

**QQ 里收到「处理失败（run）：…」**

抛出异常而不是空回复，`阶段` 会说明是建会话、执行还是回发 QQ 出错。

两种情况都可以用 `qq_bot_status` 复查：它输出 `收消息 N，完成 M`、`上轮 turn=…`、`最近错误（阶段 …）`。

## 已实现功能

**接入与连接**

- QQ 官方机器人出站 WebSocket：取 token → 取网关 → HELLO → IDENTIFY → 心跳 → 事件分发
- `access_token` 缓存，提前 60 秒刷新
- 断线指数退避重连（1s 起，上限 60s）；处理 `RECONNECT` / `INVALID_SESSION`
- 不需要公网 IP、不开放任何入站端口

**消息收发**

- 群 @ 消息（`GROUP_AT_MESSAGE_CREATE`）与单聊（`C2C_MESSAGE_CREATE`）
- 被动回复：事件 ID 作 `msg_id`，序号按**单条消息**计（1..5），不是按会话累加
- 长文本自动分段（默认 1500 字/段，最多 5 段）
- @ 标记清洗、空消息忽略、可选的群白名单与回复前缀

**会话与执行**

- 一个 QQ 会话（群或单聊）对应一个 DSH Agent 会话
- 同会话串行队列，两次运行不会互相打断
- 空闲回收（默认 120 分钟）与数量上限（默认 20，LRU）
- 显式模型路由：配置 `provider`/`model` 优先，否则读取 `ctx.agentDefaultModel`
- 可选 `agentPreset` / `workspace`
- 单次运行超时（默认 600 秒）

**工具**

- `qq_send`：在长任务中主动回一句进展；能拿到最近入站消息 ID 时按被动回复发
- `qq_bot_status`：网关状态、机器名、会话数、模型路由、凭据来源、收发计数、上轮 turn 结束原因、最近错误

**配置与可观测性**

- 凭据三种来源：config > 进程环境变量 > `.env`（插件目录或上一级），逐字段判定
- `.env` 支持注释、`export` 前缀、单双引号
- 十余项配置：白名单、超时、并发上限、分段长度、回复前缀等
- 失败按阶段（`session` / `run` / `reply`）记录并在 QQ 里回报原因

**工程**

- 零依赖纯 JS，不 import `@deepseek-ai/*`
- 12 条离线冒烟测试（`node test/smoke.mjs`）
- 插件清单、原创图标、中英双语 locale、详情页

## 尚未实现

- 断线续传（`RESUME`）：断线重连期间的 QQ 消息会丢
- 会话映射持久化：插件重载后 QQ 会话与 Agent 会话的对应关系重建
- 凭据迁移到 `ctx.credentials`
- 图片 / 语音 / 表情 / 引用消息（目前只处理纯文本）
- 主动消息（不带 `msg_id`）的配额控制
- 审批转发：Agent 需要人工确认时把问题发到群里
- 按群配置不同的 Agent 预设 / 模型
- 管理界面（目前只能通过 `qq_bot_status` 和日志观察）

## 实现要点

- **零依赖**：不 import 任何 `@deepseek-ai/*` 包，避免本地 bundle 的模块解析问题。工具定义直接写原始 JSON Schema（与 `defineTool` 编译产物同形），参数校验在插件内完成。
- **出站 WebSocket**：取 `access_token` → 取网关地址 → `HELLO` → `IDENTIFY` → 心跳 → 分发事件；断线指数退避重连。
- **一个 QQ 会话一个 Agent 会话**：`group:<openid>` / `c2c:<openid>` 映射到 DSH Session，串行执行，空闲回收。
- **被动回复**：用事件 ID 作为 `msg_id`，分段发送，最多 5 段。

## 首次联调顺序

1. 只填 `appId` / `clientSecret`，确认日志出现「机器人已就绪」。
2. 私聊机器人发一句话，确认能收到被动回复。
3. 建一个测试群 @ 机器人，确认群消息也能路由。
4. 最后再配 `agentPreset` / `workspace`，把执行交给指定的 Agent 预设。

## 下一步（骨架未包含）

- secret 迁移到 `ctx.credentials`
- 网关断线续传（`RESUME`）
- 会话映射持久化到 `ctx.storage` 或 storage domain
- 图片 / 引用消息
- 主动消息与配额控制
- `approval` 转发：Agent 需要人工确认时把问题发到群里
