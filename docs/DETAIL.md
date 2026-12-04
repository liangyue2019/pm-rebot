# QQ 机器人

把 QQ 官方机器人接入 DeepSeek Harness。群聊里 @ 机器人、或与机器人单聊，会让 Harness 为这个会话开一个 Agent 会话，跑完后把最终答复发回原会话。

## 它做什么

- **出站 WebSocket 接入**：插件主动连到 QQ 开放平台的网关，不需要公网 IP、不需要开放入站端口、不需要备案。
- **会话映射**：一个 QQ 群（或一个单聊用户）对应一个 DSH Agent 会话；首次收到消息时创建，之后复用，空闲到时限或超过上限后被回收。
- **串行处理**：同一个 QQ 会话里的消息排队执行，不会让两次 Agent 运行互相打断。
- **被动回复**：用回调事件的事件 ID 作为 `msg_id` 回复，长文本按配置分段，最多 5 段（受平台被动回复次数限制）。
- **两个工具**：`qq_send` 让 Agent 在长任务中主动发一条进展；`qq_bot_status` 读取已绑定会话数。

## 使用

1. 在 [QQ 开放平台](https://bot.q.qq.com/) 创建机器人，拿到 **AppID** 与 **AppSecret**，并开通群聊 / 单聊能力。
2. 在 profile 的 `cordis.patch.yml` 里覆盖本行配置（`config` 是整体替换，需要写全）：

```yaml
- id: qq-bot
  config:
    appId: '你的 AppID'
    clientSecret: '你的 AppSecret'
    agentPreset: '默认'            # 可选：指定用哪个 Agent 预设执行
    workspace: 'D:\PycharmProjects\pm-robot'   # 可选：Agent 的工作目录
```

3. 保存后插件会重新挂载并连接网关；日志里出现「机器人已就绪」即连接成功。
4. 在群里 @ 机器人说一句话，验证它是否回复。

## 配置项

| 键 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `appId` | string | — | 机器人 AppID，必填 |
| `clientSecret` | string | — | 机器人 AppSecret，必填 |
| `agentPreset` | string | 默认预设 | 用哪个 Agent 预设执行 |
| `provider` / `model` | string | 继承当前默认模型 | 显式指定模型路由；不填时读取 `ctx.agentDefaultModel` |
| `workspace` | string | 会话默认目录 | Agent 的工作目录 |
| `allowedGroups` | string[] | 全部 | 只响应这些群的 `group_openid` |
| `respondToC2C` | boolean | `true` | 是否响应单聊 |
| `maxReplyChars` | number | `1500` | 单段回复字数上限 |
| `runTimeoutSeconds` | number | `600` | 单次 Agent 运行的超时 |
| `sessionIdleMinutes` | number | `120` | 会话空闲回收时间，0 表示不回收 |
| `maxSessions` | number | `20` | 同时保留的 Agent 会话上限 |
| `enableTools` | boolean | `true` | 是否注册 `qq_send` / `qq_bot_status` |
| `replyPrefix` | string | 空 | 回复前缀 |
| `apiBase` | string | `https://api.bot.qq.com` | OpenAPI 地址 |
| `tokenUrl` | string | `https://bots.qq.com/app/getAppAccessToken` | 取 token 的地址 |
| `intents` | number | `33554432` | 事件订阅位（`GROUP_AND_C2C_EVENT`） |

## 已知限制

- **Secret 写在配置里**：骨架版尚未接入 `ctx.credentials`，正式使用前应迁移。
- **未做断线续传**：网关断开后重新 identify，不保证补回断开期间的消息。
- **映射只在内存**：插件重载或 Harness 重启后，QQ 会话与 Agent 会话的对应关系会重建。
- **仅文本**：不处理图片、语音、表情、Markdown 卡片。
- **被动回复窗口**：平台要求在一定时间内、最多 5 次被动回复，超时后需要走主动消息（受配额限制），本骨架不处理主动消息。
- **尚未联调**：接口路径与字段按公开文档实现，首次接入时请对照平台当前文档核对。
