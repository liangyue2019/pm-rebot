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
