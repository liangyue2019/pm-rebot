/**
 * 「机器人设置」右侧抽屉：从问题面板右上角的设置按钮打开。
 *
 * 数据来自客户端 `configForms` 服务（Host settings 文档的投影），与插件管理页里
 * `plugins.row.config` 用的是同一份表单和同一个写入通道，只是入口不同。
 * 服务或命名空间拿不到时只渲染提示，不影响问题面板本身。
 */
import React, { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { Drawer } from 'antd'
import ConfigPanel from './ConfigPanel'
import type { ClientContext, ConfigFormSnapshot, ConfigPageForm } from './types'

/** Host 侧插件行的设置命名空间：Loader entry 的 `options.id`，即 patch 里的行 id。 */
const NS = 'qq-bot'

/** 客户端 configForms 服务里用到的那部分。 */
interface ConfigFormLike {
  getSnapshot: () => Omit<ConfigFormSnapshot, 'base' | 'user'>
  subscribe: (listener: () => void) => () => void
  mutate: ConfigPageForm['mutate']
}

interface ConfigFormsLike {
  get: (ns: string) => ConfigFormLike
}

const LOADING: ConfigFormSnapshot = {
  status: 'loading',
  value: undefined,
  revision: undefined,
  writable: false,
}

const mutedStyle: React.CSSProperties = {
  fontSize: 12,
  lineHeight: 1.6,
  color: 'var(--dsw-alias-color-text-tertiary, #8b95a5)',
}

/** 同步读取 configForms 服务（未挂载时返回 undefined）。 */
function readService(ctx: ClientContext | undefined): ConfigFormsLike | undefined {
  try {
    return ctx?.get?.<ConfigFormsLike>('configForms')
  } catch {
    return undefined
  }
}

/**
 * 渲染设置抽屉。
 * @param props.ctx 客户端插件上下文。
 * @param props.open 是否展开。
 * @param props.onClose 关闭回调。
 */
export default function SettingsDrawer(props: { ctx?: ClientContext; open: boolean; onClose: () => void }) {
  const { ctx, open, onClose } = props
  const [service, setService] = useState<ConfigFormsLike | undefined>(() => readService(ctx))

  useEffect(() => {
    if (!open || service) return
    const direct = readService(ctx)
    if (direct) {
      setService(direct)
      return
    }
    // 面板可能先于插件管理页装载；服务晚到时再取一次。
    const timer = setTimeout(() => {
      const late = readService(ctx)
      if (late) setService(late)
    }, 1200)
    return () => { clearTimeout(timer) }
  }, [ctx, open, service])

  const form = useMemo(() => {
    if (!service) return undefined
    try {
      return service.get(NS)
    } catch {
      return undefined
    }
  }, [service])

  const subscribe = useCallback(
    (onChange: () => void) => (form ? form.subscribe(onChange) : () => {}),
    [form],
  )
  const getSnapshot = useCallback(() => (form ? form.getSnapshot() : LOADING), [form])
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, () => LOADING) as ConfigFormSnapshot

  const pageForm: ConfigPageForm | undefined = form
    ? { state: snapshot, mutate: (ops, revision) => form.mutate(ops, revision) }
    : undefined

  return (
    <Drawer
      title="机器人设置"
      placement="right"
      width={460}
      open={open}
      onClose={onClose}
      maskClosable
      styles={{ body: { padding: '16px 18px 28px' } }}
    >
      <p style={{ ...mutedStyle, margin: '0 0 14px' }}>
        改动即时生效；凭据（AppID / AppSecret）与 HTTP 路由需要重载插件。
      </p>
      {service === undefined ? (
        <p style={mutedStyle}>正在等待设置服务…（依赖插件管理页提供的 configForms 服务）</p>
      ) : form === undefined ? (
        <p style={mutedStyle}>
          读不到 `qq-bot` 的设置命名空间。通常意味着 Host 侧的 Config 尚未声明 volatile 字段，或插件刚改完还没重载。
        </p>
      ) : (
        <ConfigPanel view="page" form={pageForm} />
      )}
    </Drawer>
  )
}
