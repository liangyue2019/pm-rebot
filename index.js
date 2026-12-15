/**
 * QQ 官方机器人 · DeepSeek Harness Host 插件（骨架版）
 *
 * 设计约束（重要）：
 * 1. 工具定义写成运行时的原始 JSON Schema（与 defineTool 编译产物同形），参数校验在本
 *    文件内手工完成，不引入 `defineTool`。唯一的 `@deepseek-ai/*` 依赖是
 *    `@deepseek-ai/schemastery`：插件行的 Config 必须是真正的 schemastery schema，
 *    Loader 才能校验配置，设置页才能拿到字段表（见 `export const Config`）。
 *    已核实该包发布在 npm（3.19.0），且 Loader 用 `~standard.vendor === 'schemastery'`
 *    做结构化判定，因此插件自带一份副本即可。
 * 2. 采用 QQ 开放平台的「出站 WebSocket」接入：不需要公网 IP、不需要开放入站端口。
 * 3. 一条 QQ 会话（群 / 单聊）对应一个 DSH Agent 会话，同一会话内的消息串行处理。
 * 4. 这是骨架：配置来自插件行的 config；secret 目前写在 config 里，
 *    正式使用应迁移到 ctx.credentials（见 docs/DETAIL.md 的已知限制）。
 *
 * @module @local/dsh-plugin-qq-bot
 */

import { randomUUID } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Schema from '@deepseek-ai/schemastery'

const DEFAULT_TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken'
const DEFAULT_API_BASE = 'https://api.bot.qq.com'
/** GROUP_AND_C2C_EVENT = 1 << 25，覆盖群 @ 消息与单聊消息。 */
const DEFAULT_INTENTS = 1 << 25
/** 一条被动消息最多可回复的次数（平台限制）。 */
const MAX_PASSIVE_REPLIES = 5
/** 判定为「不是需要登记的问题」时的默认回复；同时是设置页 defaultReply 的默认值。 */
const DEFAULT_NOT_ISSUE_REPLY = '我暂时没看出需要登记的问题。可以说说具体现象、期望结果或复现步骤，我再帮你记进问题面板。'

/**
 * 插件行的配置 schema。
 *
 * 三件事由它决定，缺一不可：
 * 1. Loader 在激活时校验 `config`，并用默认值补齐缺省字段；
 * 2. `Config.listConfigs` 能投影出 JSON Schema（agent 可以据此代填）；
 * 3. 插件管理页据此判定该行「有可编辑字段」，从而给它一个 Configure 入口。
 *
 * 所有字段都有默认值，因此空配置 `config: {}` 依然可用。
 * 凭据优先级仍是 config > 进程环境变量 > .env（见 resolveConfig）。
 */
export const Config = Schema.object({
  appId: Schema.string().default('').volatile()
    .description('QQ 机器人 AppID。留空则依次读取环境变量 QQBOT_APP_ID 与 .env 文件。'),
  clientSecret: Schema.string().role('secret').default('').volatile()
    .description('QQ 机器人 AppSecret。留空则依次读取 QQBOT_CLIENT_SECRET 与 .env 文件。'),
  apiBase: Schema.string().default(DEFAULT_API_BASE)
    .description('QQ 开放平台 API 基址，通常不需要改。'),
  tokenUrl: Schema.string().default(DEFAULT_TOKEN_URL)
    .description('获取 access token 的地址，通常不需要改。'),
  intents: Schema.natural().default(DEFAULT_INTENTS)
    .description('网关订阅的事件位图。默认 1<<25（群与单聊 @ 消息）。'),

  // agentPreset / workspace 只在新会话创建时使用（且只在聊天模式有意义），不进入设置表单。
  agentPreset: Schema.string().default('')
    .description('可选：群会话使用的 Agent preset id。留空则用默认 preset。改动需重载插件。'),
  workspace: Schema.string().default('')
    .description('可选：群会话的工作目录。留空则用 DSH 的默认目录。改动需重载插件。'),
  // provider / model 每次分类与聊天都会重新读取，可热更新，放在设置页的「问题面板」组里。
  provider: Schema.string().default('').volatile()
    .description('大模型 provider。留空则用 DSH 当前默认模型。改动即时生效。'),
  model: Schema.string().default('').volatile()
    .description('大模型 id，与 provider 成对填写才生效。留空则用 DSH 当前默认模型。改动即时生效。'),

  allowedGroups: Schema.array(Schema.string()).default([]).volatile()
    .description('群 openid 白名单；留空表示不限制。'),
  // 单聊（C2C）暂不开放：默认关闭，且不声明 volatile（设置页不提供该开关）。
  // 需要临时启用时，在 profile 的 cordis.patch.yml 里写 respondToC2C: true 并重载插件。
  respondToC2C: Schema.boolean().default(false)
    .description('是否响应单聊（C2C）消息。当前默认关闭，暂未在设置页开放。'),
  maxReplyChars: Schema.natural().min(50).default(1500)
    .description('单条回复的最大字符数，超出会被截断。改动需重载插件。'),
  runTimeoutSeconds: Schema.natural().min(30).default(600)
    .description('聊天模式下等待 agent 一轮的超时秒数。改动需重载插件。'),
  sessionIdleMinutes: Schema.natural().default(120)
    .description('聊天模式下会话空闲多久释放；0 表示不主动释放。改动需重载插件。'),
  maxSessions: Schema.natural().min(1).default(20)
    .description('聊天模式下同时保留的 Agent 会话上限。改动需重载插件。'),
  enableTools: Schema.boolean().default(true)
    .description('聊天模式下群会话是否可以使用工具（关掉则纯聊天）。改动需重载插件。'),
  replyPrefix: Schema.string().default('').volatile()
    .description('每条回复的前缀文案，留空不带前缀。'),

  issueMode: Schema.boolean().default(true).volatile()
    .description('是否把群消息判定为问题并记录到问题面板。'),
  defaultReply: Schema.string().default(DEFAULT_NOT_ISSUE_REPLY).volatile()
    .description('未判定为问题时的默认回复。清空后回退到内置文案。'),
  issueKinds: Schema.array(Schema.string()).default(['bug', 'optimization']).volatile()
    .description('允许记录的问题类型。'),
  issueStorePath: Schema.string().default('').volatile()
    .description('问题库文件路径；留空使用默认位置。'),
  // issueRoute 不声明 volatile：HTTP 路由只在激活时注册一次，在线改动不会生效。
  issueRoute: Schema.string().default('/qq-bot/issues')
    .description('问题面板读取数据用的 HTTP 路由（改动需要重载插件）。'),

  autoFix: Schema.object({
    enabled: Schema.boolean().default(false)
      .description('是否允许把问题派给自动修复流水线（尚未接入，先占位）。启用时 repoUrl 必填。'),
    autoAnalyze: Schema.union([
      Schema.const('off'),
      Schema.const('high-bug'),
      Schema.const('all'),
    ]).default('all')
      .description('新登记的问题是否自动开始只读分析：off 仅手动，high-bug 只分析高优先级 BUG，all 全部问题（默认）。'),
    repoUrl: Schema.string().default('')
      .description('要修复的仓库地址（SSH 或 HTTPS）。启用流水线（enabled）时必填。'),
    baseBranch: Schema.string().default('')
      .description('基线分支，默认是 main。留空则读 origin/HEAD。'),
    deployRef: Schema.union([
      Schema.const('latest-tag'),
      Schema.const('latest-commit'),
      Schema.const('tag-pattern'),
    ]).default('latest-tag')
      .description('代码来源版本。latest-tag=主分支最新 tag（默认）；latest-commit=主分支最新提交；tag-pattern=按正则匹配最新的 tag。'),
    tagPattern: Schema.string().default('')
      .description('tag-pattern 模式使用的正则，例如 ^v\\d+\\.\\d+\\.\\d+$。该模式下必填。'),
    prMode: Schema.union([
      Schema.const('gh'),
      Schema.const('api'),
      Schema.const('compare-link'),
    ]).default('compare-link')
      .description('提交 PR 的方式：gh 命令行、GitHub REST API，或只推送并给出比对链接。'),
    testCommand: Schema.string().default('')
      .description('复现与自测用的命令，例如 pnpm test。留空表示没有可跑的测试。'),
    mirrorDir: Schema.string().default('')
      .description('远端仓库的本地镜像目录；留空使用默认位置。'),
    worktreeRoot: Schema.string().default('')
      .description('每个问题的工作区根目录；留空使用默认位置。'),
    maxConcurrent: Schema.natural().min(1).default(1)
      .description('同时运行的流水线数量上限。'),
  }).volatile().description('自动修复流水线：从问题记录到分析、复现、修复、提交 PR。'),
})


/**
 * 按 MIME 或文件名推断扩展名。
 * @param {string} contentType MIME。
 * @param {string} filename 原文件名。
 * @returns {string}
 */
function extensionOf(contentType, filename) {
  const byType = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/webp': '.webp',
    'image/gif': '.gif',
    'image/svg+xml': '.svg',
  }
  if (byType[contentType]) return byType[contentType]
  const match = /\.([a-z0-9]{2,5})$/i.exec(filename || '')
  return match ? `.${match[1].toLowerCase()}` : '.bin'
}

/**
 * 按扩展名推断 MIME。
 * @param {string} path 文件路径。
 * @returns {string}
 */
function contentTypeOf(path) {
  const match = /\.([a-z0-9]+)$/i.exec(path || '')
  const ext = match ? match[1].toLowerCase() : ''
  const table = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    svg: 'image/svg+xml',
    json: 'application/json; charset=utf-8',
    txt: 'text/plain; charset=utf-8',
  }
  return table[ext] ?? 'application/octet-stream'
}

/**
 * 把模型给的优先级收敛到三档。
 * @param {unknown} value 模型输出。
 * @returns {'high'|'medium'|'low'}
 */
function normalizeSeverity(value) {
  const text = str(value).toLowerCase()
  return text === 'high' || text === 'medium' || text === 'low' ? text : 'medium'
}

/** 强 BUG 信号：出现就判 BUG。 */
const STRONG_BUG_WORDS = ['报错', '崩溃', '闪退', '失败', '异常', '打不开', '用不了', '没反应', '不工作', '不对', '坏了', 'error', 'bug', 'crash']
/** 弱 BUG 信号：只有附带截图或引用时才据此判 BUG。 */
const WEAK_BUG_WORDS = ['问题', '毛病', '有错']

/**
 * 纠正模型判定：强 BUG 信号直接判 BUG；
 * 只有「问题」这类弱信号时，附带截图或引用也算 BUG。
 * 不把模型已判定的 bug 降级。
 * @param {object} verdict 模型判定。
 * @param {string} text 消息正文。
 * @param {boolean} hasVisual 是否带图片或引用。
 * @returns {object}
 */
export function refineVerdict(verdict, text, hasVisual) {
  if (!verdict || verdict.isIssue !== true) return verdict
  if (verdict.kind === 'bug') return verdict
  const lower = String(text ?? '').toLowerCase()
  const strong = STRONG_BUG_WORDS.some((word) => lower.includes(word))
  const weak = WEAK_BUG_WORDS.some((word) => lower.includes(word))
  if (!strong && !(weak && hasVisual)) return verdict
  return {
    ...verdict,
    kind: 'bug',
    severity: normalizeSeverity(verdict.severity === 'low' ? 'medium' : verdict.severity),
  }
}
/** 判定为“不是需要登记的问题”时的默认回复。 */
/** 分类器超时（毫秒）；一次 JSON 判断不需要更久。 */
const CLASSIFY_TIMEOUT_MS = 25_000
/** 问题类型的中文名。 */
const KIND_LABELS = {
  bug: 'BUG',
  optimization: '优化建议',
  question: '疑问',
  other: '其他',
}
/** 优先级的显示名。 */
const SEVERITY_LABELS = { high: '高', medium: '中', low: '低' }

const OP = {
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  RECONNECT: 7,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
}

/** 插件行名称，便于日志定位。 */
export const name = 'qq-bot'
/** 需要 agents 与 tools；两者都由 dsh-base 提供。 */
export const inject = ['agents', 'tools']

/** 插件目录，用于定位同目录下的 .env。 */
const MODULE_DIR = dirname(fileURLToPath(import.meta.url))

/**
 * 解析 .env 文本（只支持 `KEY=VALUE`、`#` 注释、可选引号与 `export ` 前缀）。
 * @param {string} text 文件内容。
 * @returns {Record<string, string>}
 */
function parseDotEnv(text) {
  const values = {}
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length === 0 || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim().replace(/^export\s+/, '')
    let value = line.slice(eq + 1).trim()
    if (value.length >= 2
      && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1)
    }
    if (key.length > 0) values[key] = value
  }
  return values
}

/**
 * 依次列出 .env 的候选路径。
 * QQBOT_DOTENV 指定时只读它；否则先插件目录，再上一级目录（工作区根）。
 * @returns {string[]}
 */
function dotenvCandidates() {
  const override = str(globalThis.process?.env?.QQBOT_DOTENV)
  if (override.length > 0) return [override]
  return [join(MODULE_DIR, '.env'), join(dirname(MODULE_DIR), '.env')]
}

/**
 * 读取第一个存在的候选 .env。
 * @returns {{ path: string, found: boolean, values: Record<string, string> }}
 */
function readDotEnv() {
  const candidates = dotenvCandidates()
  for (const path of candidates) {
    try {
      return { path, found: true, values: parseDotEnv(readFileSync(path, 'utf8')) }
    } catch {
      // 该候选不存在或无权限，继续下一个。
    }
  }
  return { path: candidates.join(' | '), found: false, values: {} }
}

/**
 * cosmokit 的 volatile 引用协议：`{ get(), [write](value) }`。
 * 用 `Symbol.for` 取同一个符号，跨包副本也能识别，因此本插件不需要 import cosmokit。
 */
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

/**
 * 把 volatile 配置引用解包成当前快照值。
 *
 * `export const Config` 里声明了 `.volatile()` 的字段，在传给 `apply` 的 config 中是
 * `{ get() }` 引用而不是普通值；只有解包后才能用 `str()` / `int()` 处理。
 * @param {unknown} value 配置字段原值。
 * @returns {unknown} 当前值，或原值（非 volatile 字段）。
 */
function unwrapVolatile(value) {
  if (typeof value !== 'object' || value === null) return value
  if (!(VOLATILE_WRITE in value)) return value
  return value.get()
}

/**
 * 抹掉错误信息里的 URL 凭据（https://user:token@host）。
 * @param {unknown} text 原始文本。
 * @returns {string}
 */
function maskUrlSecrets(text) {
  return str(text).replace(/\/\/[^/@\s]+@/g, '//***@').slice(0, 400)
}

/**
 * 从 Git Credential Manager 取某个主机的凭据 token（不打印、不落盘）。
 * 用 `git credential fill` 问 GCM；取不到或超时就返回空串。
 * @param {string} host 主机名（默认 github.com）。
 * @returns {Promise<string>}
 */
function gitCredentialToken(host = 'github.com') {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn('git', ['credential', 'fill'], {
        windowsHide: true,
        env: {
          ...(globalThis.process?.env ?? {}),
          GIT_TERMINAL_PROMPT: '0',
          GCM_INTERACTIVE: 'never',
        },
      })
    } catch {
      resolve('')
      return
    }
    let stdout = ''
    let finished = false
    const finish = (value) => {
      if (finished) return
      finished = true
      resolve(value)
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
      finish('')
    }, 15_000)
    if (typeof timer.unref === 'function') timer.unref()
    child.on('error', () => { clearTimeout(timer); finish('') })
    child.stdout?.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr?.on('data', () => { /* 不记录，避免任何凭据相关输出进日志 */ })
    child.on('close', () => {
      clearTimeout(timer)
      const matched = /^password=(.+)$/m.exec(stdout)
      finish(matched ? matched[1].trim() : '')
    })
    try {
      child.stdin.on('error', () => { clearTimeout(timer); finish('') })
      child.stdin.write(`protocol=https\nhost=${host}\n\n`)
      child.stdin.end()
    } catch {
      clearTimeout(timer)
      finish('')
    }
  })
}

/**
 * 读取一条 git 配置项（不存在时返回空串，不抛错）。
 * @param {string} key 配置键。
 * @returns {Promise<string>}
 */
function readGitConfig(key) {
  return new Promise((resolve) => {
    execFile('git', ['config', '--get', key], { timeout: 5_000, windowsHide: true }, (error, stdout) => {
      resolve(error ? '' : str(stdout).trim())
    })
  })
}

/**
 * 把子进程输出解码成可读字符串。
 *
 * Windows 上会碰到两种「乱码」，都要处理：
 * 1. 系统错误按 GBK 输出（例如「不知道这样的主机。」）→ UTF-8 解出来是替换字符；
 * 2. Win32-OpenSSH 在管道里把非 ASCII 字节转成八进制转义（`\262\273…`）→
 *    必须先把转义还原成字节，再按 GBK 解。
 * @param {Buffer} buffer 子进程的原始字节。
 * @returns {string}
 */
function decodeOutput(buffer) {
  let text = buffer.toString('utf8')
  if (text.includes('\uFFFD')) {
    try {
      text = new TextDecoder('gbk').decode(buffer)
    } catch {
      // 没有 GBK 解码器时保留 UTF-8 结果。
    }
  }
  // 至少连续三个八进制转义才还原，避免误伤普通的 `\123` 文本。
  if (/(?:\\[0-7]{3}){3,}/.test(text)) {
    text = text.replace(/(?:\\[0-7]{3}){3,}/g, (run) => {
      const bytes = Buffer.from((run.match(/[0-7]{3}/g) ?? []).map((oct) => parseInt(oct, 8)))
      try {
        return new TextDecoder('gbk').decode(bytes)
      } catch {
        return bytes.toString('utf8')
      }
    })
  }
  return text
}

/**
 * 按语义化版本比较两个 tag 名，非版本号形式的 tag 退回自然序比较。
 *
 * 比 `localeCompare(numeric)` 多两件事：允许 `v` 前缀；同一版本里正式版排在
 * 预发布版之后（`v1.2.0` > `v1.2.0-rc.1`），这也是「部署版本」应有的语义。
 * @param {string} left 左值。
 * @param {string} right 右值。
 * @returns {number}
 */
function compareTags(left, right) {
  const parse = (name) => {
    const matched = /^v?(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.-]+))?$/.exec(name)
    if (!matched) return undefined
    return { nums: matched[1].split('.').map(Number), pre: matched[2] ?? '' }
  }
  const a = parse(left)
  const b = parse(right)
  if (!a || !b) return left.localeCompare(right, undefined, { numeric: true })
  for (let index = 0; index < Math.max(a.nums.length, b.nums.length); index += 1) {
    const delta = (a.nums[index] ?? 0) - (b.nums[index] ?? 0)
    if (delta !== 0) return delta
  }
  if (a.pre === b.pre) return 0
  if (a.pre === '') return 1
  if (b.pre === '') return -1
  return a.pre.localeCompare(b.pre, undefined, { numeric: true })
}

/**
 * 探测用的子进程环境。
 *
 * 除了原样继承进程环境外，只做两件事：
 * 1. `GIT_TERMINAL_PROMPT=0`：绝不因为等待账号密码输入而挂到超时。
 * 2. SSH 地址在满足全部条件时改用系统 OpenSSH —— Windows 上 Git 自带的 ssh
 *    常常读不到 OpenSSH 的密钥（`Permission denied (publickey)`）。
 *    条件是：平台是 Windows、系统 ssh 存在、用户没设 `GIT_SSH_COMMAND` / `GIT_SSH`、
 *    也没配置 `core.sshCommand`。最后一条很重要：`GIT_SSH_COMMAND` 的优先级高于
 *    `core.sshCommand`，覆盖会丢掉用户自己写的参数（比如 `-i 指定密钥`）。
 * @param {string} url 仓库地址。
 * @returns {Promise<Record<string, string>>} 传给 execFile 的 env。
 */
async function probeEnv(url) {
  const env = { ...(globalThis.process?.env ?? {}), GIT_TERMINAL_PROMPT: '0' }
  if (!/^(ssh:\/\/|git@)/i.test(url)) return env
  if (str(env.GIT_SSH_COMMAND) || str(env.GIT_SSH)) return env
  if (globalThis.process?.platform !== 'win32') return env
  const systemSsh = 'C:/Windows/System32/OpenSSH/ssh.exe'
  if (!existsSync(systemSsh)) return env
  if ((await readGitConfig('core.sshCommand')).length > 0) return env
  return { ...env, GIT_SSH_COMMAND: `${systemSsh} -o BatchMode=yes` }
}

/**
 * 重试一次：DNS 与网络抖动是这道探测最常见的失败原因。
 * @template T
 * @param {() => Promise<T>} operation 待执行操作。
 * @returns {Promise<T>}
 */
async function withOneRetry(operation) {
  try {
    return await operation()
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 500))
    return operation()
  }
}

/**
 * 用 `git ls-remote` 探测远端仓库：可达性、基线分支、以及**按当前策略解析出的版本**。
 * 只做只读操作，不落盘；地址不经过 shell，因此没有命令注入面。
 * @param {string} repoUrl 仓库地址（https / ssh / git@）。
 * @param {string} baseBranch 期望的基线分支。
 * @param {{ deployRef?: string, tagPattern?: string }} [policy] 版本来源策略。
 * @returns {Promise<{ ok: boolean, message: string, details?: object }>}
 */
function probeRemoteRepo(repoUrl, baseBranch, policy = {}) {
  const url = str(repoUrl).trim()
  if (url.length === 0) return Promise.resolve({ ok: false, message: '仓库地址为空' })
  if (url.startsWith('-') || /\s/.test(url) || url.includes('--upload-pack')) {
    return Promise.resolve({ ok: false, message: '仓库地址格式不合法' })
  }
  if (!/^(https?:\/\/|ssh:\/\/|git@)/i.test(url)) {
    return Promise.resolve({ ok: false, message: '仓库地址需要以 https://、ssh:// 或 git@ 开头' })
  }
  const git = (args, env) => new Promise((resolve, reject) => {
    execFile('git', args, {
      timeout: 20_000,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      encoding: 'buffer',
      env,
    }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(decodeOutput(stderr).trim() || error.message))
        return
      }
      resolve(decodeOutput(stdout))
    })
  })
  const refs = (output, prefix) => output
    .split('\n')
    .map((line) => line.split('\t')[1] ?? '')
    .filter((ref) => ref.startsWith(prefix) && !ref.endsWith('^{}'))
    .map((ref) => ref.slice(prefix.length))

  return (async () => {
    const env = await probeEnv(url)
    let heads
    try {
      heads = await withOneRetry(() => git(['ls-remote', '--heads', '--', url], env))
    } catch (error) {
      const raw = maskUrlSecrets(error.message)
      const dnsFailure = /could not resolve hostname|name or service not known|temporary failure in name resolution|不知道这样的主机/i.test(raw)
      const authFailure = /publickey|permission denied|authentication failed|could not read username/i.test(raw)
      const hint = dnsFailure
        ? '（DNS 解析失败：网络或 DNS 暂时不可用，已自动重试一次；请稍后再试或用 https 地址）'
        : authFailure
          ? (/^(ssh:\/\/|git@)/i.test(url)
            ? '（SSH 认证失败：确认这台机器的密钥已加到该仓库；也可以改用 https 地址）'
            : '（认证失败：私有仓库需要 token，或改用 SSH 地址）')
          : ''
      return { ok: false, message: `无法访问仓库：${raw}${hint}` }
    }
    const branches = refs(heads, 'refs/heads/')
    const base = str(baseBranch).trim() || 'main'
    const hasBase = branches.includes(base)
    const baseLine = heads.split('\n').find((line) => line.endsWith(`\trefs/heads/${base}`))
    const baseSha = baseLine ? baseLine.split('\t')[0].slice(0, 8) : ''

    let tagCount = 0
    let tagNames = []
    try {
      const tags = await git(['ls-remote', '--tags', '--', url], env)
      tagNames = refs(tags, 'refs/tags/')
      tagCount = tagNames.length
      tagNames.sort(compareTags)
    } catch {
      // tag 读不到不影响可达性结论。
    }
    const latestTag = tagNames[tagNames.length - 1] ?? ''

    // 按策略解析「代码来源版本」。这是流水线真正要用的那个值。
    const mode = ['latest-tag', 'latest-commit', 'tag-pattern'].includes(str(policy.deployRef))
      ? str(policy.deployRef)
      : 'latest-tag'
    const pattern = str(policy.tagPattern).trim()
    let matcher
    if (mode === 'tag-pattern') {
      try {
        matcher = new RegExp(pattern)
      } catch {
        return { ok: false, message: `tag 正则无法编译：${pattern}` }
      }
    }
    let resolvedRef = ''
    let resolvedKind = ''
    let versionNote = ''
    if (!hasBase) {
      versionNote = `基线 ${base} 不存在，无法确定版本`
    } else if (mode === 'latest-commit') {
      resolvedRef = baseSha
      resolvedKind = 'commit'
    } else {
      const candidates = mode === 'tag-pattern'
        ? tagNames.filter((name) => matcher.test(name))
        : tagNames
      if (candidates.length === 0) {
        versionNote = mode === 'tag-pattern'
          ? `没有匹配 ${pattern} 的 tag`
          : '没有任何 tag（可改用 latest-commit，或先打 tag）'
      } else {
        resolvedRef = candidates[candidates.length - 1]
        resolvedKind = 'tag'
      }
    }

    const parts = [
      `${branches.length} 个分支`,
      hasBase ? `基线 ${base} 存在` : `找不到基线 ${base}（如 ${branches.slice(0, 5).join('、') || '无'}）`,
      resolvedKind === 'tag' ? `版本 ${resolvedRef}（${mode}）`
        : resolvedKind === 'commit' ? `版本 ${resolvedRef}（主分支最新提交）`
          : versionNote,
      mode === 'latest-commit' ? '' : (tagCount > 0 ? `共 ${tagCount} 个 tag` : ''),
    ].filter(Boolean)
    return {
      ok: hasBase && resolvedKind !== '',
      message: parts.join('；'),
      details: {
        branches: branches.length,
        baseBranch: base,
        hasBase,
        tagCount,
        latestTag,
        deployRef: mode,
        resolvedKind,
        resolvedRef,
      },
    }
  })()
}

/**
 * 读取插件配置并补齐默认值。
 * 凭据优先级：config > 进程环境变量 > 同目录 .env（逐字段判定）。
 * @param {Record<string, unknown> | undefined} raw 插件行的 config。
 * @returns {object} 归一化后的配置。
 */
function resolveConfig(raw) {
  const source = raw ?? {}
  // volatile 字段是引用对象，先解包成当前快照，后面的归一化只处理普通值。
  const config = Object.fromEntries(
    Object.entries(source).map(([key, value]) => [key, unwrapVolatile(value)]),
  )
  const env = globalThis.process?.env ?? {}
  const dotenv = readDotEnv()
  const configAppId = str(config.appId)
  const configSecret = str(config.clientSecret)
  const envAppId = str(env.QQBOT_APP_ID)
  const envSecret = str(env.QQBOT_CLIENT_SECRET)
  const fileAppId = str(dotenv.values.QQBOT_APP_ID)
  const fileSecret = str(dotenv.values.QQBOT_CLIENT_SECRET)
  return {
    appId: configAppId || envAppId || fileAppId,
    clientSecret: configSecret || envSecret || fileSecret,
    appIdSource: configAppId ? 'config' : envAppId ? 'env' : fileAppId ? 'dotenv' : 'none',
    secretSource: configSecret ? 'config' : envSecret ? 'env' : fileSecret ? 'dotenv' : 'none',
    envAvailable: typeof globalThis.process?.env === 'object',
    dotenvPath: dotenv.path,
    dotenvFound: dotenv.found,
    apiBase: str(config.apiBase) || DEFAULT_API_BASE,
    tokenUrl: str(config.tokenUrl) || DEFAULT_TOKEN_URL,
    intents: int(config.intents, DEFAULT_INTENTS),
    agentPreset: str(config.agentPreset) || undefined,
    workspace: str(config.workspace) || undefined,
    // 可选的模型路由覆盖；不填则用当前的默认模型选择。
    provider: str(config.provider) || undefined,
    model: str(config.model) || undefined,
    allowedGroups: Array.isArray(config.allowedGroups) ? config.allowedGroups.map(str).filter(Boolean) : [],
    respondToC2C: config.respondToC2C !== false,
    maxReplyChars: int(config.maxReplyChars, 1500, 50),
    runTimeoutSeconds: int(config.runTimeoutSeconds, 600, 30),
    sessionIdleMinutes: int(config.sessionIdleMinutes, 120, 0),
    maxSessions: int(config.maxSessions, 20, 1),
    enableTools: config.enableTools !== false,
    replyPrefix: str(config.replyPrefix),
    // 问题面板
    issueMode: config.issueMode !== false,
    defaultReply: str(config.defaultReply) || DEFAULT_NOT_ISSUE_REPLY,
    issueKinds: Array.isArray(config.issueKinds) && config.issueKinds.length > 0
      ? config.issueKinds.map(str).filter(Boolean)
      : ['bug', 'optimization'],
    issueStorePath: str(config.issueStorePath) || undefined,
    issueRoute: str(config.issueRoute) || '/qq-bot/issues',
    // 自动修复流水线：这一版只做归一化，供 qq_bot_status 展示并留给后续里程碑使用。
    autoFix: {
      enabled: config.autoFix?.enabled === true,
      autoAnalyze: ['off', 'high-bug', 'all'].includes(str(config.autoFix?.autoAnalyze))
        ? str(config.autoFix?.autoAnalyze)
        : 'all',
      repoUrl: str(config.autoFix?.repoUrl),
      baseBranch: str(config.autoFix?.baseBranch),
      deployRef: ['latest-tag', 'latest-commit', 'tag-pattern'].includes(str(config.autoFix?.deployRef))
        ? str(config.autoFix?.deployRef)
        : 'latest-tag',
      tagPattern: str(config.autoFix?.tagPattern),
      prMode: ['gh', 'api', 'compare-link'].includes(str(config.autoFix?.prMode))
        ? str(config.autoFix?.prMode)
        : 'compare-link',
      testCommand: str(config.autoFix?.testCommand),
      mirrorDir: str(config.autoFix?.mirrorDir),
      worktreeRoot: str(config.autoFix?.worktreeRoot),
      maxConcurrent: int(config.autoFix?.maxConcurrent, 1, 1),
    },
  }
}

/** 取字符串。 */
function str(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 只暴露标识的前 4 位，便于确认读到了哪个凭据而不泄露完整值。
 * @param {string} value 原值。
 * @returns {string}
 */
function maskId(value) {
  if (value.length === 0) return ''
  return value.length <= 4 ? '****' : `${value.slice(0, 4)}…`
}

/** 取整数并夹紧下限。 */
function int(value, fallback, min = Number.MIN_SAFE_INTEGER) {
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) && n >= min ? Math.trunc(n) : fallback
}

/** 等待指定毫秒。 */
function sleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

/**
 * 给 Promise 加超时，避免 Agent 运行永久占用会话队列。
 * @param {Promise<unknown>} promise 被等待的 Promise。
 * @param {number} ms 超时毫秒。
 * @param {string} label 超时信息里的动作名。
 * @returns {Promise<unknown>}
 */
function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} 超时（${Math.round(ms / 1000)} 秒）`)), ms)
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error) => { clearTimeout(timer); reject(error) },
    )
  })
}

/**
 * 发一条日志；不依赖 ctx.logger 的具体实现，缺失时退回 console。
 * @param {object} ctx 插件上下文。
 * @param {'info'|'warn'|'error'} level 级别。
 * @param {string} message 内容。
 */
function log(ctx, level, message) {
  const line = `[qq-bot] ${message}`
  const logger = ctx?.logger
  if (logger && typeof logger[level] === 'function') logger[level](line)
  else if (level === 'error') console.error(line)
  else if (level === 'warn') console.warn(line)
  else console.log(line)
}

/**
 * 解析一个可用的 WebSocket 构造器。
 * Node 22+ 有全局 WebSocket；老运行时尝试 ws 包。
 * @returns {Promise<Function | undefined>}
 */
async function resolveWebSocket() {
  if (typeof globalThis.WebSocket === 'function') return globalThis.WebSocket
  try {
    const module = await import('ws')
    return module.WebSocket ?? module.default
  } catch {
    return undefined
  }
}

/** 统一的 socket 事件绑定，兼容 addEventListener 与 node 风格。 */
function bindSocket(socket, handlers) {
  for (const [event, handler] of Object.entries(handlers)) {
    if (typeof socket.addEventListener === 'function') socket.addEventListener(event, handler)
    else if (typeof socket.on === 'function') socket.on(event, handler)
  }
}

/** QQ 开放平台 OpenAPI 客户端：负责取 token 与发消息。 */
class QqApi {
  /**
   * @param {object} config 归一化配置。
   * @param {object} ctx 插件上下文，用于日志。
   */
  constructor(config, ctx) {
    this.config = config
    this.ctx = ctx
    this.token = undefined
    this.expiresAt = 0
  }

  /**
   * 取（或复用）AppAccessToken。
   * @param {AbortSignal} [signal] 取消信号。
   * @returns {Promise<string>}
   */
  async accessToken(signal) {
    if (this.token && Date.now() < this.expiresAt) return this.token
    const response = await fetch(this.config.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appId: this.config.appId, clientSecret: this.config.clientSecret }),
      signal,
    })
    const data = await response.json()
    if (!data || typeof data.access_token !== 'string' || data.access_token.length === 0) {
      throw new Error(`获取 access_token 失败：${JSON.stringify(data).slice(0, 300)}`)
    }
    this.token = data.access_token
    // 官方默认 7200 秒，提前 60 秒过期，避免边界失败。
    this.expiresAt = Date.now() + (int(data.expires_in, 7200, 60) - 60) * 1000
    return this.token
  }

  /**
   * 带鉴权的请求。
   * @param {string} path 以 / 开头的路径。
   * @param {object} [init] fetch 选项。
   * @returns {Promise<any>} 解析后的 JSON。
   */
  async request(path, init = {}) {
    const token = await this.accessToken(init.signal)
    const response = await fetch(`${this.config.apiBase}${path}`, {
      ...init,
      headers: {
        'content-type': 'application/json',
        authorization: `QQBot ${token}`,
        ...init.headers,
      },
    })
    const text = await response.text()
    let payload
    try {
      payload = text.length > 0 ? JSON.parse(text) : {}
    } catch {
      payload = { raw: text }
    }
    if (!response.ok) {
      throw new Error(`${init.method ?? 'GET'} ${path} 失败：HTTP ${response.status} ${text.slice(0, 300)}`)
    }
    return payload
  }

  /**
   * 取 WebSocket 网关地址。
   * @returns {Promise<string>}
   */
  async gatewayUrl() {
    for (const path of ['/gateway/bot', '/gateway']) {
      try {
        const payload = await this.request(path)
        if (typeof payload?.url === 'string' && payload.url.length > 0) return payload.url
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        log(this.ctx, 'warn', `获取网关地址 ${path} 失败：${reason}`)
      }
    }
    throw new Error('无法获取 QQ 网关地址，请检查 AppID / Secret 与网络')
  }

  /**
   * 下载媒体（QQ 媒体地址需要带鉴权）。
   * @param {string} url 媒体地址。
   * @returns {Promise<{ bytes: Buffer, contentType: string }>}
   */
  async download(url) {
    const token = await this.accessToken()
    const response = await fetch(url, { headers: { authorization: `QQBot ${token}` } })
    if (!response.ok) throw new Error(`下载媒体失败：HTTP ${response.status}`)
    return {
      bytes: Buffer.from(await response.arrayBuffer()),
      contentType: response.headers.get('content-type') || 'application/octet-stream',
    }
  }

  /**
   * 发送群消息（被动回复）。
   * @param {string} groupOpenid 群 openid。
   * @param {object} body 消息体。
   */
  sendGroup(groupOpenid, body) {
    return this.request(`/v2/groups/${encodeURIComponent(groupOpenid)}/messages`, {
      method: 'POST',
      body: JSON.stringify(body),
    })
  }

  /**
   * 发送单聊消息（被动回复）。
   * @param {string} userOpenid 用户 openid。
   * @param {object} body 消息体。
   */
  sendC2C(userOpenid, body) {
    return this.request(`/v2/users/${encodeURIComponent(userOpenid)}/messages`, {
      method: 'POST',
      body: JSON.stringify(body),
    })
  }
}

/** 去掉 QQ 文本里的 @ 标记。 */
function stripMentions(text) {
  return text.replace(/<@!?\d+>/g, '').replace(/\s+/g, ' ').trim()
}

/**
 * 从事件数据里尽量抽出「被引用的消息」。
 * 实测结构：被引用消息在 `parallel_message.msg_nodes`，引用标记在
 * `message_scene.ext` 的 `ref_msg_idx=...`。
 * @param {object} data 事件数据。
 * @returns {{ text: string, author: string, id: string, messageType: number } | undefined}
 */
function extractQuote(data) {
  if (!data || typeof data !== 'object') return undefined
  const ext = Array.isArray(data.message_scene?.ext) ? data.message_scene.ext.map(str) : []
  const refEntry = ext.find((entry) => entry.startsWith('ref_msg_idx=')) ?? ''
  const refId = refEntry.slice('ref_msg_idx='.length)

  const nodes = data.parallel_message?.msg_nodes
  if (Array.isArray(nodes) && nodes.length > 0) {
    const text = nodes.map((node) => str(node?.content)).filter(Boolean).join(' ')
    const messageType = nodes.map((node) => Number(node?.message_type)).find((value) => Number.isFinite(value)) ?? 0
    if (text.length > 0 || refId.length > 0) return { text, author: '', id: refId, messageType }
  }

  for (const candidate of [data.quote, data.quoted_message, data.message_reference]) {
    if (!candidate || typeof candidate !== 'object') continue
    const text = str(candidate.content) || str(candidate.text)
    const id = str(candidate.message_id) || str(candidate.id) || refId
    if (text.length > 0 || id.length > 0) return { text, author: '', id, messageType: 0 }
  }

  if (refId.length > 0) return { text: '', author: '', id: refId, messageType: 0 }
  return undefined
}

/**
 * 从事件数据里抽出附件（图片等）。
 * 实测结构：图片在 `msg_elements[].attachments`；被引用图片同样在这一层。
 * @param {object} data 事件数据。
 * @returns {Array<object>}
 */
function extractAttachments(data) {
  const collected = []
  const push = (item) => {
    if (!item || typeof item.url !== 'string' || item.url.length === 0) return
    collected.push({
      url: item.url,
      contentType: str(item.content_type) || 'application/octet-stream',
      filename: str(item.filename),
      width: Number(item.width) || 0,
      height: Number(item.height) || 0,
      size: Number(item.size) || 0,
    })
  }
  for (const element of Array.isArray(data?.msg_elements) ? data.msg_elements : []) {
    for (const item of Array.isArray(element?.attachments) ? element.attachments : []) push(item)
  }
  for (const item of Array.isArray(data?.attachments) ? data.attachments : []) push(item)
  return collected
}

/**
 * 从事件负载里抽出可处理的入站消息。
 * @param {string} type 事件名（payload.t）。
 * @param {object} data 事件数据（payload.d）。
 * @returns {object | undefined}
 */
export function parseInbound(type, data) {
  if (!data || typeof data !== 'object') return undefined
  if (type === 'GROUP_AT_MESSAGE_CREATE') {
    const group = str(data.group_openid)
    if (!group) return undefined
    return {
      kind: 'group',
      conversation: `group:${group}`,
      target: group,
      sender: str(data.author?.member_openid) || 'unknown',
      text: stripMentions(str(data.content)),
      eventId: str(data.id),
      attachments: extractAttachments(data),
      quote: extractQuote(data),
      raw: data,
    }
  }
  if (type === 'C2C_MESSAGE_CREATE') {
    const user = str(data.author?.user_openid) || str(data.author?.id)
    if (!user) return undefined
    return {
      kind: 'c2c',
      conversation: `c2c:${user}`,
      target: user,
      sender: user,
      text: stripMentions(str(data.content)),
      eventId: str(data.id),
      attachments: extractAttachments(data),
      quote: extractQuote(data),
      raw: data,
    }
  }
  return undefined
}

/**
 * 把长文本切成 QQ 可接受的若干段。
 * @param {string} text 原文。
 * @param {number} limit 单段字符上限。
 * @param {number} [maxChunks] 最多几段，超出部分以省略号收尾。
 * @returns {string[]}
 */
function splitForQq(text, limit, maxChunks = MAX_PASSIVE_REPLIES) {
  const chars = Array.from(text)
  if (chars.length <= limit) return [text]
  const chunks = []
  for (let index = 0; index < chars.length && chunks.length < maxChunks; index += limit) {
    const piece = chars.slice(index, index + limit).join('')
    const truncated = index + limit < chars.length && chunks.length === maxChunks - 1
    chunks.push(truncated ? `${piece}…` : piece)
  }
  return chunks
}

/** 网关会话：连接、心跳、事件分发、断线重连。 */
class QqGateway {
  /**
   * @param {object} deps 依赖。
   * @param {QqApi} deps.api OpenAPI 客户端。
   * @param {object} deps.config 归一化配置。
   * @param {object} deps.ctx 插件上下文。
   * @param {(message: object) => void} deps.onMessage 入站消息回调。
   */
  constructor({ api, config, ctx, onMessage }) {
    this.api = api
    this.config = config
    this.ctx = ctx
    this.onMessage = onMessage
    this.stopped = false
    this.socket = undefined
    this.heartbeatTimer = undefined
    this.sequence = null
    /** idle | connecting | open | ready | closed */
    this.state = 'idle'
    this.botName = ''
  }

  /** 启动重连循环（不阻塞调用方）。 */
  start() {
    this.loop().catch((error) => {
      log(this.ctx, 'error', `重连循环退出：${error instanceof Error ? error.message : String(error)}`)
    })
  }

  /** 停止并释放。 */
  stop() {
    this.stopped = true
    this.clearHeartbeat()
    try {
      this.socket?.close?.()
    } catch {
      // 关闭失败不影响卸载。
    }
    this.socket = undefined
  }

  /** 持续重连，指数退避。 */
  async loop() {
    let attempt = 0
    while (!this.stopped) {
      try {
        await this.connectOnce()
        attempt = 0
      } catch (error) {
        log(this.ctx, 'warn', `网关连接失败：${error instanceof Error ? error.message : String(error)}`)
      }
      if (this.stopped) break
      attempt = Math.min(attempt + 1, 6)
      await sleep(Math.min(1000 * 2 ** attempt, 60_000))
    }
  }

  /** 建立一次连接并等到它关闭。 */
  async connectOnce() {
    const WebSocketImpl = await resolveWebSocket()
    if (typeof WebSocketImpl !== 'function') {
      throw new Error('当前运行时不支持 WebSocket（需要 Node 22+ 全局 WebSocket 或 ws 包）')
    }
    const url = await this.api.gatewayUrl()
    this.state = 'connecting'
    const socket = new WebSocketImpl(url)
    this.socket = socket
    let settle
    const closed = new Promise((resolve) => { settle = resolve })

    bindSocket(socket, {
      open: () => {
        this.state = 'open'
        log(this.ctx, 'info', '网关已连接，等待 HELLO')
      },
      message: (event) => {
        const raw = typeof event === 'string' ? event : String(event?.data ?? '')
        if (raw.length === 0) return
        let payload
        try {
          payload = JSON.parse(raw)
        } catch {
          return
        }
        this.handlePayload(payload, socket)
      },
      error: (event) => log(this.ctx, 'warn', `网关错误：${event?.message ?? 'unknown'}`),
      close: (event) => {
        this.clearHeartbeat()
        this.state = 'closed'
        log(this.ctx, 'warn', `网关断开（code=${event?.code ?? '?'}）`)
        settle()
      },
    })

    await closed
  }

  /**
   * 处理一个网关负载。
   * @param {object} payload 解析后的负载。
   * @param {object} socket 当前连接。
   */
  handlePayload(payload, socket) {
    if (typeof payload.s === 'number') this.sequence = payload.s
    switch (payload.op) {
      case OP.HELLO: {
        const interval = int(payload.d?.heartbeat_interval, 30_000, 1000)
        this.startHeartbeat(interval, socket)
        this.identify(socket)
        return
      }
      case OP.HEARTBEAT_ACK:
        return
      case OP.RECONNECT:
        log(this.ctx, 'info', '服务端要求重连')
        try {
          socket.close()
        } catch {
          // 忽略关闭失败。
        }
        return
      case OP.INVALID_SESSION:
        log(this.ctx, 'warn', '会话失效，将重新鉴权')
        this.sequence = null
        try {
          socket.close()
        } catch {
          // 忽略关闭失败。
        }
        return
      case OP.DISPATCH: {
        if (payload.t === 'READY') {
          this.state = 'ready'
          this.botName = str(payload.d?.user?.username)
          log(this.ctx, 'info', `机器人已就绪：${this.botName || 'unknown'}`)
          return
        }
        const message = parseInbound(str(payload.t), payload.d)
        if (message) this.onMessage(message)
        return
      }
      default:
    }
  }

  /** 发送 identify。 */
  async identify(socket) {
    try {
      const token = await this.api.accessToken()
      this.send(socket, {
        op: OP.IDENTIFY,
        d: {
          token: `QQBot ${token}`,
          intents: this.config.intents,
          shard: [0, 1],
          properties: {},
        },
      })
    } catch (error) {
      log(this.ctx, 'error', `identify 失败：${error instanceof Error ? error.message : String(error)}`)
      try {
        socket.close()
      } catch {
        // 忽略关闭失败。
      }
    }
  }

  /** 周期心跳。 */
  startHeartbeat(interval, socket) {
    this.clearHeartbeat()
    this.heartbeatTimer = setInterval(() => {
      this.send(socket, { op: OP.HEARTBEAT, d: this.sequence })
    }, interval)
    if (typeof this.heartbeatTimer?.unref === 'function') this.heartbeatTimer.unref()
  }

  /** 清理心跳。 */
  clearHeartbeat() {
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = undefined
    }
  }

  /** 安全发送。 */
  send(socket, payload) {
    try {
      socket.send(JSON.stringify(payload))
    } catch (error) {
      log(this.ctx, 'warn', `发送失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

/**
 * 注册 Host 插件。
 * @param {object} ctx Cordis 上下文。
 * @param {Record<string, unknown>} [rawConfig] 插件行的 config。
 */
export function apply(ctx, rawConfig) {
  let config = resolveConfig(rawConfig)
  // 设置页能编辑的只有声明了 .volatile() 的字段。保存后重新解析一次配置：
  // 下面所有闭包读的都是这个 `config` 绑定，因此热更新立即生效。
  // 例外：appId / clientSecret（QqApi 在激活时已持有旧的配置对象）与 issueRoute（路由只注册一次）
  // 需要重载插件，改动后会在日志里提示。
  const settingsNs = str(ctx.fiber?.entry?.options?.id) || 'qq-bot'
  /** 条件必填的自检：启用流水线却没有仓库地址时告警（表单也会拦，这里是运行时兜底）。 */
  function warnAutoFix() {
    if (config.autoFix.enabled && config.autoFix.repoUrl.length === 0) {
      log(ctx, 'warn', 'autoFix.enabled 已开启但 autoFix.repoUrl 为空：流水线不会派单')
    }
  }
  ctx.on?.('settings/document-updated', (ns) => {
    if (str(ns) !== settingsNs) return
    config = resolveConfig(rawConfig)
    log(ctx, 'info', '配置已热更新；appId / clientSecret / issueRoute 的改动需要重载插件')
    warnAutoFix()
  })
  warnAutoFix()
  if (config.appId.length === 0 || config.clientSecret.length === 0) {
    log(ctx, 'warn', '未配置 appId / clientSecret，插件保持待配置状态（不会连接 QQ）')
    return
  }
  if (typeof fetch !== 'function') {
    log(ctx, 'error', '当前运行时不支持 fetch，无法访问 QQ OpenAPI')
    return
  }

  const api = new QqApi(config, ctx)
  /** conversation -> { handle, lastUsedAt } */
  const sessions = new Map()
  /** conversation -> Promise，保证同一会话串行处理。 */
  const queues = new Map()
  /** conversation -> 被动回复序号 */
  const replySeq = new Map()
  /** conversation -> 最近一条入站消息的事件 ID，用于把主动发送也走成被动回复 */
  const lastInbound = new Map()
  /** sessionId -> conversation */
  const sessionIndex = new Map()
  /** 诊断信息：最近一次失败发生在哪个阶段、错误原文、时间。 */
  const diagnostics = {
    lastError: undefined,
    lastErrorPhase: '',
    lastErrorAt: 0,
    lastErrorConversation: '',
    lastMessageAt: 0,
    lastReplyAt: 0,
    messagesSeen: 0,
    runsCompleted: 0,
    lastTurnKind: '',
    lastTurnError: '',
    lastAssistantCount: 0,
    lastEvent: undefined,
    lastClassifyMs: 0,
    lastVerdict: '',
  }

  /**
   * 解析这个 Agent 会话要用的模型路由。
   * 程序创建的 Agent 不会自动继承默认模型，必须显式传 agentOptions。
   * @returns {{ provider: string, model: string, reasoningEffort?: string } | undefined}
   */
  function resolveAgentOptions() {
    if (config.provider && config.model) {
      return { provider: config.provider, model: config.model }
    }
    const defaults = typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : undefined
    const selection = defaults?.currentSelection?.()
    if (selection?.provider && selection?.model) {
      return {
        provider: selection.provider,
        model: selection.model,
        ...selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {},
      }
    }
    return undefined
  }

  /**
   * 取或创建一个 Agent 会话。
   * @param {string} conversation 会话键。
   * @returns {Promise<{ handle: object }>}
   */
  async function ensureSession(conversation) {
    const existing = sessions.get(conversation)
    if (existing && ctx.agents.get(existing.handle.agent.id)) {
      existing.lastUsedAt = Date.now()
      return existing
    }
    const agentOptions = resolveAgentOptions()
    if (!agentOptions) {
      throw new Error('没有可用的模型路由：请在插件配置里填 provider/model，或先在 DSH 里选择默认模型')
    }
    const sessionId = randomUUID()
    const meta = {}
    if (config.workspace) meta.cwd = config.workspace
    if (config.agentPreset) meta.agentPreset = config.agentPreset
    const handle = await ctx.agents.create({ sessionId, meta, agentOptions })
    const entry = { handle, agentOptions, lastUsedAt: Date.now() }
    sessions.set(conversation, entry)
    sessionIndex.set(handle.agent.id, conversation)
    await enforceSessionLimit()
    log(ctx, 'info', `已为 ${conversation} 创建 Agent 会话 ${sessionId}（${agentOptions.provider}/${agentOptions.model}）`)
    return entry
  }

  /** 超出上限时回收最久未用的会话。 */
  async function enforceSessionLimit() {
    if (sessions.size <= config.maxSessions) return
    const ordered = [...sessions.entries()].sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt)
    for (const [key, entry] of ordered) {
      if (sessions.size <= config.maxSessions) break
      sessions.delete(key)
      sessionIndex.delete(entry.handle.agent.id)
      try {
        await entry.handle.dispose()
      } catch {
        // 回收失败不影响后续。
      }
      log(ctx, 'info', `已回收空闲会话 ${key}`)
    }
  }

  /** 定期回收空闲会话。 */
  const reaper = config.sessionIdleMinutes > 0
    ? setInterval(() => {
      const deadline = Date.now() - config.sessionIdleMinutes * 60_000
      for (const [key, entry] of [...sessions.entries()]) {
        if (entry.lastUsedAt > deadline) continue
        sessions.delete(key)
        sessionIndex.delete(entry.handle.agent.id)
        entry.handle.dispose().catch(() => {})
        log(ctx, 'info', `已回收空闲会话 ${key}`)
      }
    }, 60_000)
    : undefined
  if (typeof reaper?.unref === 'function') reaper.unref()

  /**
   * 跑一轮 Agent 并取回最终答复。
   * @param {object} entry 会话条目。
   * @param {string} prompt 用户消息。
   * @returns {Promise<string>}
   */
  async function runAgent(entry, prompt) {
    const agent = entry.handle.agent
    const session = agent.session
    const before = session.deriveMessages().length
    agent.followup({
      role: 'user',
      id: randomUUID(),
      content: [{ type: 'text', text: prompt }],
      source: { kind: 'user' },
    })
    await withTimeout(agent.whenIdle(), config.runTimeoutSeconds * 1000, 'Agent 运行')

    // 记录本轮 turn 的结束原因，便于在没有文本产出时定位是错误、拦截还是空回复。
    const events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
    let turnEnd
    let assistantEvents = 0
    for (const event of events) {
      if (event.type === 'turn/end') turnEnd = event
      if (event.type === 'assistant/message') assistantEvents += 1
    }
    const reason = turnEnd?.data?.reason
    diagnostics.lastTurnKind = typeof reason?.kind === 'string' ? reason.kind : 'none'
    diagnostics.lastTurnError = reason?.error
      ? String(reason.error.message ?? JSON.stringify(reason.error))
      : ''
    diagnostics.lastAssistantCount = assistantEvents

    const messages = session.deriveMessages()
    for (let index = messages.length - 1; index >= before; index -= 1) {
      const message = messages[index]
      if (message?.role !== 'assistant') continue
      const text = (message.content ?? [])
        .filter((block) => block?.type === 'text')
        .map((block) => block.text)
        .join('\n')
        .trim()
      if (text.length > 0) return text
    }
    // 没有可用文本时，把 turn 结束原因带回去，避免只看到一句无信息的兜底。
    const detail = diagnostics.lastTurnError
      ? `turn=${diagnostics.lastTurnKind}，${diagnostics.lastTurnError}`
      : `turn=${diagnostics.lastTurnKind}，assistant 事件 ${assistantEvents} 条`
    return `（本轮没有生成可发送的文本回复；${detail}）`
  }

  /**
   * 发送回复，自动分段并携带被动回复所需的 msg_id。
   * @param {object} message 入站消息。
   * @param {string} text 回复正文。
   */
  async function reply(message, text) {
    const body = text.length > 0 ? text : '（本轮没有生成可发送的文本回复）'
    const withPrefix = config.replyPrefix.length > 0 ? `${config.replyPrefix}${body}` : body
    const chunks = splitForQq(withPrefix, config.maxReplyChars)
    // 被动回复的序号按“消息”计，不是按会话累加：每条入站消息都有独立的 1..5 额度。
    const key = message.eventId ? `${message.conversation}|${message.eventId}` : `active:${message.conversation}`
    let seq = replySeq.get(key) ?? 0
    for (const chunk of chunks) {
      if (seq >= MAX_PASSIVE_REPLIES) {
        throw new Error(`这条消息的被动回复次数已用完（上限 ${MAX_PASSIVE_REPLIES} 次）`)
      }
      seq += 1
      const payload = { content: chunk, msg_type: 0, msg_seq: seq }
      if (message.eventId) payload.msg_id = message.eventId
      if (message.kind === 'group') await api.sendGroup(message.target, payload)
      else await api.sendC2C(message.target, payload)
    }
    replySeq.set(key, seq)
  }

  /**
   * 串行处理一条入站消息。
   * @param {object} message 入站消息。
   */
  function handleMessage(message) {
    if (message.kind === 'c2c' && !config.respondToC2C) return
    if (message.kind === 'group' && config.allowedGroups.length > 0
      && !config.allowedGroups.includes(message.target)) return
    if (message.text.length === 0 && message.attachments.length === 0) return
    if (message.eventId) lastInbound.set(message.conversation, message.eventId)
    diagnostics.lastEvent = message.raw

    const previous = queues.get(message.conversation) ?? Promise.resolve()
    const current = previous
      .catch(() => {})
      .then(async () => {
        let phase = 'session'
        diagnostics.lastMessageAt = Date.now()
        diagnostics.messagesSeen += 1
        try {
          if (config.issueMode) {
            // 问题模式：先分类，再决定“登记”还是“回默认文本”，不跑聊天 Agent。
            phase = 'triage'
            const answer = await triage(message)
            phase = 'reply'
            await reply(message, answer)
            diagnostics.lastReplyAt = Date.now()
            return
          }
          const entry = await ensureSession(message.conversation)
          phase = 'run'
          const answer = await runAgent(entry, message.text)
          diagnostics.runsCompleted += 1
          phase = 'reply'
          await reply(message, answer)
          diagnostics.lastReplyAt = Date.now()
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          diagnostics.lastError = reason
          diagnostics.lastErrorPhase = phase
          diagnostics.lastErrorAt = Date.now()
          diagnostics.lastErrorConversation = message.conversation
          log(ctx, 'error', `处理 ${message.conversation} 失败（阶段 ${phase}）：${reason}`)
          try {
            await reply(message, `处理失败（${phase}）：${reason}`)
          } catch {
            // 二次失败只记录，不再抛出。
          }
        }
      })
    queues.set(message.conversation, current)
    current.finally(() => {
      if (queues.get(message.conversation) === current) queues.delete(message.conversation)
    })
  }

  /** 问题库文件路径：默认放在 DSH_HOME 下，避免污染工作区。 */
  function issueStorePath() {
    if (config.issueStorePath) return config.issueStorePath
    const home = str(globalThis.process?.env?.DSH_HOME) || join(homedir(), '.dsh')
    return join(home, 'qq-bot', 'issues.json')
  }

  /** 读取问题库；文件缺失或损坏时返回空库。 */
  function loadBoard() {
    try {
      const parsed = JSON.parse(readFileSync(issueStorePath(), 'utf8'))
      if (parsed && Array.isArray(parsed.issues) && typeof parsed.nextId === 'number') return parsed
    } catch {
      // 首次运行或文件损坏，重建空库。
    }
    return { nextId: 1, issues: [] }
  }

  /** 写回问题库（整文件覆盖，数据量小）。 */
  function saveBoard(board) {
    const path = issueStorePath()
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(board, null, 2), 'utf8')
  }

  /**
   * 新增一条问题并返回它。
   * @param {object} fields 除 id/status/createdAt 之外的字段。
   * @returns {object}
   */
  function addIssue(fields) {
    const board = loadBoard()
    const issue = { id: board.nextId, status: 'open', createdAt: Date.now(), ...fields }
    board.nextId += 1
    board.issues.push(issue)
    saveBoard(board)
    return issue
  }

  /**
   * 修改一条问题的状态。
   * @param {number} id 问题编号。
   * @param {string} status 新状态。
   * @returns {object | undefined}
   */
  function updateIssue(id, status) {
    const board = loadBoard()
    const issue = board.issues.find((entry) => entry.id === id)
    if (!issue) return undefined
    issue.status = status
    issue.updatedAt = Date.now()
    saveBoard(board)
    return issue
  }

  /**
   * 合并字段到一条问题。
   * @param {number} id 问题编号。
   * @param {object} fields 要写入的字段。
   * @returns {object | undefined}
   */
  function patchIssue(id, fields) {
    const board = loadBoard()
    const issue = board.issues.find((entry) => entry.id === id)
    if (!issue) return undefined
    Object.assign(issue, fields, { updatedAt: Date.now() })
    saveBoard(board)
    return issue
  }

  /** 媒体根目录。 */
  function mediaRoot() {
    const home = str(globalThis.process?.env?.DSH_HOME) || join(homedir(), '.dsh')
    return join(home, 'qq-bot', 'media')
  }

  /**
   * 把这条消息里的图片/附件落盘，返回可访问的相对路径。
   * @param {number} issueId 问题编号。
   * @param {Array<object>} attachments 附件列表。
   * @returns {Promise<Array<object>>}
   */
  async function saveAttachments(issueId, attachments) {
    if (!Array.isArray(attachments) || attachments.length === 0) return []
    const dir = join(mediaRoot(), String(issueId))
    mkdirSync(dir, { recursive: true })
    const saved = []
    for (const [index, attachment] of attachments.entries()) {
      try {
        const { bytes, contentType } = await api.download(attachment.url)
        const name = `${index + 1}${extensionOf(contentType || attachment.contentType, attachment.filename)}`
        writeFileSync(join(dir, name), bytes)
        saved.push({
          file: name,
          url: `/qq-bot/media/${issueId}/${name}`,
          contentType,
          width: attachment.width,
          height: attachment.height,
          bytes: bytes.length,
        })
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        log(ctx, 'warn', `保存附件失败（问题 #${issueId} 第 ${index + 1} 个）：${reason}`)
      }
    }
    return saved
  }

  /**
   * 关键词兜底：拿不到 llm 服务或模型输出无法解析时使用。
   * 只做最粗的判断，宁可漏记也不要乱记。
   * @param {string} text 消息正文。
   * @returns {object}
   */
  function heuristicVerdict(text) {
    const lower = text.toLowerCase()
    const bugWords = ['报错', '崩溃', '闪退', '失败', '异常', '打不开', '用不了', '没反应', '不工作', '错的', 'bug', 'error', 'crash']
    const optimizationWords = ['建议', '希望', '优化', '改进', '能不能', '可不可以', '支持一下']
    if (bugWords.some((word) => lower.includes(word))) {
      return { isIssue: true, kind: 'bug', title: text.slice(0, 30), summary: text.slice(0, 120), severity: 'medium' }
    }
    if (optimizationWords.some((word) => lower.includes(word))) {
      return { isIssue: true, kind: 'optimization', title: text.slice(0, 30), summary: text.slice(0, 120), severity: 'low' }
    }
    return { isIssue: false }
  }

  /**
   * 解析分类器输出里的 JSON。
   * @param {string} answer 模型原文。
   * @returns {object | undefined}
   */
  function parseVerdict(answer) {
    const start = answer.indexOf('{')
    const end = answer.lastIndexOf('}')
    if (start < 0 || end <= start) return undefined
    try {
      const parsed = JSON.parse(answer.slice(start, end + 1))
      if (typeof parsed?.isIssue !== 'boolean') return undefined
      return parsed
    } catch {
      return undefined
    }
  }

  /**
   * 让模型判断一条消息是否是需要登记的问题。
   * 直接调 llm，不创建任何 Session——分类不应在侧栏里留下可见对话。
   * @param {string} text 消息正文。
   * @returns {Promise<object>}
   */
  async function classify(text) {
    const llm = typeof ctx.get === 'function' ? ctx.get('llm') : undefined
    const route = resolveAgentOptions()
    if (!llm || typeof llm.stream !== 'function' || !route) return heuristicVerdict(text)

    const prompt = [
      '判断下面这条来自 QQ 群的消息，是否属于需要登记到问题面板的事项。',
      `可登记的类型：${config.issueKinds.join('、')}。bug=缺陷或异常，optimization=优化建议或需求。`,
      '聊天、问候、道谢、无信息量的内容、单纯咨询用法，都不算需要登记的问题。',
      '若消息强调「问题/异常/失败/报错/不对」或附带截图说明现象，倾向判为 bug，而不是优化建议。',
      '优先级：high=阻塞主流程或数据错误或多人受影响；medium=功能异常但能绕行；low=体验、文案或小建议。',
      '只输出一行 JSON，不要解释，不要代码块：',
      '{"isIssue":true|false,"kind":"bug"|"optimization"|"other","title":"不超过30字","summary":"一句话概括现象或诉求","severity":"low"|"medium"|"high"}',
      '消息：',
      text.slice(0, 2000),
    ].join('\n')

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), CLASSIFY_TIMEOUT_MS)
    try {
      const options = {
        provider: route.provider,
        model: route.model,
        system: '你是问题登记分类器，只输出一行 JSON。',
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        maxTokens: 300,
        signal: controller.signal,
      }
      if (route.reasoningEffort) options.reasoningEffort = route.reasoningEffort
      let answer = ''
      let failure
      for await (const chunk of llm.stream(options)) {
        if (chunk.type === 'text-delta') {
          answer += chunk.text
        } else if (chunk.type === 'finish') {
          const kind = chunk.reason.kind
          if (kind === 'error' || kind === 'aborted') failure = chunk.reason.failure
        }
      }
      if (failure) throw new Error(failure.message)
      const verdict = parseVerdict(answer)
      if (verdict) return verdict
      log(ctx, 'warn', `分类输出无法解析，回退关键词：${answer.slice(0, 120)}`)
      return heuristicVerdict(text)
    } catch (error) {
      log(ctx, 'warn', `LLM 分类失败，回退关键词：${error instanceof Error ? error.message : String(error)}`)
      return heuristicVerdict(text)
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * 分类并登记；返回要回复给群里的文本。
   * @param {object} message 入站消息。
   * @returns {Promise<string>}
   */
  async function triage(message) {
    // 纯图片消息也要能登记，用占位文本喂给分类器。
    const quoted = message.quote?.text
    const promptText = message.text.length > 0
      ? message.text
      : quoted ? `[引用消息] ${quoted}` : '[图片消息]'
    const startedAt = Date.now()
    let verdict
    try {
      // 硬超时：即使适配器忽略 abort，也不能让一条消息永远没有回复。
      verdict = await withTimeout(classify(promptText), CLASSIFY_TIMEOUT_MS + 5_000, '问题分类')
    } catch (error) {
      // 分类失败也要有回应：退回关键词规则，至少不让用户石沉大海。
      log(ctx, 'warn', `分类超时或失败，回退关键词：${error instanceof Error ? error.message : String(error)}`)
      verdict = heuristicVerdict(promptText)
    }
    diagnostics.lastClassifyMs = Date.now() - startedAt
    // 规则纠正：强 BUG 信号、或「问题 + 截图/引用」都按 BUG 记。
    verdict = refineVerdict(verdict, promptText, message.attachments.length > 0 || Boolean(message.quote))
    diagnostics.lastVerdict = verdict?.isIssue === true
      ? `${str(verdict.kind) || 'other'}/${normalizeSeverity(verdict.severity)}`
      : 'not-issue'
    if (!verdict || verdict.isIssue !== true) return config.defaultReply
    const kind = config.issueKinds.includes(verdict.kind) ? verdict.kind : 'other'
    const severity = kind === 'bug' ? normalizeSeverity(verdict.severity) : 'low'
    const issue = addIssue({
      kind,
      severity,
      title: str(verdict.title) || promptText.slice(0, 30),
      summary: str(verdict.summary),
      conversation: message.conversation,
      reporter: message.sender,
      sourceText: promptText.slice(0, 2000),
      qqMsgId: message.eventId || '',
      quote: message.quote ?? null,
      media: [],
    })
    if (message.attachments.length > 0) {
      const saved = await saveAttachments(issue.id, message.attachments)
      if (saved.length > 0) patchIssue(issue.id, { media: saved })
    }
    enqueueAutoAnalysis(issue)
    const label = KIND_LABELS[kind] ?? kind
    const level = SEVERITY_LABELS[severity] ?? severity
    return `已登记 ${label} #${issue.id}（优先级${level}）：${issue.title}`
  }

  // ── M1：只读分析流水线 ─────────────────────────────────────────
  /** 流水线本地根目录：缓存仓库 + 每个问题的只读工作区。 */
  function autofixRoot() {
    const home = str(globalThis.process?.env?.DSH_HOME) || join(homedir(), '.dsh')
    return join(home, 'qq-bot', 'autofix')
  }

  /**
   * 把仓库地址压成安全的目录名。
   * @param {string} url 仓库地址。
   * @returns {string}
   */
  function repoSlug(url) {
    const slug = str(url)
      .replace(/\.git$/i, '')
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(-80)
    return slug.length > 0 ? slug : 'repo'
  }

  /**
   * 执行一条 git 命令：不经过 shell，环境与「测试连接」一致（同一套 ssh 处理）。
   * @param {string[]} args git 参数。
   * @param {string} cwd 工作目录。
   * @returns {Promise<string>}
   */
  async function runGit(args, cwd) {
    const env = await probeEnv(config.autoFix.repoUrl)
    return new Promise((resolve, reject) => {
      execFile('git', args, {
        cwd,
        timeout: 180_000,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
        encoding: 'buffer',
        env,
      }, (error, stdout, stderr) => {
        if (error) {
          const detail = decodeOutput(stderr).trim().slice(0, 500) || error.message
          reject(new Error(`git ${args[0]} 失败：${detail}`))
          return
        }
        resolve(decodeOutput(stdout))
      })
    })
  }

  /**
   * 同步缓存仓库：不存在就浅检出克隆，存在就 fetch 更新。
   * @returns {Promise<string>} 缓存仓库目录。
   */
  async function syncRepoCache() {
    const dir = join(autofixRoot(), 'repos', repoSlug(config.autoFix.repoUrl))
    // 普通克隆的 HEAD 在 <dir>/.git/HEAD，不在 <dir>/HEAD；用 .git 判断是否已克隆。
    if (existsSync(join(dir, '.git'))) {
      await runGit(['fetch', '--tags', '--force', '--prune', 'origin'], dir)
      return dir
    }
    mkdirSync(dirname(dir), { recursive: true })
    await runGit(['clone', '--no-checkout', '--', config.autoFix.repoUrl, dir], dirname(dir))
    return dir
  }

  /**
   * 解析基线分支名：配置为空时读 origin/HEAD。
   * @param {string} dir 缓存仓库目录。
   * @returns {Promise<string>}
   */
  async function resolveBaseBranch(dir) {
    if (config.autoFix.baseBranch.length > 0) return config.autoFix.baseBranch
    try {
      const name = (await runGit(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], dir)).trim()
      return name.replace(/^origin\//, '') || 'main'
    } catch {
      return 'main'
    }
  }

  /**
   * 按配置解析「代码来源版本」。
   *
   * latest-tag / tag-pattern 只接受**已合并进基线分支**的 tag（`git tag --merged`），
   * 这正是「已部署版本」应有的语义；latest-commit 取基线分支的最新提交。
   * @param {string} dir 缓存仓库目录。
   * @param {string} base 基线分支。
   * @returns {Promise<{ kind: string, ref: string } | undefined>}
   */
  async function resolveDeployVersion(dir, base) {
    if (config.autoFix.deployRef === 'latest-commit') {
      const sha = (await runGit(['rev-parse', `origin/${base}`], dir)).trim()
      return sha.length > 0 ? { kind: 'commit', ref: sha } : undefined
    }
    const names = (await runGit(['tag', '--merged', `origin/${base}`, '--list'], dir))
      .split('\n')
      .map((name) => name.trim())
      .filter(Boolean)
    let candidates = names
    if (config.autoFix.deployRef === 'tag-pattern') {
      let matcher
      try {
        matcher = new RegExp(config.autoFix.tagPattern)
      } catch {
        throw new Error(`tag 正则无法编译：${config.autoFix.tagPattern}`)
      }
      candidates = names.filter((name) => matcher.test(name))
    }
    if (candidates.length === 0) return undefined
    candidates.sort(compareTags)
    return { kind: 'tag', ref: candidates[candidates.length - 1] }
  }

  /**
   * 为一条问题准备（或复用）只读工作区。
   * @param {string} dir 缓存仓库目录。
   * @param {number} issueId 问题编号。
   * @param {string} ref 版本（tag 或提交）。
   * @returns {Promise<string>} 工作区路径。
   */
  async function prepareWorktree(dir, issueId, ref) {
    const root = join(autofixRoot(), 'worktrees', repoSlug(config.autoFix.repoUrl))
    const path = join(root, `issue-${issueId}`)
    if (existsSync(join(path, '.git'))) return path
    mkdirSync(root, { recursive: true })
    await runGit(['worktree', 'add', '--detach', path, ref], dir)
    return path
  }

  /**
   * 拼出分析会话的任务说明。
   * @param {object} issue 问题记录。
   * @param {string} ref 版本。
   * @param {string} worktree 工作区路径。
   * @returns {string}
   */
  function analysisBrief(issue, ref, worktree) {
    const label = KIND_LABELS[issue.kind] ?? issue.kind
    const severity = issue.severity ? `（优先级 ${SEVERITY_LABELS[issue.severity] ?? issue.severity}）` : ''
    return [
      '你是「问题分析会话」：分析一条已登记的问题，**只读，不改代码**。',
      '',
      `## 问题 #${issue.id}`,
      `- 类型：${label}${severity}`,
      `- 标题：${issue.title}`,
      issue.summary ? `- 摘要：${issue.summary}` : '',
      issue.reporter ? `- 报告人：${issue.reporter}` : '',
      issue.sourceText ? `- 原始消息：${String(issue.sourceText).slice(0, 1500)}` : '',
      issue.quote?.text ? `- 引用消息：${String(issue.quote.text).slice(0, 600)}` : '',
      issue.media?.length ? `- 截图：${issue.media.length} 张（可在问题面板查看）` : '',
      '',
      '## 代码',
      `- 仓库：${config.autoFix.repoUrl}`,
      `- 版本：${ref}（策略 ${config.autoFix.deployRef}）`,
      `- 工作区：${worktree}（该版本的干净检出，你的工作目录就是它）`,
      config.autoFix.testCommand ? `- 测试命令：${config.autoFix.testCommand}` : '',
      '',
      '## 要求',
      '1. 严格只读：不要修改、新建、删除任何文件，不要执行 git commit / push / checkout。',
      '2. 定位可疑代码：给出文件路径与行号，说明它为什么会引发这个问题。',
      '3. 给出根因假设并标注置信度（高/中/低），以及你排除掉的可能。',
      '4. 给出复现步骤（能跑测试的话说明怎么验证）。',
      '5. 给出修复方向与风险：改哪里、可能影响什么。',
      '',
      `完成后必须调用工具 qq_issue_pipeline（action=report，id=${issue.id}）把结论写回问题面板；`,
      '若无法分析（例如代码里找不到相关实现），改用 action=fail 并写明原因。',
    ].join('\n')
  }

  /**
   * 取会话里最后一条助手文本（兜底用：模型没调工具时至少把结论捞出来）。
   * @param {object | undefined} session 会话对象。
   * @returns {string}
   */
  function lastAssistantText(session) {
    if (!session || typeof session.deriveMessages !== 'function') return ''
    try {
      const messages = session.deriveMessages()
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index]
        if (message?.role !== 'assistant') continue
        const text = (message.content ?? [])
          .filter((block) => block?.type === 'text')
          .map((block) => block.text)
          .join('\n')
          .trim()
        if (text.length > 0) return text
      }
    } catch (error) {
      log(ctx, 'warn', `读取会话结论失败：${error instanceof Error ? error.message : String(error)}`)
    }
    return ''
  }

  /**
   * 会话结束时兜底回写：如果 agent 没有调用 qq_issue_pipeline，就把它最后一段回复当作结论。
   * @param {number} issueId 问题编号。
   * @param {object | undefined} agent 会话 agent。
   */
  function watchAnalysisSession(issueId, agent) {
    if (!agent || typeof agent.whenIdle !== 'function') return
    const finish = () => {
      const current = loadBoard().issues.find((entry) => entry.id === issueId)
      // 工具已经回写过就不覆盖。
      if (!current || current.pipeline?.status !== 'analyzing') return
      const text = lastAssistantText(agent.session)
      const analyzed = text.length > 0
      patchIssue(issueId, {
        pipeline: {
          ...(current.pipeline ?? {}),
          status: analyzed ? 'analyzed' : 'failed',
          summary: text.slice(0, 6000),
          ...(analyzed ? {} : { error: '分析会话结束但没有产出文本' }),
          finishedAt: Date.now(),
        },
        ...(analyzed && current.status === 'open' ? { status: 'doing' } : {}),
      })
      log(ctx, 'info', `问题 #${issueId} 分析会话结束，已从会话记录回写结论`)
    }
    agent.whenIdle().then(finish, (error) => {
      log(ctx, 'warn', `等待分析会话结束失败：${error instanceof Error ? error.message : String(error)}`)
      finish()
    })
  }

  /**
   * 创建分析会话并把任务投递给它。
   * @param {object} issue 问题记录。
   * @param {string} worktree 工作区路径。
   * @param {string} ref 版本。
   * @returns {Promise<string>} 会话 id。
   */
  async function spawnAnalysisSession(issue, worktree, ref) {
    const controller = typeof ctx.get === 'function' ? ctx.get('sessionController') : undefined
    if (!controller || typeof controller.create !== 'function' || typeof controller.prompt !== 'function') {
      throw new Error('当前环境没有 sessionController，无法创建分析会话')
    }
    const created = await controller.create({ cwd: worktree })
    const sessionId = created?.sessionId
    if (!sessionId) throw new Error('创建分析会话失败：没有返回 sessionId')
    // 让会话出现在左侧工作区列表里；失败不影响分析本身。
    try {
      const registry = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined
      let workspace = await registry?.resolveByPath?.(worktree)
      if (!workspace && typeof registry?.create === 'function') {
        workspace = await registry.create(worktree, `问题 #${issue.id} 分析`)
      }
      await workspace?.attachSession?.(sessionId)
    } catch (error) {
      log(ctx, 'warn', `分析会话未挂到工作区：${error instanceof Error ? error.message : String(error)}`)
    }
    // 解析 agent：命名 + 结束时兜底回写。
    let agent
    try {
      const resolved = await controller.resolveAgent(sessionId)
      agent = resolved?.agent
      const titles = typeof ctx.get === 'function' ? ctx.get('sessionTitle') : undefined
      if (agent?.session && typeof titles?.rename === 'function') {
        titles.rename(agent.session, `[#${issue.id}] ${issue.title}`.slice(0, 80))
      }
    } catch (error) {
      log(ctx, 'warn', `分析会话初始化失败：${error instanceof Error ? error.message : String(error)}`)
    }
    // prompt 是 Remote 方法，签名要求一个 AbortSignal（内部会 throwIfAborted）。
    // 投递本身是瞬时的，用不中止的信号即可。
    await controller.prompt({
      requestId: randomUUID(),
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: analysisBrief(issue, ref, worktree) }],
    }, new AbortController().signal)
    watchAnalysisSession(issue.id, agent)
    return sessionId
  }

  /**
   * 为一条问题启动只读分析：同步仓库 → 解析版本 → 切工作区 → 建会话 → 投递任务。
   * @param {number} id 问题编号。
   * @returns {Promise<object>} 结果。
   */
  async function startAnalysis(id) {
    if (!config.autoFix.enabled) return { ok: false, message: '自动修复流水线未启用：请先在设置里打开 autoFix.enabled' }
    if (config.autoFix.repoUrl.length === 0) return { ok: false, message: '未配置仓库地址（autoFix.repoUrl）' }
    const issue = loadBoard().issues.find((entry) => entry.id === id)
    if (!issue) return { ok: false, message: `没有问题 #${id}` }
    if (issue.pipeline?.fixBranch) {
      return { ok: false, message: `问题 #${id} 已有修复分支（${issue.pipeline.fixBranch}），不能重新分析` }
    }
    if (issue.pipeline?.status === 'analyzing' || issue.pipeline?.status === 'preparing') {
      return { ok: false, message: `问题 #${id} 正在处理中（${issue.pipeline.status}）` }
    }
    patchIssue(id, { pipeline: { status: 'preparing', startedAt: Date.now() } })
    try {
      const dir = await syncRepoCache()
      const base = await resolveBaseBranch(dir)
      const version = await resolveDeployVersion(dir, base)
      if (!version) {
        throw new Error(`无法解析版本（deployRef=${config.autoFix.deployRef}）：仓库在该分支上没有可用 tag，或正则不匹配`)
      }
      const baseSha = (await runGit(['rev-parse', `${version.ref}^{commit}`], dir)).trim()
      const worktree = await prepareWorktree(dir, id, version.ref)
      const sessionId = await spawnAnalysisSession(issue, worktree, version.ref)
      const shortRef = version.kind === 'commit' ? version.ref.slice(0, 8) : version.ref
      patchIssue(id, {
        pipeline: {
          status: 'analyzing',
          baseBranch: base,
          refKind: version.kind,
          ref: shortRef,
          baseSha,
          worktree,
          sessionId,
          startedAt: Date.now(),
        },
      })
      log(ctx, 'info', `问题 #${id} 已开始分析：版本 ${shortRef}，会话 ${sessionId}`)
      return { ok: true, sessionId, ref: shortRef, worktree, baseBranch: base }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      patchIssue(id, { pipeline: { status: 'failed', error: message, finishedAt: Date.now() } })
      log(ctx, 'error', `问题 #${id} 分析启动失败：${message}`)
      return { ok: false, message }
    }
  }

  /**
   * 自动分析队列：新登记的问题按 autoFix.autoAnalyze 规则自动开始只读分析。
   * 并发由 autoFix.maxConcurrent 限制（默认 1）；不阻塞给群里的回复。
   */
  const analysisQueue = []
  let activeAnalyses = 0

  /**
   * 判断这条问题是否满足自动分析规则并排队。
   * @param {object} issue 刚登记的问题。
   */
  function enqueueAutoAnalysis(issue) {
    if (!config.autoFix.enabled || config.autoFix.repoUrl.length === 0) return
    const rule = config.autoFix.autoAnalyze
    if (rule === 'off') return
    if (rule === 'high-bug' && !(issue.kind === 'bug' && issue.severity === 'high')) return
    if (rule !== 'all' && rule !== 'high-bug') return
    analysisQueue.push(issue.id)
    log(ctx, 'info', `问题 #${issue.id} 已加入自动分析队列（规则 ${rule}）`)
    void pumpAnalysisQueue()
  }

  /** 等待一条问题的分析阶段结束（状态离开 preparing/analyzing），用于释放并发槽。 */
  async function waitForAnalysisEnd(id) {
    const deadline = Date.now() + 30 * 60_000
    while (Date.now() < deadline) {
      const issue = loadBoard().issues.find((entry) => entry.id === id)
      const status = issue?.pipeline?.status
      if (status !== 'preparing' && status !== 'analyzing') return
      await new Promise((resolve) => setTimeout(resolve, 5_000))
    }
  }

  /** 按并发上限逐个启动自动分析。 */
  async function pumpAnalysisQueue() {
    if (activeAnalyses >= Math.max(1, config.autoFix.maxConcurrent)) return
    const id = analysisQueue.shift()
    if (id === undefined) return
    activeAnalyses += 1
    try {
      const result = await startAnalysis(id)
      if (!result.ok) log(ctx, 'warn', `问题 #${id} 自动分析未启动：${result.message}`)
      else await waitForAnalysisEnd(id)
    } catch (error) {
      log(ctx, 'error', `问题 #${id} 自动分析失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      activeAnalyses -= 1
      void pumpAnalysisQueue()
    }
  }

  // ── M2：代码修复 · M3：推送分支并生成 PR 比较链接 ───────────────

  /**
   * 从仓库地址里取出 owner / repo / host。
   * @param {string} url git 地址（git@host:owner/repo 或 https://host/owner/repo）。
   * @returns {{ host: string, owner: string, repo: string } | undefined}
   */
  function repoCoordinates(url) {
    let host = ''
    let path = ''
    const ssh = /^git@([^:]+):(.+)$/.exec(str(url).trim())
    if (ssh) {
      host = ssh[1]
      path = ssh[2]
    } else {
      try {
        const parsed = new URL(str(url).trim())
        host = parsed.hostname
        path = parsed.pathname.replace(/^\//, '')
      } catch {
        return undefined
      }
    }
    path = path.replace(/\.git$/i, '').replace(/\/+$/, '')
    const parts = path.split('/').filter(Boolean)
    if (host.length === 0 || parts.length < 2) return undefined
    return { host, owner: parts[0], repo: parts[1] }
  }

  /**
   * 生成 GitHub 的 compare 链接（PR 通道 C：推送分支后由人点开创建 PR）。
   * @param {string} url 仓库地址。
   * @param {string} base 基线分支。
   * @param {string} branch 修复分支。
   * @returns {string | undefined}
   */
  function compareUrl(url, base, branch) {
    const parts = repoCoordinates(url)
    if (!parts) return undefined
    const encodeBranch = (name) => name.split('/').map(encodeURIComponent).join('/')
    return `https://${parts.host}/${parts.owner}/${parts.repo}/compare/${encodeBranch(base)}...${encodeBranch(branch)}?expand=1`
  }

  /**
   * 修复会话的任务说明。
   * @param {object} issue 问题记录。
   * @param {string} worktree 工作区路径。
   * @param {string} branch 修复分支名。
   * @param {string} ref 基准版本。
   * @param {object} analysis 分析阶段的 pipeline。
   * @returns {string}
   */
  function fixBrief(issue, worktree, branch, ref, analysis) {
    const label = KIND_LABELS[issue.kind] ?? issue.kind
    const analysisText = analysis?.summary || analysis?.error || ''
    return [
      '你是「代码修复会话」：在给定工作区里实现一条问题记录的修复或改进。',
      '',
      `## 问题 #${issue.id}`,
      `- 类型：${label}`,
      `- 标题：${issue.title}`,
      issue.summary ? `- 摘要：${issue.summary}` : '',
      issue.sourceText ? `- 原始消息：${String(issue.sourceText).slice(0, 1500)}` : '',
      '',
      '## 上一阶段的只读分析结论',
      analysisText ? String(analysisText).slice(0, 4000) : '（没有分析结论，请自行定位）',
      '',
      '## 工作区与分支',
      `- 工作区：${worktree}（你的工作目录）`,
      `- 分支：${branch}（基于 ${ref}）`,
      config.autoFix.testCommand ? `- 测试命令：${config.autoFix.testCommand}` : '',
      '',
      '## 要求',
      '1. 只修改这个工作区里的文件；不要改 .github、CI 配置、依赖锁文件或任何密钥。',
      '2. 不要执行 git commit / push / merge / reset / checkout 等会改写历史或切换分支的命令；提交由插件负责。',
      '3. 先复现或确认问题（bug 给出最小复现；优化说明改动前后的差异），再动手。',
      '4. 实现修复；有测试或检查命令就跑，并贴出结果。',
      '5. 结束时说明：改了哪些文件、怎么验证的、还有什么风险或未验证项。',
      '6. 如果发现无法在当前仓库内处理，不要勉强修改，直接说明原因。',
    ].join('\n')
  }

  /**
   * 会话结束时收尾：检查改动 → 提交 → 推送 → 生成 compare 链接。
   * @param {number} issueId 问题编号。
   * @param {object | undefined} agent 修复会话的 agent。
   * @param {string} worktree 工作区路径。
   * @param {string} branch 分支名。
   * @param {string} baseSha 基准提交。
   */
  function watchFixSession(issueId, agent, worktree, branch, baseSha) {
    if (!agent || typeof agent.whenIdle !== 'function') return
    const finish = async () => {
      const currentIssue = loadBoard().issues.find((entry) => entry.id === issueId)
      const current = currentIssue?.pipeline
      if (!current || current.status !== 'fixing') return
      const summary = lastAssistantText(agent.session).slice(0, 6000)
      try {
        let head = (await runGit(['rev-parse', 'HEAD'], worktree)).trim()
        const statusOut = (await runGit(['status', '--porcelain'], worktree)).trim()
        if (statusOut.length > 0) {
          await runGit(['add', '-A'], worktree)
          await runGit([
            '-c', 'user.name=qq-bot',
            '-c', 'user.email=qq-bot@localhost',
            'commit', '-m', `fix(#${issueId}): ${currentIssue.title}`.slice(0, 120),
          ], worktree)
          head = (await runGit(['rev-parse', 'HEAD'], worktree)).trim()
        }
        const files = (await runGit(['diff', '--name-only', `${baseSha}..HEAD`], worktree))
          .split('\n').map((line) => line.trim()).filter(Boolean)
        if (files.length === 0 || head === baseSha) {
          patchIssue(issueId, {
            pipeline: {
              ...current,
              status: 'fix_failed',
              fixSummary: summary,
              error: '修复会话结束但没有产生代码改动',
              fixFinishedAt: Date.now(),
            },
          })
          log(ctx, 'warn', `问题 #${issueId} 修复会话结束但没有改动`)
          return
        }
        patchIssue(issueId, {
          pipeline: {
            ...current,
            status: 'fixed',
            fixBranch: branch,
            fixCommit: head,
            fixCommitShort: head.slice(0, 8),
            fixFiles: files,
            fixSummary: summary,
            fixFinishedAt: Date.now(),
            error: undefined,
          },
        })
        log(ctx, 'info', `问题 #${issueId} 修复完成：${files.length} 个文件，提交 ${head.slice(0, 8)}`)
        await publishFix(issueId)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        patchIssue(issueId, {
          pipeline: {
            ...current,
            status: 'fix_failed',
            fixSummary: summary,
            error: message,
            fixFinishedAt: Date.now(),
          },
        })
        log(ctx, 'error', `问题 #${issueId} 修复收尾失败：${message}`)
      }
    }
    agent.whenIdle().then(finish, (error) => {
      log(ctx, 'warn', `等待修复会话结束失败：${error instanceof Error ? error.message : String(error)}`)
      finish()
    })
  }

  /**
   * 创建修复会话并投递任务。
   * @param {object} issue 问题记录。
   * @param {string} worktree 工作区路径。
   * @param {string} branch 分支名。
   * @param {string} ref 基准版本。
   * @param {object} analysis 分析阶段的 pipeline。
   * @param {string} baseSha 基准提交。
   * @returns {Promise<string>} 会话 id。
   */
  async function spawnFixSession(issue, worktree, branch, ref, analysis, baseSha) {
    const controller = typeof ctx.get === 'function' ? ctx.get('sessionController') : undefined
    if (!controller || typeof controller.create !== 'function' || typeof controller.prompt !== 'function') {
      throw new Error('当前环境没有 sessionController，无法创建修复会话')
    }
    const created = await controller.create({ cwd: worktree })
    const sessionId = created?.sessionId
    if (!sessionId) throw new Error('创建修复会话失败：没有返回 sessionId')
    let agent
    try {
      const resolved = await controller.resolveAgent(sessionId)
      agent = resolved?.agent
      const titles = typeof ctx.get === 'function' ? ctx.get('sessionTitle') : undefined
      if (agent?.session && typeof titles?.rename === 'function') {
        titles.rename(agent.session, `[#${issue.id}] 修复: ${issue.title}`.slice(0, 80))
      }
    } catch (error) {
      log(ctx, 'warn', `修复会话初始化失败：${error instanceof Error ? error.message : String(error)}`)
    }
    await controller.prompt({
      requestId: randomUUID(),
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: fixBrief(issue, worktree, branch, ref, analysis) }],
    }, new AbortController().signal)
    watchFixSession(issue.id, agent, worktree, branch, baseSha)
    return sessionId
  }

  /**
   * 取 GitHub token：环境变量 > .env > Git Credential Manager。
   * @returns {Promise<string>}
   */
  async function resolveGithubToken() {
    const env = globalThis.process?.env ?? {}
    const fromEnv = str(env.GITHUB_TOKEN) || str(env.GH_TOKEN)
    if (fromEnv.length > 0) return fromEnv
    const dotenv = readDotEnv()
    const fromFile = str(dotenv.values.GITHUB_TOKEN) || str(dotenv.values.GH_TOKEN)
    if (fromFile.length > 0) return fromFile
    return gitCredentialToken('github.com')
  }

  /**
   * 用 GitHub REST API 创建 draft PR。
   * @param {object} issue 问题记录。
   * @param {object} pipeline 流水线状态。
   * @param {string} token GitHub token。
   * @returns {Promise<{ url: string, number: number }>}
   */
  async function createPullRequest(issue, pipeline, token) {
    const parts = repoCoordinates(config.autoFix.repoUrl)
    if (!parts || parts.host !== 'github.com') {
      throw new Error('只有 github.com 的仓库支持自动创建 PR')
    }
    const base = pipeline.baseBranch || config.autoFix.baseBranch || 'main'
    const title = `${issue.kind === 'bug' ? 'fix' : 'feat'}(#${issue.id}): ${issue.title}`.slice(0, 120)
    const body = [
      `由自动修复流水线生成（问题 #${issue.id}）。`,
      '',
      '## 问题',
      issue.summary || issue.title,
      issue.sourceText ? `\n原始消息：${String(issue.sourceText).slice(0, 600)}` : '',
      '',
      '## 分析结论',
      String(pipeline.summary ?? '').slice(0, 1500),
      '',
      '## 修复说明',
      String(pipeline.fixSummary ?? '').slice(0, 2000),
      '',
      `改动文件：${Array.isArray(pipeline.fixFiles) && pipeline.fixFiles.length > 0 ? pipeline.fixFiles.join('、') : '（见 diff）'}`,
      `提交：${pipeline.fixCommit ?? ''}`,
    ].join('\n')
    const headers = {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'content-type': 'application/json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'dsh-qq-bot',
    }
    const response = await fetch(`https://api.github.com/repos/${parts.owner}/${parts.repo}/pulls`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title, head: pipeline.fixBranch, base, body, draft: true }),
    })
    const text = await response.text()
    let data = {}
    try { data = JSON.parse(text) } catch { data = {} }
    if (response.ok && data?.html_url) {
      return { url: data.html_url, number: data.number }
    }
    const detail = String(data?.message ?? text).slice(0, 300)
    // 同一 head 分支已经存在 PR 时复用。
    if (response.status === 422 && /already exists/i.test(detail)) {
      const existing = await fetch(
        `https://api.github.com/repos/${parts.owner}/${parts.repo}/pulls?head=${encodeURIComponent(`${parts.owner}:${pipeline.fixBranch}`)}&state=open`,
        { headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'dsh-qq-bot' } },
      )
      const listText = await existing.text()
      let list = []
      try { list = JSON.parse(listText) } catch { list = [] }
      if (existing.ok && Array.isArray(list) && list.length > 0 && list[0]?.html_url) {
        return { url: list[0].html_url, number: list[0].number }
      }
    }
    throw new Error(`GitHub API ${response.status}：${detail}`)
  }

  /**
   * 推送修复分支到远端，并按 prMode 生成 compare 链接或自动创建 PR。
   * @param {number} issueId 问题编号。
   * @returns {Promise<object>} 结果。
   */
  async function publishFix(issueId) {
    const issue = loadBoard().issues.find((entry) => entry.id === issueId)
    const pipeline = issue?.pipeline
    if (!pipeline?.fixBranch || !pipeline?.fixCommit) {
      return { ok: false, message: '还没有可推送的修复提交' }
    }
    if (pipeline.prNumber && pipeline.prUrl) {
      return { ok: true, prUrl: pipeline.prUrl, branch: pipeline.fixBranch, number: pipeline.prNumber }
    }
    // 非 api 模式下已经生成过 compare 链接就直接返回；api 模式下允许把 compare 链接补成真正的 PR。
    if (pipeline.status === 'pr_ready' && pipeline.prUrl && config.autoFix.prMode !== 'api') {
      return { ok: true, prUrl: pipeline.prUrl, branch: pipeline.fixBranch }
    }
    const worktree = pipeline.worktree
    if (!worktree || !existsSync(worktree)) {
      return { ok: false, message: '修复工作区不存在' }
    }
    try {
      await runGit(['push', config.autoFix.repoUrl, `HEAD:refs/heads/${pipeline.fixBranch}`], worktree)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      patchIssue(issueId, {
        pipeline: { ...pipeline, status: 'fixed', error: `推送失败：${message}`, fixFinishedAt: Date.now() },
      })
      return { ok: false, message: `推送失败：${message}` }
    }
    const base = pipeline.baseBranch || config.autoFix.baseBranch || 'main'
    const compare = compareUrl(config.autoFix.repoUrl, base, pipeline.fixBranch)
    if (config.autoFix.prMode === 'api') {
      try {
        const token = await resolveGithubToken()
        if (token.length === 0) {
          throw new Error('没有可用的 GitHub 凭据：请设置 GITHUB_TOKEN，或在 Git Credential Manager 中登录 github.com')
        }
        const created = await createPullRequest(issue, { ...pipeline, baseBranch: base }, token)
        patchIssue(issueId, {
          pipeline: {
            ...pipeline,
            status: 'pr_ready',
            prUrl: created.url,
            prNumber: created.number,
            error: undefined,
            publishedAt: Date.now(),
          },
          ...(issue.status === 'done' ? {} : { status: 'review' }),
        })
        log(ctx, 'info', `问题 #${issueId} 已自动创建 PR #${created.number}：${created.url}`)
        return { ok: true, prUrl: created.url, branch: pipeline.fixBranch, number: created.number }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        patchIssue(issueId, {
          pipeline: {
            ...pipeline,
            status: 'fixed',
            prUrl: compare,
            error: `自动创建 PR 失败：${message}`,
            fixFinishedAt: Date.now(),
          },
        })
        log(ctx, 'warn', `问题 #${issueId} 自动创建 PR 失败：${message}`)
        return { ok: false, message: `自动创建 PR 失败：${message}` }
      }
    }
    patchIssue(issueId, {
      pipeline: { ...pipeline, status: 'pr_ready', prUrl: compare, error: undefined, publishedAt: Date.now() },
    })
    log(ctx, 'info', `问题 #${issueId} 已推送分支 ${pipeline.fixBranch}：${compare ?? '(无链接)'}`)
    return { ok: true, prUrl: compare, branch: pipeline.fixBranch }
  }

  /**
   * 为一条问题启动修复：建/切修复分支 → 起修复会话（改动由插件提交并推送）。
   * @param {number} id 问题编号。
   * @returns {Promise<object>} 结果。
   */
  async function startFix(id) {
    if (!config.autoFix.enabled) return { ok: false, message: '自动修复流水线未启用：请先在设置里打开 autoFix.enabled' }
    if (config.autoFix.repoUrl.length === 0) return { ok: false, message: '未配置仓库地址（autoFix.repoUrl）' }
    const issue = loadBoard().issues.find((entry) => entry.id === id)
    if (!issue) return { ok: false, message: `没有问题 #${id}` }
    const pipeline = issue.pipeline
    if (!pipeline || !pipeline.worktree) {
      return { ok: false, message: `问题 #${id} 还没有分析结果，请先分析` }
    }
    if (!['analyzed', 'fix_failed'].includes(pipeline.status)) {
      const label = { fixing: '正在修复中', fixed: '已修复但尚未推送', pr_ready: '已生成 PR 链接', failed: '分析失败', analyzing: '正在分析', preparing: '正在准备' }[pipeline.status] ?? pipeline.status
      return { ok: false, message: `问题 #${id} 当前是「${label}」，不能开始修复` }
    }
    try {
      const worktree = pipeline.worktree
      const branch = `fix/issue-${id}`
      let baseSha = pipeline.baseSha
      if (!baseSha) baseSha = (await runGit(['rev-parse', `${pipeline.ref}^{commit}`], worktree)).trim()
      const dirty = (await runGit(['status', '--porcelain'], worktree)).trim()
      if (dirty.length > 0) throw new Error('工作区有未提交的改动，无法开始修复')
      const current = (await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], worktree)).trim()
      let branchExists = false
      try {
        await runGit(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], worktree)
        branchExists = true
      } catch {
        branchExists = false
      }
      if (current !== branch) {
        if (branchExists) await runGit(['switch', branch], worktree)
        else await runGit(['switch', '-c', branch], worktree)
      }
      const next = {
        ...pipeline,
        status: 'fixing',
        fixBranch: branch,
        fixStartedAt: Date.now(),
        baseSha,
        error: undefined,
      }
      patchIssue(id, { pipeline: next })
      const sessionId = await spawnFixSession(issue, worktree, branch, pipeline.ref, pipeline, baseSha)
      const latest = loadBoard().issues.find((entry) => entry.id === id)
      patchIssue(id, { pipeline: { ...(latest?.pipeline ?? next), fixSessionId: sessionId } })
      log(ctx, 'info', `问题 #${id} 已开始修复：分支 ${branch}，会话 ${sessionId}`)
      return { ok: true, sessionId, branch }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      patchIssue(id, {
        pipeline: { ...pipeline, status: 'fix_failed', error: message, fixFinishedAt: Date.now() },
      })
      log(ctx, 'error', `问题 #${id} 修复启动失败：${message}`)
      return { ok: false, message }
    }
  }

  // 面板数据接口：客户端面板直接读这个只读 JSON。
  // 用 inject 等待 webServer 就绪：插件可能先于 webServer 启动，直接 ctx.get 会拿到 undefined，
  // 那样所有路由都不会注册（面板表现为 HTTP 404）。
  const registerWebRoutes = (webCtx) => {
    const webServer = webCtx?.webServer ?? (typeof webCtx?.get === 'function' ? webCtx.get('webServer') : undefined)
    if (!webServer || typeof webServer.register !== 'function') return
    webCtx.effect(() => webServer.register({
      kind: 'exact',
      path: config.issueRoute,
      resource: async () => new Response(JSON.stringify({
        ...loadBoard(),
        storePath: issueStorePath(),
        // 面板据此决定是否显示「分析」按钮。
        autofix: {
          enabled: config.autoFix.enabled,
          ready: config.autoFix.enabled && config.autoFix.repoUrl.length > 0,
        },
      }), {
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        },
      }),
    }))
    // 面板里的图片证据：只读静态文件，带路径穿越保护。
    webCtx.effect(() => webServer.register({
      kind: 'prefix',
      path: '/qq-bot/media',
      resource: async (request) => {
        const pathname = new URL(request.url).pathname
        const relative = decodeURIComponent(pathname.slice('/qq-bot/media/'.length))
        const root = mediaRoot()
        const target = join(root, relative)
        if (!target.startsWith(root)) return new Response('forbidden', { status: 403 })
        try {
          const bytes = readFileSync(target)
          return new Response(bytes, {
            headers: {
              'content-type': contentTypeOf(target),
              'cache-control': 'private, max-age=86400',
            },
          })
        } catch {
          return new Response('not found', { status: 404 })
        }
      },
    }))
    // 设置页的「测试连接」：只读探测仓库可达性、基线分支与 tag，不落盘。
    // 用 handler 而不是 resource：resource 只应答 GET/HEAD，POST 会被 405 拦掉。
    webCtx.effect(() => webServer.register({
      kind: 'exact',
      path: '/qq-bot/autofix/check',
      handler: async (req, res) => {
        const send = (status, payload) => {
          res.writeHead(status, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          })
          res.end(JSON.stringify(payload))
        }
        if (req.method !== 'POST') {
          send(405, { ok: false, message: '只接受 POST' })
          return
        }
        let body = {}
        try {
          const chunks = []
          for await (const chunk of req) chunks.push(chunk)
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch {
          body = {}
        }
        try {
          send(200, await probeRemoteRepo(
            body?.repoUrl ?? config.autoFix.repoUrl,
            body?.baseBranch ?? config.autoFix.baseBranch,
            {
              deployRef: body?.deployRef ?? config.autoFix.deployRef,
              tagPattern: body?.tagPattern ?? config.autoFix.tagPattern,
            },
          ))
        } catch (error) {
          send(500, { ok: false, message: error instanceof Error ? error.message : String(error) })
        }
      },
    }))
    // M1：为一条问题启动只读分析（同步仓库 → 解析版本 → 切工作区 → 建会话）。
    webCtx.effect(() => webServer.register({
      kind: 'exact',
      path: '/qq-bot/analyze',
      handler: async (req, res) => {
        const send = (status, payload) => {
          res.writeHead(status, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          })
          res.end(JSON.stringify(payload))
        }
        if (req.method !== 'POST') {
          send(405, { ok: false, message: '只接受 POST' })
          return
        }
        let body = {}
        try {
          const chunks = []
          for await (const chunk of req) chunks.push(chunk)
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch {
          body = {}
        }
        const id = Number(body?.id)
        if (!Number.isInteger(id) || id <= 0) {
          send(400, { ok: false, message: '缺少有效的问题编号 id' })
          return
        }
        try {
          const result = await startAnalysis(id)
          send(result.ok ? 200 : 400, result)
        } catch (error) {
          send(500, { ok: false, message: error instanceof Error ? error.message : String(error) })
        }
      },
    }))
    // M2：为一条问题启动修复（需要先完成分析）。
    webCtx.effect(() => webServer.register({
      kind: 'exact',
      path: '/qq-bot/fix',
      handler: async (req, res) => {
        const send = (status, payload) => {
          res.writeHead(status, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          })
          res.end(JSON.stringify(payload))
        }
        if (req.method !== 'POST') {
          send(405, { ok: false, message: '只接受 POST' })
          return
        }
        let body = {}
        try {
          const chunks = []
          for await (const chunk of req) chunks.push(chunk)
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch {
          body = {}
        }
        const id = Number(body?.id)
        if (!Number.isInteger(id) || id <= 0) {
          send(400, { ok: false, message: '缺少有效的问题编号 id' })
          return
        }
        try {
          const result = await startFix(id)
          send(result.ok ? 200 : 400, result)
        } catch (error) {
          send(500, { ok: false, message: error instanceof Error ? error.message : String(error) })
        }
      },
    }))
    // M3-C：手动重试推送并生成 compare 链接。
    webCtx.effect(() => webServer.register({
      kind: 'exact',
      path: '/qq-bot/publish',
      handler: async (req, res) => {
        const send = (status, payload) => {
          res.writeHead(status, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          })
          res.end(JSON.stringify(payload))
        }
        if (req.method !== 'POST') {
          send(405, { ok: false, message: '只接受 POST' })
          return
        }
        let body = {}
        try {
          const chunks = []
          for await (const chunk of req) chunks.push(chunk)
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch {
          body = {}
        }
        const id = Number(body?.id)
        if (!Number.isInteger(id) || id <= 0) {
          send(400, { ok: false, message: '缺少有效的问题编号 id' })
          return
        }
        try {
          const result = await publishFix(id)
          send(result.ok ? 200 : 400, result)
        } catch (error) {
          send(500, { ok: false, message: error instanceof Error ? error.message : String(error) })
        }
      },
    }))
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], registerWebRoutes)
  } else if (typeof ctx.get === 'function') {
    const webServer = ctx.get('webServer')
    if (webServer) registerWebRoutes({ webServer, effect: (fn) => ctx.effect(fn) })
  }

  // ── 问题状态流转：已分析→处理中；有 PR→待审核；PR 审核通过/已合并→已完成 ──

  /**
   * 读取 GitHub PR 的审核状态。
   * @param {object} issue 问题记录。
   * @param {string} token GitHub token。
   * @returns {Promise<{ approved: boolean, merged: boolean, state?: string } | undefined>}
   */
  async function fetchPrReviewState(issue, token) {
    const parts = repoCoordinates(config.autoFix.repoUrl)
    const number = issue.pipeline?.prNumber
    if (!parts || parts.host !== 'github.com' || !number) return undefined
    const headers = {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'dsh-qq-bot',
    }
    const pullRes = await fetch(`https://api.github.com/repos/${parts.owner}/${parts.repo}/pulls/${number}`, { headers })
    if (!pullRes.ok) return undefined
    const pull = await pullRes.json()
    if (pull?.merged === true) return { approved: true, merged: true, state: 'merged' }
    if (pull?.state === 'closed') return { approved: false, merged: false, state: 'closed' }
    const reviewsRes = await fetch(
      `https://api.github.com/repos/${parts.owner}/${parts.repo}/pulls/${number}/reviews?per_page=100`,
      { headers },
    )
    if (!reviewsRes.ok) return { approved: false, merged: false, state: pull?.state }
    const reviews = await reviewsRes.json()
    const latest = new Map()
    for (const review of Array.isArray(reviews) ? reviews : []) {
      const login = review?.user?.login
      if (!login) continue
      const submitted = String(review?.submitted_at ?? '')
      const previous = latest.get(login)
      if (!previous || submitted >= previous.submitted) {
        latest.set(login, { submitted, state: String(review?.state ?? '').toUpperCase() })
      }
    }
    const states = [...latest.values()].map((entry) => entry.state)
    const approved = states.includes('APPROVED') && !states.includes('CHANGES_REQUESTED')
    return { approved, merged: false, state: pull?.state }
  }

  /** 把流水线状态映射回问题状态（本地幂等，不访问网络）。 */
  function backfillIssueStatuses() {
    const board = loadBoard()
    let changed = false
    for (const issue of board.issues) {
      const pipeline = issue.pipeline
      if (!pipeline) continue
      let next = issue.status
      if (pipeline.prNumber && next !== 'done') next = 'review'
      else if (pipeline.status === 'analyzed' && next === 'open') next = 'doing'
      if (next !== issue.status) {
        issue.status = next
        issue.updatedAt = Date.now()
        changed = true
      }
    }
    if (changed) saveBoard(board)
  }

  /** 轮询待审核 PR 的 review 状态；审核通过或已合并后标记为已完成。 */
  let prPollBusy = false
  async function syncPrStates() {
    if (prPollBusy) return
    const board = loadBoard()
    const pending = board.issues.filter((issue) => issue.pipeline?.prNumber)
    if (pending.length === 0) return
    prPollBusy = true
    try {
      const token = await resolveGithubToken()
      if (token.length === 0) return
      for (const issue of pending) {
        if (issue.status === 'done') continue
        try {
          const state = await fetchPrReviewState(issue, token)
          if (!state) continue
          if (state.approved || state.merged) {
            patchIssue(issue.id, {
              status: 'done',
              pipeline: {
                ...issue.pipeline,
                prState: state.merged ? 'merged' : 'approved',
                prApprovedAt: Date.now(),
              },
            })
            log(ctx, 'info', `问题 #${issue.id} 的 PR 已${state.merged ? '合并' : '审核通过'}，标记为已完成`)
          } else if (issue.status !== 'review') {
            patchIssue(issue.id, { status: 'review' })
          }
        } catch (error) {
          log(ctx, 'warn', `检查 PR 状态失败（问题 #${issue.id}）：${error instanceof Error ? error.message : String(error)}`)
        }
      }
    } finally {
      prPollBusy = false
    }
  }

  backfillIssueStatuses()
  ctx.effect(() => {
    const timer = setInterval(() => { void syncPrStates() }, 60_000)
    if (typeof timer.unref === 'function') timer.unref()
    return () => { clearInterval(timer) }
  })
  void syncPrStates()

  const gateway = new QqGateway({ api, config, ctx, onMessage: handleMessage })

  if (config.enableTools) {
    ctx.tools.register({
      name: 'qq_send',
      description: '向当前对话所在的 QQ 会话主动发送一条文本消息。通常用于在长任务中先回一句进展；本轮结束时助手回复仍会自动发送。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '要发送的文本，超长会按配置自动分段。' },
          conversation: { type: 'string', description: '可选的会话键覆盖，例如 group:<group_openid>；省略时发送到本会话。' },
        },
        required: ['text'],
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean' },
            conversation: { type: 'string' },
            chunks: { type: 'integer' },
            note: { type: 'string' },
          },
          required: ['ok'],
        },
        render(_args, value) {
          return [{
            type: 'text',
            text: value.ok
              ? `已发送 ${value.chunks ?? 1} 段到 ${value.conversation}`
              : `发送失败：${value.note ?? '未知原因'}`,
          }]
        },
      },
      async execute(args, exec) {
        const text = typeof args?.text === 'string' ? args.text : ''
        if (text.trim().length === 0) throw new Error('text 不能为空')
        const conversation = str(args?.conversation) || sessionIndex.get(exec?.agent?.id) || ''
        if (conversation.length === 0) {
          return { ok: false, note: '当前会话没有可用的 QQ 目标，请显式传 conversation' }
        }
        const [kind, target] = conversation.split(':')
        if (!target) return { ok: false, note: `无法解析会话键 ${conversation}` }
        const chunks = splitForQq(text, config.maxReplyChars)
        // 能拿到最近一条入站消息 ID 时按被动回复发，否则是主动消息（受平台配额限制）。
        const msgId = lastInbound.get(conversation)
        const key = msgId ? `${conversation}|${msgId}` : `active:${conversation}`
        let seq = replySeq.get(key) ?? 0
        for (const chunk of chunks) {
          if (seq >= MAX_PASSIVE_REPLIES) {
            return { ok: false, note: `这条消息的被动回复次数已用完（上限 ${MAX_PASSIVE_REPLIES} 次）`, chunks: seq }
          }
          seq += 1
          const payload = { content: chunk, msg_type: 0, msg_seq: seq }
          if (msgId) payload.msg_id = msgId
          if (kind === 'group') await api.sendGroup(target, payload)
          else await api.sendC2C(target, payload)
        }
        replySeq.set(key, seq)
        return { ok: true, conversation, chunks: chunks.length }
      },
    })

    ctx.tools.register({
      name: 'qq_issues',
      description: '读取 QQ 群问题面板里登记的条目，或把某条问题标为处理中/已完成。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'update'],
            description: 'list 为只读查询；update 修改一条问题的状态。',
          },
          id: { type: 'integer', description: 'update 时的目标问题编号。' },
          status: { type: 'string', description: 'update 时的新状态：open（待处理）/ doing（处理中）/ review（待审核）/ done（已完成）。' },
          kind: { type: 'string', description: 'list 时可选的类型过滤：bug / optimization / other。' },
        },
        required: ['action'],
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean' },
            count: { type: 'integer' },
            summary: { type: 'string' },
          },
          required: ['ok'],
        },
        render(_args, value) {
          return [{ type: 'text', text: value.summary ?? '' }]
        },
      },
      async execute(args) {
        if (args?.action === 'update') {
          const id = Number(args?.id)
          const status = str(args?.status)
          if (!Number.isFinite(id) || id <= 0) return { ok: false, count: 0, summary: 'id 必须是正整数' }
          if (!['open', 'doing', 'review', 'done'].includes(status)) return { ok: false, count: 0, summary: 'status 只能是 open / doing / review / done' }
          const issue = updateIssue(id, status)
          if (!issue) return { ok: false, count: 0, summary: `没有编号为 ${id} 的问题` }
          return { ok: true, count: 1, summary: `#${issue.id} 已改为 ${issue.status}：${issue.title}` }
        }
        const board = loadBoard()
        const kind = str(args?.kind)
        const issues = kind ? board.issues.filter((issue) => issue.kind === kind) : board.issues
        if (issues.length === 0) return { ok: true, count: 0, summary: '问题面板里还没有条目' }
        const lines = issues.map((issue) => {
          const label = KIND_LABELS[issue.kind] ?? issue.kind
          return `#${issue.id} [${issue.status}] ${label} · ${issue.title}`
        })
        return { ok: true, count: issues.length, summary: lines.join('\n') }
      },
    })

    ctx.tools.register({
      name: 'qq_issue_pipeline',
      description: '把自动修复流水线的分析结果写回问题面板。问题分析会话结束前必须调用一次。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'integer', description: '问题编号。' },
          action: {
            type: 'string',
            enum: ['report', 'fail'],
            description: 'report=分析完成并提交结论；fail=无法分析。',
          },
          summary: { type: 'string', description: '结论摘要：根因假设、置信度、修复方向。' },
          files: { type: 'array', items: { type: 'string' }, description: '相关文件，可带行号。' },
          steps: { type: 'array', items: { type: 'string' }, description: '复现或验证步骤。' },
          note: { type: 'string', description: 'action=fail 时的失败原因。' },
        },
        required: ['id', 'action'],
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean' },
            summary: { type: 'string' },
          },
          required: ['ok'],
        },
        render(_args, value) {
          return [{ type: 'text', text: value.summary ?? '' }]
        },
      },
      async execute(args) {
        const id = Number(args?.id)
        if (!Number.isFinite(id) || id <= 0) return { ok: false, summary: 'id 必须是正整数' }
        const action = str(args?.action)
        if (action !== 'report' && action !== 'fail') return { ok: false, summary: 'action 只能是 report / fail' }
        const issue = loadBoard().issues.find((entry) => entry.id === id)
        if (!issue) return { ok: false, summary: `没有编号为 ${id} 的问题` }
        const files = Array.isArray(args?.files) ? args.files.map(str).filter(Boolean).slice(0, 50) : []
        const steps = Array.isArray(args?.steps) ? args.steps.map(str).filter(Boolean).slice(0, 30) : []
        const pipeline = {
          ...(issue.pipeline ?? {}),
          status: action === 'report' ? 'analyzed' : 'failed',
          summary: str(args?.summary),
          files,
          steps,
          ...(action === 'fail' ? { error: str(args?.note) || '分析会话报告失败' } : {}),
          finishedAt: Date.now(),
        }
        patchIssue(id, {
          pipeline,
          ...(action === 'report' && issue.status === 'open' ? { status: 'doing' } : {}),
        })
        return {
          ok: true,
          summary: action === 'report'
            ? `已把分析结论写回问题 #${id}（${files.length} 个相关文件）`
            : `已把问题 #${id} 标记为分析失败`,
        }
      },
    })

    ctx.tools.register({
      name: 'qq_autofix',
      description: '触发自动修复流水线：analyze=只读分析一条问题；fix=在修复分支上改代码、提交并推送，返回 PR 创建链接；publish=重试推送修复分支并生成 PR 创建链接。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['analyze', 'fix', 'publish'] },
          id: { type: 'integer', description: '问题编号。' },
        },
        required: ['action', 'id'],
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean' },
            summary: { type: 'string' },
          },
          required: ['ok'],
        },
        render(_args, value) {
          return [{ type: 'text', text: value.summary ?? '' }]
        },
      },
      async execute(args) {
        const id = Number(args?.id)
        if (!Number.isInteger(id) || id <= 0) return { ok: false, summary: 'id 必须是正整数' }
        const action = str(args?.action)
        try {
          if (action === 'analyze') {
            const result = await startAnalysis(id)
            return { ok: result.ok === true, summary: result.ok ? `已启动分析：版本 ${result.ref}，会话 ${result.sessionId}` : String(result.message ?? '分析启动失败') }
          }
          if (action === 'fix') {
            const result = await startFix(id)
            return { ok: result.ok === true, summary: result.ok ? `已启动修复：分支 ${result.branch}，会话 ${result.sessionId}` : String(result.message ?? '修复启动失败') }
          }
          if (action === 'publish') {
            const result = await publishFix(id)
            return { ok: result.ok === true, summary: result.ok ? `已推送分支 ${result.branch}：${result.prUrl ?? '(无链接)'}` : String(result.message ?? '推送失败') }
          }
          return { ok: false, summary: 'action 只能是 analyze / fix / publish' }
        } catch (error) {
          return { ok: false, summary: error instanceof Error ? error.message : String(error) }
        }
      },
    })

    ctx.tools.register({
      name: 'qq_debug_event',
      description: '读取最近一条 QQ 入站事件的原始字段（截断），用于确认图片、引用等字段的实际结构。',
      parameters: { type: 'object', properties: {} },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { text: { type: 'string' } },
          required: ['text'],
        },
        render(_args, value) {
          return [{ type: 'text', text: value.text ?? '' }]
        },
      },
      execute() {
        const event = diagnostics.lastEvent
        return Promise.resolve({
          text: event ? JSON.stringify(event).slice(0, 4000) : '还没有收到任何入站事件',
        })
      },
    })

    ctx.tools.register({
      name: 'qq_bot_status',
      description: '读取 QQ 机器人插件的运行状态：已绑定的会话数、配置是否完整、凭据来自配置文件还是环境变量、当前 Agent 会话上限。',
      parameters: { type: 'object', properties: {} },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            configured: { type: 'boolean' },
            sessions: { type: 'integer' },
            maxSessions: { type: 'integer' },
            conversations: { type: 'string' },
            appIdSource: { type: 'string' },
            secretSource: { type: 'string' },
            appIdHint: { type: 'string' },
            envAvailable: { type: 'boolean' },
            dotenvPath: { type: 'string' },
            dotenvFound: { type: 'boolean' },
            gateway: { type: 'string' },
            bot: { type: 'string' },
            lastError: { type: 'string' },
            lastErrorPhase: { type: 'string' },
            lastErrorAt: { type: 'integer' },
            messagesSeen: { type: 'integer' },
            runsCompleted: { type: 'integer' },
            lastTurnKind: { type: 'string' },
            lastTurnError: { type: 'string' },
            lastAssistantCount: { type: 'integer' },
            model: { type: 'string' },
            lastVerdict: { type: 'string' },
            lastClassifyMs: { type: 'integer' },
          },
          required: ['configured', 'sessions'],
        },
        render(_args, value) {
          const source = `appId 来源=${value.appIdSource ?? '?'}, secret 来源=${value.secretSource ?? '?'}`
          const link = `网关=${value.gateway ?? '?'}${value.bot ? `（${value.bot}）` : ''}`
          const dotenv = `${value.dotenvFound ? '已读取' : '未找到'} ${value.dotenvPath ?? '.env'}`
          const traffic = `收消息 ${value.messagesSeen ?? 0}，完成 ${value.runsCompleted ?? 0}`
            + (value.lastVerdict ? `，上次判定 ${value.lastVerdict}（${value.lastClassifyMs ?? 0}ms）` : '')
          const turn = value.lastTurnKind
            ? `；上轮 turn=${value.lastTurnKind}${value.lastTurnError ? `（${value.lastTurnError}）` : ''}，assistant 事件 ${value.lastAssistantCount ?? 0}`
            : ''
          const failure = value.lastError
            ? `；最近错误（阶段 ${value.lastErrorPhase}）：${value.lastError}`
            : '；最近无错误'
          const model = value.model ? `模型=${value.model}` : '模型=未解析'
          return [{
            type: 'text',
            text: `QQ 机器人：${link}；${value.sessions}/${value.maxSessions} 个会话；${traffic}；${source}；${model}；appId=${value.appIdHint || '未读到'}；.env ${dotenv}${turn}${failure}`,
          }]
        },
      },
      execute() {
        return Promise.resolve({
          configured: config.appId.length > 0 && config.clientSecret.length > 0,
          sessions: sessions.size,
          maxSessions: config.maxSessions,
          conversations: [...sessions.keys()].join(', '),
          appIdSource: config.appIdSource,
          secretSource: config.secretSource,
          appIdHint: maskId(config.appId),
          envAvailable: config.envAvailable,
          dotenvPath: config.dotenvPath,
          dotenvFound: config.dotenvFound,
          gateway: gateway.state,
          bot: gateway.botName,
          lastError: diagnostics.lastError ?? '',
          lastErrorPhase: diagnostics.lastErrorPhase,
          lastErrorAt: diagnostics.lastErrorAt,
          messagesSeen: diagnostics.messagesSeen,
          runsCompleted: diagnostics.runsCompleted,
          lastTurnKind: diagnostics.lastTurnKind,
          lastTurnError: diagnostics.lastTurnError,
          lastAssistantCount: diagnostics.lastAssistantCount,
          lastVerdict: diagnostics.lastVerdict,
          lastClassifyMs: diagnostics.lastClassifyMs,
          model: (() => {
            const route = resolveAgentOptions()
            return route ? `${route.provider}/${route.model}` : ''
          })(),
        })
      },
    })
  }

  ctx.effect(() => () => {
    if (reaper !== undefined) clearInterval(reaper)
    gateway.stop()
    for (const entry of sessions.values()) {
      entry.handle.dispose().catch(() => {})
    }
    sessions.clear()
    sessionIndex.clear()
    queues.clear()
  })

  gateway.start()
  log(ctx, 'info', `QQ 机器人已启动（intents=${config.intents}, preset=${config.agentPreset ?? '默认'}）`)
}
