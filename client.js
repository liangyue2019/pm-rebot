/**
 * QQ 机器人 · 问题面板（客户端半）
 *
 * 与「调用统计」等面板同样的扩展方式：
 * - `main`（keyed）：面板正文，key 即面板 id
 * - `sidebar.panellist`：左侧栏顶部的入口行，id 与面板 id 一致
 *
 * 特性：状态过滤、图片点击放大、引用消息展示。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-plugin-qq-bot',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useState } = React

    const PANEL_ID = 'qq-bot-issues'
    const PANEL_TITLE = '问题面板'
    const ISSUE_ROUTE = '/qq-bot/issues'
    const KIND_LABELS = { bug: 'BUG', optimization: '优化建议', question: '疑问', other: '其他' }
    const SEVERITY_LABELS = { high: '高', medium: '中', low: '低' }
    const SEVERITY_COLORS = {
      high: 'var(--dsw-alias-status-danger, #c0392b)',
      medium: 'var(--dsw-alias-status-warning, #b7791f)',
      low: 'var(--dsw-alias-text-secondary, #6b7280)',
    }
    const KIND_COLORS = {
      bug: 'var(--dsw-alias-status-danger, #c0392b)',
      optimization: 'var(--dsw-alias-status-info, #2b6cb0)',
      question: 'var(--dsw-alias-text-secondary, #6b7280)',
      other: 'var(--dsw-alias-text-secondary, #6b7280)',
    }
    const STATUS_ORDER = ['all', 'open', 'doing', 'done']
    const STATUS_LABELS = { all: '全部', open: '待处理', doing: '处理中', done: '已完成' }
    const STATUS_COLORS = {
      open: 'var(--dsw-alias-status-warning, #b7791f)',
      doing: 'var(--dsw-alias-status-info, #2b6cb0)',
      done: 'var(--dsw-alias-status-success, #2f855a)',
    }

    /** 左侧栏入口的图标；侧栏负责按钮与标签，这里只画图标。 */
    function PanelIcon(props) {
      const size = props?.size ?? 18
      return h('span', {
        'aria-hidden': true,
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: size,
          height: size,
          fontSize: Math.round(size * 0.8),
          lineHeight: 1,
          opacity: props?.active ? 1 : 0.8,
        },
      }, '🐞')
    }

    /** 一条问题卡片。 */
    function IssueCard(props) {
      const issue = props.issue
      const onPreview = props.onPreview
      return h('div', {
        style: {
          padding: '10px 12px',
          border: '1px solid var(--dsw-alias-border-subtle, #e5e7eb)',
          borderRadius: 8,
          display: 'flex',
          flexDirection: 'column',
          gap: 5,
          background: 'var(--dsw-alias-bg-raised, #ffffff)',
        },
      },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 } },
        h('span', { style: { color: 'var(--dsw-alias-text-secondary, #6b7280)', fontVariantNumeric: 'tabular-nums' } }, `#${issue.id}`),
        h('span', {
          style: {
            color: KIND_COLORS[issue.kind] ?? KIND_COLORS.other,
            fontWeight: 600,
            padding: '1px 6px',
            borderRadius: 4,
            background: 'var(--dsw-alias-bg-sunken, rgba(0,0,0,0.04))',
          },
        }, KIND_LABELS[issue.kind] ?? issue.kind),
        issue.kind === 'bug'
          ? h('span', {
            style: { color: SEVERITY_COLORS[issue.severity] ?? 'inherit', fontWeight: 600 },
          }, `优先级${SEVERITY_LABELS[issue.severity] ?? issue.severity}`)
          : null,
        h('span', {
          style: {
            color: STATUS_COLORS[issue.status] ?? 'var(--dsw-alias-text-secondary, #6b7280)',
            marginLeft: 'auto',
          },
        }, STATUS_LABELS[issue.status] ?? issue.status)),
      h('div', { style: { fontSize: 13, lineHeight: 1.45, wordBreak: 'break-word' } }, issue.title),
      issue.summary
        ? h('div', {
          style: {
            fontSize: 12,
            lineHeight: 1.45,
            color: 'var(--dsw-alias-text-secondary, #6b7280)',
            wordBreak: 'break-word',
          },
        }, issue.summary)
        : null,
      issue.quote?.text
        ? h('div', {
          style: {
            fontSize: 12,
            lineHeight: 1.45,
            paddingLeft: 8,
            borderLeft: '2px solid var(--dsw-alias-border-subtle, #d1d5db)',
            color: 'var(--dsw-alias-text-secondary, #6b7280)',
            wordBreak: 'break-word',
          },
        }, `引用：${issue.quote.text.slice(0, 160)}`)
        : null,
      Array.isArray(issue.media) && issue.media.length > 0
        ? h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
          issue.media.map((item, index) => h('button', {
            key: `${issue.id}-${index}`,
            type: 'button',
            onClick: () => onPreview?.(item),
            title: '点击放大',
            style: {
              padding: 0,
              border: '1px solid var(--dsw-alias-border-subtle, #e5e7eb)',
              borderRadius: 6,
              background: 'transparent',
              cursor: 'zoom-in',
              overflow: 'hidden',
              lineHeight: 0,
            },
          }, h('img', {
            src: item.url,
            alt: item.file,
            loading: 'lazy',
            style: { width: 88, height: 88, objectFit: 'cover', display: 'block' },
          }))))
        : null,
      h('div', { style: { display: 'flex', gap: 10, fontSize: 11, color: 'var(--dsw-alias-text-tertiary, #9ca3af)' } },
        issue.reporter ? h('span', null, `提交者 ${issue.reporter}`) : null,
        issue.conversation ? h('span', null, issue.conversation) : null,
        h('span', null, new Date(issue.createdAt).toLocaleString())))
    }

    /** 图片放大层。 */
    function Lightbox(props) {
      const image = props.image
      useEffect(() => {
        if (!image) return undefined
        const onKeyDown = (event) => {
          if (event.key === 'Escape') props.onClose?.()
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
      }, [image, props])

      if (!image) return null
      return h('div', {
        onClick: props.onClose,
        role: 'dialog',
        'aria-label': '查看大图',
        style: {
          position: 'fixed',
          inset: 0,
          zIndex: 60,
          background: 'rgba(0, 0, 0, 0.78)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          cursor: 'zoom-out',
          padding: 24,
        },
      },
      h('img', {
        src: image.url,
        alt: image.file,
        style: {
          maxWidth: '92vw',
          maxHeight: '88vh',
          objectFit: 'contain',
          borderRadius: 8,
          boxShadow: '0 12px 48px rgba(0, 0, 0, 0.5)',
          background: '#000',
        },
      }),
      h('div', {
        style: {
          position: 'fixed',
          bottom: 18,
          left: 0,
          right: 0,
          textAlign: 'center',
          color: 'rgba(255, 255, 255, 0.78)',
          fontSize: 12,
          pointerEvents: 'none',
        },
      }, `${image.file} · 点击任意处或按 Esc 关闭`))
    }

    /** 面板正文。 */
    function IssuesPage(props) {
      const [board, setBoard] = useState(null)
      const [error, setError] = useState('')
      const [loading, setLoading] = useState(false)
      const [filter, setFilter] = useState('all')
      const [preview, setPreview] = useState(null)

      const load = useCallback(async () => {
        setLoading(true)
        try {
          const response = await fetch(ISSUE_ROUTE, { cache: 'no-store' })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          setBoard(await response.json())
          setError('')
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause))
        } finally {
          setLoading(false)
        }
      }, [])

      useEffect(() => {
        load()
        const timer = setInterval(load, 15000)
        return () => clearInterval(timer)
      }, [load])

      const all = Array.isArray(board?.issues) ? [...board.issues].reverse() : []
      const counts = all.reduce((accumulator, issue) => {
        accumulator[issue.status] = (accumulator[issue.status] ?? 0) + 1
        return accumulator
      }, {})
      const issues = filter === 'all' ? all : all.filter((issue) => issue.status === filter)

      const buttonStyle = {
        fontSize: 12,
        padding: '4px 12px',
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-subtle, #d1d5db)',
        background: 'transparent',
        color: 'inherit',
        cursor: 'pointer',
      }

      const chipStyle = (active) => ({
        fontSize: 12,
        padding: '3px 10px',
        borderRadius: 999,
        border: '1px solid var(--dsw-alias-border-subtle, #d1d5db)',
        background: active ? 'var(--dsw-alias-bg-sunken, rgba(0,0,0,0.06))' : 'transparent',
        color: active ? 'var(--dsw-alias-text-primary, #111827)' : 'var(--dsw-alias-text-secondary, #6b7280)',
        fontWeight: active ? 600 : 400,
        cursor: 'pointer',
      })

      return h('div', {
        style: {
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          color: 'var(--dsw-alias-text-primary, #111827)',
        },
      },
      h('div', {
        style: {
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          padding: '14px 20px 10px',
        },
      },
      h('div', { style: { fontSize: 15, fontWeight: 600 } }, PANEL_TITLE),
      h('div', {
        style: { fontSize: 12, color: 'var(--dsw-alias-text-secondary, #6b7280)' },
      }, `共 ${all.length} 条`),
      h('div', { style: { marginLeft: 'auto', display: 'flex', gap: 8 } },
        h('button', { type: 'button', onClick: load, disabled: loading, style: buttonStyle },
          loading ? '刷新中' : '刷新'),
        h('button', { type: 'button', onClick: () => props?.closePanel?.(), style: buttonStyle },
          '返回对话'))),
      h('div', {
        style: {
          display: 'flex',
          gap: 6,
          padding: '0 20px 12px',
          borderBottom: '1px solid var(--dsw-alias-border-subtle, #e5e7eb)',
          flexWrap: 'wrap',
        },
      },
      STATUS_ORDER.map((status) => h('button', {
        key: status,
        type: 'button',
        onClick: () => setFilter(status),
        'aria-pressed': filter === status,
        style: chipStyle(filter === status),
      }, `${STATUS_LABELS[status]} ${status === 'all' ? all.length : (counts[status] ?? 0)}`))),
      h('div', { style: { flex: 1, overflowY: 'auto', padding: '14px 20px', display: 'flex', flexDirection: 'column', gap: 10 } },
        error
          ? h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-status-danger, #c0392b)' } },
            `读取失败：${error}`)
          : all.length === 0
            ? h('div', { style: { fontSize: 13, color: 'var(--dsw-alias-text-secondary, #6b7280)', lineHeight: 1.6 } },
              '还没有登记的问题。',
              h('br'),
              '在群里 @ 机器人，描述一下现象或建议，就会出现在这里。')
            : issues.length === 0
              ? h('div', { style: { fontSize: 13, color: 'var(--dsw-alias-text-secondary, #6b7280)' } },
                `没有「${STATUS_LABELS[filter]}」状态的问题。`)
              : issues.map((issue) => h(IssueCard, { key: issue.id, issue, onPreview: setPreview }))),
      h('div', {
        style: {
          padding: '8px 20px',
          borderTop: '1px solid var(--dsw-alias-border-subtle, #e5e7eb)',
          fontSize: 11,
          color: 'var(--dsw-alias-text-tertiary, #9ca3af)',
          wordBreak: 'break-all',
        },
      }, board?.storePath ? `数据：${board.storePath}` : '数据：未就绪'),
      h(Lightbox, { image: preview, onClose: () => setPreview(null) }))
    }

    return {
      inject: ['slots', 'layout'],
      apply(ctx) {
        const closePanel = () => {
          try {
            ctx.layout.selectPanel(null)
          } catch {
            // 面板未选中时忽略。
          }
        }

        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
        }, () => h(IssuesPage, { closePanel })))

        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 30,
          label: () => PANEL_TITLE,
        }, PanelIcon))
      },
    }
  },
})
