/**
 * 插件配置页（注册到插件管理页的 `plugins.row.config`）。
 *
 * 宿主只提供数据与写入入口（`form.state` / `form.mutate`），表单本身由插件画。
 * 为了不把 antd 的 Input / Select / InputNumber 打进客户端包，这里用原生控件，
 * 只从 antd 取 Button（本来就在包里）。
 */
import React, { useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { Button, ConfigProvider, Input, InputNumber, Select, Switch } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import type { RowConfigProps, SettingsPathOp } from './types'

type FieldType = 'text' | 'secret' | 'number' | 'switch' | 'select' | 'lines' | 'paragraph'

interface FieldSpec {
  /** 配置路径，点号分隔，相对于插件行 config 的根。 */
  path: string
  label: string
  type: FieldType
  hint?: string
  placeholder?: string
  options?: { value: string; label: string }[]
  /** 仅在另一个字段等于某值时显示（条件展示，不改变存储）。 */
  visibleWhen?: { path: string; equals: string }
}

interface GroupSpec {
  title: string
  fields: FieldSpec[]
}

/** 表单结构：与 index.js 里的 Config schema 一一对应。 */
const GROUPS: GroupSpec[] = [
  {
    title: '凭据',
    fields: [
      {
        path: 'appId',
        label: 'AppID',
        type: 'text',
        placeholder: '留空则读 QQBOT_APP_ID 或 .env',
        hint: '优先级：这里填的 > 进程环境变量 > .env 文件。改动需要重载插件生效。',
      },
      {
        path: 'clientSecret',
        label: 'AppSecret',
        type: 'secret',
        placeholder: '留空则读 QQBOT_CLIENT_SECRET 或 .env',
        hint: '会以明文写进 profile 的 cordis.patch.yml，更稳妥的做法仍然是用 .env。改动需要重载插件生效。',
      },
    ],
  },
  {
    title: '连接与网关',
    fields: [
      { path: 'allowedGroups', label: '群白名单', type: 'lines', hint: '一行一个 group_openid；留空表示不限制。' },
      { path: 'replyPrefix', label: '回复前缀', type: 'text' },
    ],
  },
  {
    title: '问题面板',
    fields: [
      { path: 'issueMode', label: '记录问题', type: 'switch', hint: '关闭后只聊天，不判定问题。' },
      { path: 'provider', label: '大模型 provider', type: 'text', placeholder: '留空用 DSH 当前默认模型', hint: '分类用的模型；与 id 成对填写才生效。' },
      { path: 'model', label: '大模型 id', type: 'text', placeholder: '例如 deepseek-flash', hint: '改动即时生效。' },
      { path: 'defaultReply', label: '默认回复', type: 'paragraph', hint: '未判定为问题时的回复；清空后回退到内置文案。' },
      { path: 'issueKinds', label: '问题类型', type: 'lines', hint: '一行一个，例如 bug / optimization。' },
      { path: 'issueStorePath', label: '问题库路径', type: 'text', hint: '留空用 DSH_HOME/qq-bot/issues.json。' },
      { path: 'issueRoute', label: 'HTTP 路由', type: 'text' },
    ],
  },
  {
    title: '自动修复流水线',
    fields: [
      { path: 'autoFix.enabled', label: '启用', type: 'switch', hint: '启用后才会自动分析/修复；启用时仓库地址必填。' },
      {
        path: 'autoFix.autoAnalyze',
        label: '自动分析',
        type: 'select',
        options: [
          { value: 'all', label: '全部问题（默认）' },
          { value: 'high-bug', label: '仅高优先级 BUG' },
          { value: 'off', label: '关闭（只手动）' },
        ],
        hint: '新登记的问题是否自动开始只读分析。',
      },
      { path: 'autoFix.repoUrl', label: '仓库地址', type: 'text', placeholder: 'git@github.com:owner/repo.git' },
      { path: 'autoFix.baseBranch', label: '基线分支', type: 'text', placeholder: '留空读 origin/HEAD（通常 main）' },
      {
        path: 'autoFix.deployRef',
        label: '版本来源',
        type: 'select',
        options: [
          { value: 'latest-tag', label: '主分支最新 tag（默认）' },
          { value: 'latest-commit', label: '主分支最新提交' },
          { value: 'tag-pattern', label: '按 tag 正则匹配' },
        ],
        hint: '决定从哪个版本切出工作区。',
      },
      {
        path: 'autoFix.tagPattern',
        label: 'Tag 正则',
        type: 'text',
        placeholder: '例如 ^v\\d+\\.\\d+\\.\\d+$',
        visibleWhen: { path: 'autoFix.deployRef', equals: 'tag-pattern' },
        hint: '只在「按 tag 正则匹配」时生效，取匹配到的最新一个。',
      },
      {
        path: 'autoFix.prMode',
        label: 'PR 方式',
        type: 'select',
        options: [
          { value: 'gh', label: 'gh 命令行' },
          { value: 'api', label: 'GitHub REST API' },
          { value: 'compare-link', label: '只推送 + 比对链接' },
        ],
      },
      { path: 'autoFix.testCommand', label: '测试命令', type: 'text', placeholder: 'pnpm test', hint: '留空表示没有可跑的测试，复现只能人工。' },
      { path: 'autoFix.mirrorDir', label: '镜像目录', type: 'text' },
      { path: 'autoFix.worktreeRoot', label: '工作区根目录', type: 'text' },
      { path: 'autoFix.maxConcurrent', label: '并发上限', type: 'number' },
    ],
  },
]

/** 按点号路径读取嵌套值。 */
function readPath(source: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((acc, key) => {
    if (acc === null || acc === undefined || typeof acc !== 'object') return undefined
    return (acc as Record<string, unknown>)[key]
  }, source)
}

/** 列表型字段：一行一个（也接受逗号分隔）。 */
function asLines(value: unknown): string {
  return Array.isArray(value) ? value.join('\n') : typeof value === 'string' ? value : ''
}

/** 文本还原为数组，去掉空行与重复。 */
function parseLines(text: string): string[] {
  const items = text
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean)
  return [...new Set(items)]
}

const labelStyle: CSSProperties = {
  display: 'block',
  fontSize: 12,
  fontWeight: 500,
  marginBottom: 4,
  color: 'var(--dsw-alias-color-text-secondary, #4a5568)',
}

const hintStyle: CSSProperties = {
  display: 'block',
  marginTop: 4,
  fontSize: 12,
  color: 'var(--dsw-alias-color-text-tertiary, #8b95a5)',
}

/** 配置页自己的主题：与问题面板保持一致（本包的 antd 是随包内置的，拿不到宿主 ConfigProvider）。 */
const CONFIG_PROVIDER_PROPS = {
  locale: zhCN,
  theme: { token: { colorPrimary: '#2b6cb0', borderRadius: 6 } },
} as const

/** 渲染一行配置项。 */
function Field(props: {
  field: FieldSpec
  value: unknown
  disabled: boolean
  error?: string
  onChange: (value: unknown) => void
}) {
  const { field, value, disabled, error, onChange } = props
  const id = `qq-bot-config-${field.path.replace(/\./g, '-')}`

  let control: ReactNode
  switch (field.type) {
    case 'switch':
      control = (
        <Switch
          id={id}
          size="small"
          checked={value === true}
          disabled={disabled}
          onChange={(checked) => onChange(checked)}
        />
      )
      break
    case 'select':
      control = (
        <Select
          id={id}
          size="small"
          style={{ width: '100%' }}
          value={typeof value === 'string' ? value : undefined}
          options={field.options}
          disabled={disabled}
          placeholder={field.placeholder}
          onChange={(next) => onChange(next)}
        />
      )
      break
    case 'number':
      control = (
        <InputNumber
          id={id}
          size="small"
          style={{ width: '100%' }}
          value={typeof value === 'number' ? value : null}
          disabled={disabled}
          placeholder={field.placeholder}
          onChange={(next) => onChange(next ?? undefined)}
        />
      )
      break
    case 'lines':
      control = (
        <Input.TextArea
          id={id}
          size="small"
          autoSize={{ minRows: 2, maxRows: 6 }}
          value={asLines(value)}
          disabled={disabled}
          placeholder={field.placeholder}
          onChange={(event) => onChange(parseLines(event.target.value))}
        />
      )
      break
    case 'paragraph':
      control = (
        <Input.TextArea
          id={id}
          size="small"
          autoSize={{ minRows: 3, maxRows: 8 }}
          value={typeof value === 'string' ? value : ''}
          disabled={disabled}
          placeholder={field.placeholder}
          onChange={(event) => onChange(event.target.value)}
        />
      )
      break
    case 'secret':
      control = (
        <Input.Password
          id={id}
          size="small"
          value={typeof value === 'string' ? value : ''}
          disabled={disabled}
          placeholder={field.placeholder}
          onChange={(event) => onChange(event.target.value)}
        />
      )
      break
    case 'text':
    default:
      control = (
        <Input
          id={id}
          size="small"
          value={typeof value === 'string' ? value : ''}
          disabled={disabled}
          placeholder={field.placeholder}
          onChange={(event) => onChange(event.target.value)}
        />
      )
      break
  }

  return (
    <div style={{ marginBottom: 12 }}>
      <label htmlFor={id} style={labelStyle}>{field.label}</label>
      {control}
      {error ? <span style={{ ...hintStyle, color: '#c53030' }}>{error}</span> : null}
      {field.hint ? <span style={hintStyle}>{field.hint}</span> : null}
    </div>
  )
}

/**
 * 插件配置页：`view === 'summary'` 时给一行说明，否则渲染表单。
 * @param props 宿主传入的视图与表单句柄。
 */
export default function ConfigPanel(props: RowConfigProps) {
  const { view, form } = props
  const [draft, setDraft] = useState<Record<string, unknown>>({})
  const [status, setStatus] = useState<'idle' | 'saving' | 'ok' | 'error'>('idle')
  const [detail, setDetail] = useState('')
  const [probe, setProbe] = useState<{ state: 'idle' | 'running' | 'ok' | 'fail'; text: string }>({ state: 'idle', text: '' })

  if (view === 'summary') {
    return <span>QQ 官方机器人：群内问题记录与面板，以及自动修复流水线的配置入口。</span>
  }
  if (!form) {
    return <span style={hintStyle}>此插件的配置暂时不可编辑（Host 未暴露可写字段）。</span>
  }

  const snapshot = form.state
  if (snapshot.status === 'loading') {
    return <span style={hintStyle}>正在读取配置…</span>
  }
  if (snapshot.status === 'unavailable') {
    return <span style={hintStyle}>当前客户端无法访问该配置命名空间。</span>
  }

  const values = snapshot.value ?? {}
  const disabled = !snapshot.writable

  // Host 只投影「volatile」字段，表单里出现的就是能在线改的那些；
  // 没出现在快照里的字段（如 apiBase / intents / issueRoute）不渲染，避免写回空值。
  // visibleWhen 只是条件展示，字段本身照常存储。
  const sections = GROUPS
    .map((group) => ({
      title: group.title,
      fields: group.fields.filter((field) => (
        readPath(values, field.path) !== undefined
        && (field.visibleWhen === undefined
          || readPath(values, field.visibleWhen.path) === field.visibleWhen.equals)
      )),
    }))
    .filter((group) => group.fields.length > 0)

  /** 未改动时读宿主值，改动后读草稿。 */
  const valueOf = (path: string): unknown =>
    Object.prototype.hasOwnProperty.call(draft, path) ? draft[path] : readPath(values, path)

  const edit = (path: string, value: unknown) => {
    setStatus('idle')
    setDraft((previous) => ({ ...previous, [path]: value }))
  }

  const dirtyPaths = GROUPS.flatMap((group) => group.fields)
    .map((field) => field.path)
    .filter((path) => Object.prototype.hasOwnProperty.call(draft, path))

  const save = async () => {
    if (dirtyPaths.length === 0 || !form) return
    const ops: SettingsPathOp[] = dirtyPaths.map((path) => ({
      op: 'set',
      path: path.split('.'),
      value: draft[path],
    }))
    setStatus('saving')
    try {
      const accepted = await form.mutate(ops, snapshot.revision)
      if (accepted) {
        setStatus('ok')
        setDetail(`已保存 ${ops.length} 项`)
      } else {
        setStatus('error')
        setDetail('Host 拒绝了这次写入，请检查取值')
      }
    } catch (error) {
      setStatus('error')
      setDetail(error instanceof Error ? error.message : String(error))
    }
  }

  const discard = () => {
    setDraft({})
    setStatus('idle')
    setDetail('')
  }

  // 条件必填：启用自动修复流水线时仓库地址不能为空；选「按 tag 正则」时正则不能为空。
  const repoUrl = valueOf('autoFix.repoUrl')
  const tagPattern = valueOf('autoFix.tagPattern')
  const autoFixEnabled = valueOf('autoFix.enabled') === true
  const repoUrlMissing = autoFixEnabled
    && (typeof repoUrl !== 'string' || repoUrl.trim().length === 0)
  const tagPatternMissing = valueOf('autoFix.deployRef') === 'tag-pattern'
    && (typeof tagPattern !== 'string' || tagPattern.trim().length === 0)
  const fieldErrors: Record<string, string> = {
    ...repoUrlMissing ? { 'autoFix.repoUrl': '启用流水线时必须填写仓库地址' } : {},
    ...tagPatternMissing ? { 'autoFix.tagPattern': '选择「按 tag 正则匹配」时必须填写正则' } : {},
  }
  const invalid = Object.keys(fieldErrors).length > 0
  const repoUrlFilled = typeof repoUrl === 'string' && repoUrl.trim().length > 0

  /** 用草稿里的地址探测远端仓库（Host 侧跑 git ls-remote，只读）。 */
  const testRepo = async () => {
    if (!repoUrlFilled) return
    setProbe({ state: 'running', text: '正在测试…' })
    try {
      const response = await fetch('/qq-bot/autofix/check', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          repoUrl: String(repoUrl).trim(),
          baseBranch: typeof valueOf('autoFix.baseBranch') === 'string' ? valueOf('autoFix.baseBranch') : '',
          deployRef: typeof valueOf('autoFix.deployRef') === 'string' ? valueOf('autoFix.deployRef') : 'latest-tag',
          tagPattern: typeof tagPattern === 'string' ? tagPattern : '',
        }),
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const data = await response.json() as { ok?: boolean; message?: string }
      setProbe({ state: data.ok === true ? 'ok' : 'fail', text: data.message ?? '' })
    } catch (error) {
      setProbe({ state: 'fail', text: error instanceof Error ? error.message : String(error) })
    }
  }

  return (
    <ConfigProvider {...CONFIG_PROVIDER_PROPS}>
      <div style={{ fontSize: 13, lineHeight: 1.5 }}>
        {sections.length === 0 ? (
          <p style={hintStyle}>Host 没有投影出任何可在线的字段。请确认插件已重载、且该行的 Config 声明了 .volatile() 字段。</p>
        ) : null}
        {sections.map((group) => (
          <section key={group.title} style={{ marginBottom: 20 }}>
            <h4 style={{ margin: '0 0 10px', fontSize: 13, fontWeight: 600, color: 'var(--dsw-alias-color-text-primary, #1a202c)' }}>
              {group.title}
            </h4>
            {group.fields.map((field) => (
              <React.Fragment key={field.path}>
                <Field
                  field={field}
                  value={valueOf(field.path)}
                  disabled={disabled || status === 'saving'}
                  error={fieldErrors[field.path]}
                  onChange={(value) => edit(field.path, value)}
                />
                {field.path === 'autoFix.repoUrl' && repoUrlFilled ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '-6px 0 14px' }}>
                    <Button
                      size="small"
                      loading={probe.state === 'running'}
                      disabled={probe.state === 'running'}
                      onClick={() => { void testRepo() }}
                    >
                      测试连接
                    </Button>
                    {probe.text ? (
                      <span
                        style={{
                          fontSize: 12,
                          color: probe.state === 'ok' ? '#2f855a' : probe.state === 'fail' ? '#c53030' : '#8b95a5',
                        }}
                      >
                        {probe.text}
                      </span>
                    ) : null}
                  </div>
                ) : null}
              </React.Fragment>
            ))}
          </section>
        ))}

        <div style={{ display: 'flex', alignItems: 'center', gap: 12, paddingTop: 4 }}>
          <Button
            type="primary"
            size="small"
            disabled={disabled || status === 'saving' || dirtyPaths.length === 0 || invalid}
            onClick={() => { void save() }}
          >
            {status === 'saving' ? '保存中…' : `保存${dirtyPaths.length > 0 ? `（${dirtyPaths.length}）` : ''}`}
          </Button>
          <Button size="small" disabled={status === 'saving' || dirtyPaths.length === 0} onClick={discard}>
            撤销
          </Button>
          {invalid ? (
            <span style={{ fontSize: 12, color: '#c53030' }}>请先补齐必填项</span>
          ) : detail ? (
            <span style={{ fontSize: 12, color: status === 'error' ? '#c53030' : '#2f855a' }}>{detail}</span>
          ) : (
            <span style={hintStyle}>改动会在保存后生效；非 volatile 字段会让插件重启一次。</span>
          )}
        </div>
      </div>
    </ConfigProvider>
  )
}
