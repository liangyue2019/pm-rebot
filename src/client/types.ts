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
export type IssueStatus = 'open' | 'doing' | 'done'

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
}

export interface Board {
  nextId: number
  issues: Issue[]
  storePath?: string
}
