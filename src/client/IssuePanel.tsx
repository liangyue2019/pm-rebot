import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { Alert, Button, Card, Empty, Image, Segmented, Space, Spin, Tag } from 'antd'
import { SettingOutlined } from '@ant-design/icons'
import SettingsDrawer from './SettingsDrawer'
import type { Board, ClientContext, Issue, IssueKind, IssuePipeline, IssueSeverity, IssueStatus } from './types'

const ISSUE_ROUTE = '/qq-bot/issues'
const REFRESH_MS = 15_000

/** 手写样式用的基础色（不引入 antd 的 Typography / Card）。 */
const INK = '#1f2329'
const INK_SECONDARY = '#8c8c8c'
const INK_TERTIARY = '#a6a6a6'
const BORDER = '#f0f0f0'
const CARD_BG = '#ffffff'

const KIND_META: Record<IssueKind, { label: string; color: string }> = {
  bug: { label: 'BUG', color: 'red' },
  optimization: { label: '优化建议', color: 'blue' },
  question: { label: '疑问', color: 'default' },
  other: { label: '其他', color: 'default' },
}

const SEVERITY_META: Record<IssueSeverity, { label: string; color: string }> = {
  high: { label: '优先级高', color: 'red' },
  medium: { label: '优先级中', color: 'orange' },
  low: { label: '优先级低', color: 'default' },
}

const STATUS_META: Record<IssueStatus, { label: string; color: string }> = {
  open: { label: '待处理', color: 'gold' },
  doing: { label: '处理中', color: 'blue' },
  review: { label: '待审核', color: 'purple' },
  done: { label: '已完成', color: 'green' },
}

const FILTERS = ['all', 'open', 'doing', 'review', 'done'] as const
type Filter = (typeof FILTERS)[number]

/** 流水线阶段的中文名与颜色。 */
const PIPELINE_META: Record<string, { label: string; color: string }> = {
  preparing: { label: '准备中', color: 'blue' },
  analyzing: { label: '分析中', color: 'processing' },
  analyzed: { label: '已分析', color: 'green' },
  failed: { label: '分析失败', color: 'red' },
  fixing: { label: '修复中', color: 'processing' },
  fixed: { label: '已修复（待推送）', color: 'gold' },
  pr_ready: { label: '可创建 PR', color: 'green' },
  fix_failed: { label: '修复失败', color: 'red' },
}

/** 次要文字。 */
function Muted({ children, size = 12 }: { children: React.ReactNode; size?: number }) {
  return <span style={{ color: INK_SECONDARY, fontSize: size }}>{children}</span>
}

/** 流水线结论：默认折叠成一段摘要，可展开看全文、相关文件与步骤。 */
function PipelineBlock({ pipeline }: { pipeline: IssuePipeline }) {
  const [open, setOpen] = useState(false)
  const meta = PIPELINE_META[pipeline.status] ?? { label: pipeline.status, color: 'default' }
  const analysisText = (pipeline.summary ?? '').trim()
  const fixText = (pipeline.fixSummary ?? '').trim()
  const text = [analysisText, fixText].filter(Boolean).join('\n\n') || (pipeline.error ?? '').trim()
  const limit = 140
  const collapsible = text.length > limit
  const hasFix = Boolean(pipeline.fixBranch || pipeline.fixCommitShort || pipeline.prUrl)
  return (
    <div style={{ border: `1px solid ${BORDER}`, borderRadius: 6, padding: '8px 10px', background: '#fafbfc' }}>
      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <Tag color={meta.color} style={{ marginInlineEnd: 0 }}>{meta.label}</Tag>
        {pipeline.ref ? <Muted size={11}>版本 {pipeline.ref}</Muted> : null}
        {pipeline.sessionId ? <Muted size={11}>会话 {pipeline.sessionId.slice(0, 14)}…</Muted> : null}
        <span style={{ flex: 1 }} />
        {collapsible ? (
          <Button
            type="link"
            size="small"
            style={{ padding: 0, height: 'auto', fontSize: 11 }}
            onClick={() => setOpen((value) => !value)}
          >
            {open ? '收起' : '展开分析'}
          </Button>
        ) : null}
      </div>
      {text.length > 0 ? (
        <div style={{ fontSize: 12, lineHeight: 1.6, marginTop: 6, whiteSpace: 'pre-wrap', color: INK }}>
          {open || !collapsible ? text : `${text.slice(0, limit)}…`}
        </div>
      ) : null}
      {pipeline.error && text !== pipeline.error.trim() ? (
        <div style={{ fontSize: 12, lineHeight: 1.5, marginTop: 6, color: '#c53030' }}>{pipeline.error}</div>
      ) : null}
      {hasFix ? (
        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 10, fontSize: 11, color: INK_TERTIARY, marginTop: 6 }}>
          {pipeline.fixBranch ? <span>分支 {pipeline.fixBranch}</span> : null}
          {pipeline.fixCommitShort ? <span>提交 {pipeline.fixCommitShort}</span> : null}
          {Array.isArray(pipeline.fixFiles) && pipeline.fixFiles.length > 0 ? (
            <span>改动 {pipeline.fixFiles.length} 个文件</span>
          ) : null}
          {pipeline.prUrl ? (
            <a href={pipeline.prUrl} target="_blank" rel="noreferrer">
              {pipeline.prNumber ? `打开 PR #${pipeline.prNumber}` : '打开 PR 创建页'}
            </a>
          ) : null}
        </div>
      ) : null}
      {open && Array.isArray(pipeline.files) && pipeline.files.length > 0 ? (
        <div style={{ fontSize: 11, color: INK_TERTIARY, marginTop: 6 }}>
          相关文件：{pipeline.files.join('、')}
        </div>
      ) : null}
      {open && Array.isArray(pipeline.steps) && pipeline.steps.length > 0 ? (
        <div style={{ fontSize: 11, color: INK_TERTIARY, marginTop: 4 }}>
          步骤：{pipeline.steps.join('；')}
        </div>
      ) : null}
    </div>
  )
}

/** 一条问题：antd Card。 */
function IssueCard({ issue, autofixReady, busyKind, onAnalyze, onFix, onPublish }: {
  issue: Issue
  autofixReady: boolean
  busyKind: 'analyze' | 'fix' | 'publish' | null
  onAnalyze: (id: number) => void
  onFix: (id: number) => void
  onPublish: (id: number) => void
}) {
  const kind = KIND_META[issue.kind] ?? KIND_META.other
  const status = STATUS_META[issue.status] ?? STATUS_META.open
  const severity = issue.severity ? SEVERITY_META[issue.severity] : undefined
  const pipeline = issue.pipeline
  const media = Array.isArray(issue.media) ? issue.media : []
  const pipelineStatus = pipeline?.status
  const canAnalyze = autofixReady
    && !pipeline?.fixBranch
    && pipelineStatus !== 'analyzing'
    && pipelineStatus !== 'preparing'
    && pipelineStatus !== 'fixing'
  const canFix = autofixReady
    && Boolean(pipeline?.worktree)
    && (pipelineStatus === 'analyzed' || pipelineStatus === 'fix_failed')
  const canPublish = autofixReady
    && pipelineStatus === 'fixed'
    && Boolean(pipeline?.fixBranch)
  const busy = busyKind !== null

  return (
    <Card
      size="small"
      hoverable
      styles={{ body: { padding: '10px 12px' }, header: { padding: '8px 12px', minHeight: 0 } }}
      title={(
        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <Muted>#{issue.id}</Muted>
          <Tag color={kind.color} style={{ marginInlineEnd: 0 }}>{kind.label}</Tag>
          {issue.kind === 'bug' && severity ? (
            <Tag color={severity.color} style={{ marginInlineEnd: 0 }}>{severity.label}</Tag>
          ) : null}
          <Tag color={status.color} style={{ marginInlineEnd: 0 }}>{status.label}</Tag>
          <Muted size={11}>{new Date(issue.createdAt).toLocaleString()}</Muted>
        </div>
      )}
      extra={canAnalyze || canFix || canPublish
        ? (
          <Space size={6}>
            {canAnalyze ? (
              <Button size="small" loading={busyKind === 'analyze'} disabled={busy} onClick={() => onAnalyze(issue.id)}>分析</Button>
            ) : null}
            {canFix ? (
              <Button size="small" type="primary" loading={busyKind === 'fix'} disabled={busy} onClick={() => onFix(issue.id)}>修复</Button>
            ) : null}
            {canPublish ? (
              <Button size="small" type="primary" loading={busyKind === 'publish'} disabled={busy} onClick={() => onPublish(issue.id)}>提交 PR</Button>
            ) : null}
          </Space>
        )
        : null}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ fontSize: 13, fontWeight: 600, color: INK, lineHeight: 1.5 }}>
          {issue.title}
        </div>

        {issue.summary ? (
          <div style={{ fontSize: 12, color: INK_SECONDARY, lineHeight: 1.55 }}>{issue.summary}</div>
        ) : null}

        {issue.quote?.text ? (
          <div style={{ borderLeft: `2px solid ${BORDER}`, paddingLeft: 8 }}>
            <Muted>引用：{issue.quote.text.slice(0, 160)}</Muted>
          </div>
        ) : null}

        {media.length > 0 ? (
          <Image.PreviewGroup>
            <Space wrap size={6}>
              {media.map((item) => (
                <Image
                  key={item.file}
                  src={item.url}
                  width={88}
                  height={88}
                  style={{ objectFit: 'cover', borderRadius: 6 }}
                  alt={item.file}
                />
              ))}
            </Space>
          </Image.PreviewGroup>
        ) : null}

        {pipeline ? <PipelineBlock pipeline={pipeline} /> : null}

        <div style={{ display: 'flex', alignItems: 'center', gap: 12, fontSize: 11, color: INK_TERTIARY }}>
          {issue.reporter ? <span>提交者 {issue.reporter}</span> : null}
          {issue.conversation ? <span>{issue.conversation}</span> : null}
        </div>
      </div>
    </Card>
  )
}

/** 面板正文。 */
export default function IssuePanel({ ctx }: { ctx?: ClientContext }) {
  const [board, setBoard] = useState<Board | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [filter, setFilter] = useState<Filter>('all')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [busy, setBusy] = useState<{ id: number; kind: 'analyze' | 'fix' | 'publish' } | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const response = await fetch(ISSUE_ROUTE, { cache: 'no-store' })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      setBoard((await response.json()) as Board)
      setError('')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    let alive = true
    const run = () => { if (alive) void load() }
    run()
    const timer = setInterval(run, REFRESH_MS)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [load])

  const issues = useMemo(() => {
    const all = Array.isArray(board?.issues) ? [...board.issues].reverse() : []
    return filter === 'all' ? all : all.filter((issue) => issue.status === filter)
  }, [board, filter])

  const counts = useMemo(() => {
    const source = Array.isArray(board?.issues) ? board.issues : []
    const result: Record<Filter, number> = { all: source.length, open: 0, doing: 0, review: 0, done: 0 }
    for (const issue of source) result[issue.status] += 1
    return result
  }, [board])

  const segments = FILTERS.map((value) => ({
    value,
    label: `${value === 'all' ? '全部' : STATUS_META[value].label} ${counts[value]}`,
  }))

  /** POST 一个流水线动作，结束后立即刷新面板。 */
  const runAction = useCallback(async (kind: 'analyze' | 'fix' | 'publish', id: number) => {
    setBusy({ id, kind })
    try {
      const route = kind === 'analyze' ? '/qq-bot/analyze' : kind === 'fix' ? '/qq-bot/fix' : '/qq-bot/publish'
      const response = await fetch(route, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id }),
      })
      const result = await response.json() as { ok?: boolean; message?: string }
      if (result.ok !== true) setError(result.message ?? `操作失败（HTTP ${response.status}）`)
      else setError('')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(null)
      void load()
    }
  }, [load])

  const autofixReady = board?.autofix?.ready === true

  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', padding: '14px 20px 0' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 10 }}>
        <span style={{ fontSize: 15, fontWeight: 600, color: INK }}>问题面板</span>
        <Muted>共 {counts.all} 条</Muted>
        <span style={{ flex: 1 }} />
        <Button size="small" onClick={() => void load()} loading={loading}>刷新</Button>
        <Button
          size="small"
          type="text"
          icon={<SettingOutlined />}
          title="设置"
          aria-label="设置"
          onClick={() => setSettingsOpen(true)}
        />
      </div>

      <SettingsDrawer ctx={ctx} open={settingsOpen} onClose={() => setSettingsOpen(false)} />

      <Segmented
        options={segments}
        value={filter}
        onChange={(value) => setFilter(value as Filter)}
        style={{ marginBottom: 12 }}
      />

      <div style={{ flex: 1, overflowY: 'auto', paddingBottom: 12 }}>
        {error ? (
          <Alert type="error" showIcon message="出错了" description={error} />
        ) : board === null ? (
          <div style={{ padding: 24, textAlign: 'center' }}><Spin /></div>
        ) : counts.all === 0 ? (
          <Empty
            description={
              <span>
                还没有登记的问题。
                <br />
                在群里 @ 机器人，描述一下现象或建议，就会出现在这里。
              </span>
            }
          />
        ) : issues.length === 0 ? (
          <Empty description={`没有「${filter === 'all' ? '全部' : STATUS_META[filter].label}」状态的问题`} />
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {issues.map((issue) => (
              <IssueCard
                key={issue.id}
                issue={issue}
                autofixReady={autofixReady}
                busyKind={busy?.id === issue.id ? busy.kind : null}
                onAnalyze={(id) => { void runAction('analyze', id) }}
                onFix={(id) => { void runAction('fix', id) }}
                onPublish={(id) => { void runAction('publish', id) }}
              />
            ))}
          </div>
        )}
      </div>

      <div style={{ padding: '8px 0', borderTop: `1px solid ${BORDER}` }}>
        <span style={{ fontSize: 11, color: INK_TERTIARY, wordBreak: 'break-all' }}>
          {board?.storePath ? `数据：${board.storePath}` : '数据：未就绪'}
        </span>
      </div>
    </div>
  )
}
