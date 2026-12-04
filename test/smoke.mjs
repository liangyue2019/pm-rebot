/**
 * 离线冒烟测试：不联网、不安装，直接调用 apply() 验证插件装配。
 * 运行：node test/smoke.mjs
 */

const results = []
const checks = []
function check(name, fn) { checks.push([name, fn]) }
function assert(condition, message) {
  if (!condition) throw new Error(message)
}

/** 构造一个最小可用的假 ctx。 */
function makeContext() {
  const ctx = {
    registered: [],
    logs: [],
    disposers: [],
    logger: {
      info: (message) => ctx.logs.push(['info', message]),
      warn: (message) => ctx.logs.push(['warn', message]),
      error: (message) => ctx.logs.push(['error', message]),
    },
    tools: {
      register(definition) {
        ctx.registered.push(definition)
        return () => {}
      },
    },
    agents: {
      get: () => undefined,
      create: async () => { throw new Error('测试环境不创建真实 Agent') },
    },
    effect(fn) {
      ctx.disposers.push(fn())
      return () => {}
    },
    disposeAll() {
      for (const dispose of ctx.disposers) {
        if (typeof dispose === 'function') dispose()
      }
    },
  }
  return ctx
}

const originalFetch = globalThis.fetch
globalThis.fetch = async () => { throw new Error('offline test') }
const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
const { tmpdir } = await import('node:os')
const { join } = await import('node:path')
// 隔离：默认指向一个不存在的 .env，避免测试读到开发者工作区里的真实凭据。
const MISSING_DOTENV = join(tmpdir(), 'qqbot-no-env', '.env')
process.env.QQBOT_DOTENV = MISSING_DOTENV

const { apply } = await import('../index.js')

check('未配置凭证时只告警、不注册工具', () => {
  const ctx = makeContext()
  apply(ctx, {})
  assert(ctx.registered.length === 0, `不应注册工具，实际 ${ctx.registered.length} 个`)
  assert(ctx.logs.some(([level]) => level === 'warn'), '应有一条告警')
  ctx.disposeAll()
})

check('配置凭证后注册两个工具', () => {
  const ctx = makeContext()
  apply(ctx, { appId: 'test-app', clientSecret: 'test-secret' })
  const names = ctx.registered.map((tool) => tool.name)
  assert(names.includes('qq_send'), `缺少 qq_send，实际：${names.join(',')}`)
  assert(names.includes('qq_bot_status'), `缺少 qq_bot_status，实际：${names.join(',')}`)
  assert(names.includes('qq_issues'), `缺少 qq_issues，实际：${names.join(',')}`)
  ctx.disposeAll()
})

check('qq_issues 空面板时返回计数 0', async () => {
  const ctx = makeContext()
  apply(ctx, { appId: 'test-app', clientSecret: 'test-secret', issueStorePath: join(tmpdir(), `qqbot-issues-${Date.now()}`, 'issues.json') })
  const tool = ctx.registered.find((entry) => entry.name === 'qq_issues')
  const value = await tool.execute({ action: 'list' }, {})
  assert(value.ok === true, 'ok 应为 true')
  assert(value.count === 0, `空面板 count 应为 0，实际 ${value.count}`)
  assert(typeof value.summary === 'string' && value.summary.length > 0, '应给出说明')
  ctx.disposeAll()
})

check('工具定义符合注册表的必需形状', () => {
  const ctx = makeContext()
  apply(ctx, { appId: 'test-app', clientSecret: 'test-secret' })
  const tool = ctx.registered.find((entry) => entry.name === 'qq_send')
  assert(tool, 'qq_send 未注册')
  assert(typeof tool.description === 'string' && tool.description.length > 0, 'description 不能为空')
  assert(tool.parameters.type === 'object', 'parameters 必须是对象根')
  assert(tool.parameters.properties?.text?.type === 'string', 'text 参数缺少类型')
  assert(Array.isArray(tool.parameters.required) && tool.parameters.required.includes('text'), 'text 必须必填')
  assert(tool.output?.schema?.type === 'object', 'output.schema 必须是对象根')
  assert(tool.output.schema.additionalProperties === false, 'output.schema 必须显式封闭')
  assert(typeof tool.output.render === 'function', 'output.render 缺失')
  assert(typeof tool.execute === 'function', 'execute 缺失')
  ctx.disposeAll()
})

check('qq_bot_status 返回已绑定会话数', async () => {
  const ctx = makeContext()
  apply(ctx, { appId: 'test-app', clientSecret: 'test-secret' })
  const tool = ctx.registered.find((entry) => entry.name === 'qq_bot_status')
  const value = await tool.execute({}, {})
  assert(value.configured === true, 'configured 应为 true')
  assert(value.sessions === 0, '初始会话数应为 0')
  assert(value.maxSessions > 0, 'maxSessions 应大于 0')
  assert(value.appIdSource === 'config', `appId 应来自 config，实际 ${value.appIdSource}`)
  assert(value.appIdHint === 'test…', `appIdHint 应脱敏，实际 ${value.appIdHint}`)
  ctx.disposeAll()
})

check('环境变量可提供凭据（config 为空时回退）', async () => {
  process.env.QQBOT_APP_ID = 'env-app-id'
  process.env.QQBOT_CLIENT_SECRET = 'env-secret'
  try {
    const ctx = makeContext()
    apply(ctx, {})
    const tool = ctx.registered.find((entry) => entry.name === 'qq_bot_status')
    assert(tool, 'env 提供凭据时应注册工具')
    const value = await tool.execute({}, {})
    assert(value.configured === true, 'configured 应为 true')
    assert(value.appIdSource === 'env', `appId 来源应为 env，实际 ${value.appIdSource}`)
    assert(value.secretSource === 'env', `secret 来源应为 env，实际 ${value.secretSource}`)
    ctx.disposeAll()
  } finally {
    delete process.env.QQBOT_APP_ID
    delete process.env.QQBOT_CLIENT_SECRET
  }
})

check('.env 文件可提供凭据（config 与 env 都为空时）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-'))
  const file = join(dir, '.env')
  writeFileSync(file, '# test\nQQBOT_APP_ID=dotenv-app-id\nexport QQBOT_CLIENT_SECRET="dotenv-secret"\n', 'utf8')
  process.env.QQBOT_DOTENV = file
  try {
    const ctx = makeContext()
    apply(ctx, {})
    const tool = ctx.registered.find((entry) => entry.name === 'qq_bot_status')
    assert(tool, '.env 提供凭据时应注册工具')
    const value = await tool.execute({}, {})
    assert(value.configured === true, 'configured 应为 true')
    assert(value.appIdSource === 'dotenv', `appId 来源应为 dotenv，实际 ${value.appIdSource}`)
    assert(value.secretSource === 'dotenv', `secret 来源应为 dotenv，实际 ${value.secretSource}`)
    assert(value.dotenvFound === true, 'dotenvFound 应为 true')
    ctx.disposeAll()
  } finally {
    process.env.QQBOT_DOTENV = MISSING_DOTENV
    rmSync(dir, { recursive: true, force: true })
  }
})

check('.env 缺失时给出未找到状态', async () => {
  try {
    const ctx = makeContext()
    apply(ctx, { appId: 'test-app', clientSecret: 'test-secret' })
    const tool = ctx.registered.find((entry) => entry.name === 'qq_bot_status')
    const value = await tool.execute({}, {})
    assert(value.dotenvFound === false, 'dotenvFound 应为 false')
    assert(value.appIdSource === 'config', 'appId 仍应来自 config')
    ctx.disposeAll()
  } finally {
    process.env.QQBOT_DOTENV = MISSING_DOTENV
  }
})

check('解析真实的群消息事件（引用图片 + 无顶层 attachments）', async () => {
  const { parseInbound } = await import('../index.js')
  // 2026-12-05 01:53 真实抓取的事件结构，字段名不要“美化”。
  const payload = {
    author: { bot: false, id: 'FE966980C4B14C8985CD851F52B33E81', member_openid: 'FE966980C4B14C8985CD851F52B33E81', member_nickname: '旋律', member_role: 'owner', union_openid: '', username: '旋律' },
    content: '  你看一下截图，问题很大',
    group_id: 'A3BD4FEB64BAC67F234A64EBCFEB6120',
    group_openid: 'A3BD4FEB64BAC67F234A64EBCFEB6120',
    id: 'ROBOT1.0_F8R1h6DMrivDftOBCHq2AXviz3wC0UC7MBpj99H5T0lPgebgFnnMUnc59EaRoua1Gkbibsea34ip1PjMIlL.I7r5cPFThS6xM7amdAAn-ifPlNcCu0N7N5SmoOzGYJpn',
    message_scene: {
      ext: [
        'ref_msg_idx=REFIDX_zH3/ZedB8SdqdQsNZrZXTpaORGiU9QESbK7KarJiwzPUMldqWZVic9OcceswA+PcEbDlRzxjAdMCnv5yv1qBz01swXIx8ayWOmQC/J0uZxK7oE/uw06578nkIvX+Yxe9',
        'msg_idx=REFIDX_zYg7IFMHAwMJhaXy1Tfa85aORGiU9QESbK7KarJiwzPUMldqWZVic9OcceswA+PcEbDlRzxjAdMCnv5yv1qBz01swXIx8ayWOmQC/J0uZxK7oE/uw06578nkIvX+Yxe9',
        'auth_token=dQi5i-s3e3K3ir6GpfOsjY3N83hwkSNeOD4GM4j7sQTu1GJV9Cmdp6NiiiYuMNRiDpnNuhP_FvWSQ8EheXw17xN4tD8HwjasuC_wdBON4O-2xz3dO4NVC-Lbbg',
      ],
      source: 'default',
    },
    message_type: 103,
    msg_elements: [{
      attachments: [{
        content: '',
        content_type: 'image/jpeg',
        filename: '4862FDD17C0A74DB10A6802F87D1B4F4.jpg',
        height: 1920,
        size: 137124,
        url: 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=abc&rkey=def&spec=0',
        width: 863,
      }],
      content: '',
      message_type: 103,
      msg_idx: 'REFIDX_zH3/ZedB8SdqdQsNZrZXTpaORGiU9QESbK7KarJiwzPUMldqWZVic9OcceswA+PcEbDlRzxjAdMCnv5yv1qBz01swXIx8ayWOmQC/J0uZxK7oE/uw06578nkIvX+Yxe9',
    }],
    parallel_message: { msg_nodes: [{ content: '[图片]', message_type: 7 }] },
    timestamp: '2026-12-05T01:53:49+08:00',
  }

  const message = parseInbound('GROUP_AT_MESSAGE_CREATE', payload)
  assert(message, '应解析出消息')
  assert(message.text === '你看一下截图，问题很大', `正文异常：${message.text}`)
  assert(message.conversation === 'group:A3BD4FEB64BAC67F234A64EBCFEB6120', `会话键异常：${message.conversation}`)
  assert(message.attachments.length === 1, `应提取 1 个附件，实际 ${message.attachments.length}`)
  assert(message.attachments[0].contentType === 'image/jpeg', '附件类型应为 image/jpeg')
  assert(message.attachments[0].width === 863, `宽度异常：${message.attachments[0].width}`)
  assert(message.quote, '应识别出引用')
  assert(message.quote.text === '[图片]', `引用正文异常：${message.quote.text}`)
  assert(message.quote.id.startsWith('REFIDX_'), `引用 id 异常：${message.quote.id}`)
})

check('BUG 判定纠正规则', async () => {
  const { refineVerdict } = await import('../index.js')
  const optimization = { isIssue: true, kind: 'optimization', title: 't', severity: 'low' }

  const strong = refineVerdict(optimization, '图片上传失败', true)
  assert(strong.kind === 'bug', `强信号应判 BUG，实际 ${strong.kind}`)
  assert(strong.severity === 'medium', `低优先级应抬到中，实际 ${strong.severity}`)

  const weakWithImage = refineVerdict(optimization, '你看一下截图，问题很大', true)
  assert(weakWithImage.kind === 'bug', `弱信号+截图应判 BUG，实际 ${weakWithImage.kind}`)

  const weakNoVisual = refineVerdict(optimization, '有个问题想问', false)
  assert(weakNoVisual.kind === 'optimization', `弱信号无截图应保持优化建议，实际 ${weakNoVisual.kind}`)

  const pureSuggestion = refineVerdict(optimization, '字体太小，建议放大', true)
  assert(pureSuggestion.kind === 'optimization', `纯建议应保持优化建议，实际 ${pureSuggestion.kind}`)

  const alreadyBugHigh = { isIssue: true, kind: 'bug', title: 't', severity: 'high' }
  const kept = refineVerdict(alreadyBugHigh, '失败', true)
  assert(kept.severity === 'high', '已判 BUG 的高优先级不应被降级')

  const notIssue = refineVerdict({ isIssue: false }, '报错', true)
  assert(notIssue.isIssue === false, '非问题不应被改写')
})

check('显式配置优先于环境变量', async () => {
  process.env.QQBOT_APP_ID = 'env-app-id'
  process.env.QQBOT_CLIENT_SECRET = 'env-secret'
  try {
    const ctx = makeContext()
    apply(ctx, { appId: 'config-app', clientSecret: 'config-secret' })
    const tool = ctx.registered.find((entry) => entry.name === 'qq_bot_status')
    const value = await tool.execute({}, {})
    assert(value.appIdSource === 'config', `应优先 config，实际 ${value.appIdSource}`)
    assert(value.appIdHint === 'conf…', `appIdHint 异常：${value.appIdHint}`)
    ctx.disposeAll()
  } finally {
    delete process.env.QQBOT_APP_ID
    delete process.env.QQBOT_CLIENT_SECRET
  }
})

check('qq_send 拒绝空文本', async () => {
  const ctx = makeContext()
  apply(ctx, { appId: 'test-app', clientSecret: 'test-secret' })
  const tool = ctx.registered.find((entry) => entry.name === 'qq_send')
  let threw = false
  try { await tool.execute({ text: '   ' }, {}) } catch { threw = true }
  assert(threw, '空文本应被拒绝')
  ctx.disposeAll()
})

check('qq_send 在无会话映射时返回 ok:false 而不是抛错', async () => {
  const ctx = makeContext()
  apply(ctx, { appId: 'test-app', clientSecret: 'test-secret' })
  const tool = ctx.registered.find((entry) => entry.name === 'qq_send')
  const value = await tool.execute({ text: 'hello' }, { agent: { id: 'unknown-session' } })
  assert(value.ok === false, '应返回 ok:false')
  assert(typeof value.note === 'string' && value.note.length > 0, '应给出原因')
  ctx.disposeAll()
})

check('enableTools=false 时不注册工具', () => {
  const ctx = makeContext()
  apply(ctx, { appId: 'test-app', clientSecret: 'test-secret', enableTools: false })
  assert(ctx.registered.length === 0, `不应注册工具，实际 ${ctx.registered.length} 个`)
  ctx.disposeAll()
})

check('卸载时清理不抛错', () => {
  const ctx = makeContext()
  apply(ctx, { appId: 'test-app', clientSecret: 'test-secret' })
  ctx.disposeAll()
})

for (const [name, fn] of checks) {
  try {
    await fn()
    results.push({ name, ok: true })
  } catch (error) {
    results.push({ name, ok: false, error: error instanceof Error ? error.message : String(error) })
  }
}

globalThis.fetch = originalFetch

let failed = 0
for (const result of results) {
  if (result.ok) {
    console.log(`PASS  ${result.name}`)
  } else {
    failed += 1
    console.log(`FAIL  ${result.name}\n      ${result.error}`)
  }
}
console.log(`\n${results.length - failed}/${results.length} passed`)
process.exit(failed === 0 ? 0 : 1)
