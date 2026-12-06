import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Alert, Button, Card, Empty, Image, Segmented, Space, Spin, Tag, Typography,
} from 'antd'
import type { Board, Issue, IssueKind, IssueSeverity, IssueStatus } from './types'

const { Text, Title } = Typography

const ISSUE_ROUTE = '/qq-bot/issues'
const REFRESH_MS = 15_000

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
  done: { label: '已完成', color: 'green' },
}

const FILTERS = ['all', 'open', 'doing', 'done'] as const
type Filter = (typeof FILTERS)[number]

/** 一条问题。 */
function IssueCard({ issue }: { issue: Issue }) {
  const kind = KIND_META[issue.kind] ?? KIND_META.other
  const status = STATUS_META[issue.status] ?? STATUS_META.open
  const severity = issue.severity ? SEVERITY_META[issue.severity] : undefined
  const media = Array.isArray(issue.media) ? issue.media : []

  return (
    <Card size="small" styles={{ body: { padding: 12 } }}>
      <Space direction="vertical" size={6} style={{ width: '100%' }}>
        <Space size={8} wrap>
          <Text type="secondary">#{issue.id}</Text>
          <Tag color={kind.color}>{kind.label}</Tag>
          {issue.kind === 'bug' && severity ? <Tag color={severity.color}>{severity.label}</Tag> : null}
          <Tag color={status.color}>{status.label}</Tag>
          <Text type="secondary" style={{ fontSize: 12 }}>
            {new Date(issue.createdAt).toLocaleString()}
          </Text>
        </Space>
        <Text strong style={{ fontSize: 13 }}>{issue.title}</Text>
        {issue.summary ? (
          <Text type="secondary" style={{ fontSize: 12 }}>{issue.summary}</Text>
        ) : null}
        {issue.quote?.text ? (
          <div style={{ borderLeft: '2px solid #d1d5db', paddingLeft: 8 }}>
            <Text type="secondary" style={{ fontSize: 12 }}>
              引用：{issue.quote.text.slice(0, 160)}
            </Text>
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
        <Space size={12} style={{ fontSize: 11 }}>
          {issue.reporter ? <Text type="secondary">提交者 {issue.reporter}</Text> : null}
          {issue.conversation ? <Text type="secondary">{issue.conversation}</Text> : null}
        </Space>
      </Space>
    </Card>
  )
}

/** 面板正文。 */
export default function IssuePanel({ onClose }: { onClose?: () => void }) {
  const [board, setBoard] = useState<Board | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [filter, setFilter] = useState<Filter>('all')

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
    const result: Record<Filter, number> = { all: source.length, open: 0, doing: 0, done: 0 }
    for (const issue of source) result[issue.status] += 1
    return result
  }, [board])

  const segments = FILTERS.map((value) => ({
    value,
    label: `${value === 'all' ? '全部' : STATUS_META[value].label} ${counts[value]}`,
  }))

  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', padding: '14px 20px 0' }}>
      <Space align="center" style={{ width: '100%', marginBottom: 10 }} wrap>
        <Title level={5} style={{ margin: 0 }}>问题面板</Title>
        <Text type="secondary">共 {counts.all} 条</Text>
        <span style={{ flex: 1 }} />
        <Button size="small" onClick={() => void load()} loading={loading}>刷新</Button>
        {onClose ? <Button size="small" onClick={onClose}>返回对话</Button> : null}
      </Space>

      <Segmented
        options={segments}
        value={filter}
        onChange={(value) => setFilter(value as Filter)}
        style={{ marginBottom: 12 }}
      />

      <div style={{ flex: 1, overflowY: 'auto', paddingBottom: 12 }}>
        {error ? (
          <Alert type="error" showIcon message="读取失败" description={error} />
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
          <Space direction="vertical" size={10} style={{ width: '100%' }}>
            {issues.map((issue) => <IssueCard key={issue.id} issue={issue} />)}
          </Space>
        )}
      </div>

      <div style={{ padding: '8px 0', borderTop: '1px solid #f0f0f0' }}>
        <Text type="secondary" style={{ fontSize: 11, wordBreak: 'break-all' }}>
          {board?.storePath ? `数据：${board.storePath}` : '数据：未就绪'}
        </Text>
      </div>
    </div>
  )
}
