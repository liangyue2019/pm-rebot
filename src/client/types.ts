/** 客户端插件运行时可用的最小 DSH 契约（不依赖任何 @deepseek-ai 包）。 */
import type { ReactElement } from 'react'

/** 插槽注册参数。 */
export interface SlotRegistrationOptions {
  name: string
  /** list 插槽的单元 key。 */
  id?: string
  /** keyed 插槽的分发 key（`main` 用）。 */
  key?: string
  order?: number
  label?: string | (() => string)
}

/** 组件收到的宿主属性（我们只用到 panel 图标那一组）。 */
export interface SlotProps {
  size?: number
  active?: boolean
  t?: (key: string) => string
}

/** 一次配置写入操作（Host 的 SettingsPathOp 视图）。 */
export type SettingsPathOp =
  | { op: 'set'; path: string[]; value: unknown }
  | { op: 'unset'; path: string[] }

/** 配置表单的快照：Host 已接受的值 + 写入栅栏。 */
export interface ConfigFormSnapshot {
  status: 'loading' | 'ready' | 'unavailable'
  value: Record<string, unknown> | undefined
  base?: unknown
  user?: unknown
  revision: number | undefined
  writable: boolean
}

/** 插件管理页交给配置页的表单句柄。 */
export interface ConfigPageForm {
  state: ConfigFormSnapshot
  mutate: (ops: readonly SettingsPathOp[], expectedRevision?: number) => Promise<boolean>
}

/** `plugins.row.config` 插槽的属性。 */
export interface RowConfigProps {
  view: 'summary' | 'page'
  form?: ConfigPageForm | undefined
  t?: (key: string) => string
}

/** Client 侧 Cordis 上下文里我们真正用到的那部分。 */
export interface ClientContext {
  slots: {
    inject: (slot: string, callback: () => () => void) => () => void
    register: <P>(options: SlotRegistrationOptions, component: (props: P) => ReactElement | null) => () => void
  }
  layout?: {
    selectPanel?: (panel: string | null) => void
  }
  /** 可选读取另一个客户端服务；服务未挂载时返回 undefined。 */
  get?: <T = unknown>(name: string) => T | undefined
  /** 可选：等待依赖就绪后再回调（Cordis 的 inject）。 */
  inject?: (deps: string[], callback: (scoped: ClientContext) => void) => (() => void) | void
}

export type IssueKind = 'bug' | 'optimization' | 'question' | 'other'
export type IssueSeverity = 'high' | 'medium' | 'low'
export type IssueStatus = 'open' | 'doing' | 'review' | 'done'

export interface IssueMedia {
  file: string
  url: string
  contentType: string
  width: number
  height: number
  bytes: number
}

export interface IssueQuote {
  text: string
  id: string
  messageType?: number
}

export interface Issue {
  id: number
  kind: IssueKind
  severity?: IssueSeverity
  status: IssueStatus
  title: string
  summary?: string
  conversation?: string
  reporter?: string
  createdAt: number
  quote?: IssueQuote | null
  media?: IssueMedia[]
  /** 自动修复流水线的状态（M1 只有只读分析）。 */
  pipeline?: IssuePipeline
}

/** 流水线阶段。 */
export type PipelineStatus =
  | 'preparing' | 'analyzing' | 'analyzed'
  | 'fixing' | 'fixed' | 'pr_ready' | 'fix_failed'
  | 'failed'

/** 一条问题的流水线状态。 */
export interface IssuePipeline {
  status: PipelineStatus
  /** 解析出的版本：tag 名或短提交。 */
  ref?: string
  refKind?: 'tag' | 'commit'
  baseBranch?: string
  /** 基准提交（完整 sha），修复提交从它起算。 */
  baseSha?: string
  /** 工作区路径。 */
  worktree?: string
  /** 分析会话 id。 */
  sessionId?: string
  /** 分析结论摘要（由 qq_issue_pipeline 写回）。 */
  summary?: string
  files?: string[]
  steps?: string[]
  error?: string
  startedAt?: number
  finishedAt?: number
  /** 修复分支名，如 fix/issue-5。 */
  fixBranch?: string
  /** 修复会话 id。 */
  fixSessionId?: string
  /** 修复提交的完整 sha 与短 sha。 */
  fixCommit?: string
  fixCommitShort?: string
  /** 修复会话改动的文件列表。 */
  fixFiles?: string[]
  /** 修复会话的结论文本。 */
  fixSummary?: string
  fixStartedAt?: number
  fixFinishedAt?: number
  /** compare 链接或 PR 链接（PR 通道 C / A）。 */
  prUrl?: string
  /** 自动创建的 PR 编号（api 模式）。 */
  prNumber?: number
  /** PR 审核状态（approved / merged 等）。 */
  prState?: string
  prApprovedAt?: number
  publishedAt?: number
}

export interface Board {
  nextId: number
  issues: Issue[]
  storePath?: string
  /** Host 报告的流水线可用性，面板据此决定是否显示「分析」按钮。 */
  autofix?: { enabled: boolean; ready: boolean }
}
