/**
 * 「机器人设置」面板：把插件行的配置表单放到左侧边栏，作为显眼入口。
 *
 * 数据来自客户端 `configForms` 服务（Host 的 settings 文档投影），与插件管理页里
 * `plugins.row.config` 用的是同一份表单与同一个写入通道，只是入口不同。
 * 这里不假设服务一定存在：拿不到就渲染提示，而不是让侧边栏多一个坏掉的面板。
 */
import React, { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { ConfigProvider } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import ConfigPanel from './ConfigPanel'
import type { ClientContext, ConfigFormSnapshot, ConfigPageForm } from './types'

/** Host 侧插件行的设置命名空间：Loader entry 的 `options.id`，即 patch 里的行 id。 */
const NS = 'qq-bot'

/** 客户端 configForms 服务里我们用到的那部分。 */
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

/** 同步读取 configForms 服务（未挂载时返回 undefined）。 */
function readService(ctx: ClientContext | undefined): ConfigFormsLike | undefined {
  try {
    return ctx?.get?.<ConfigFormsLike>('configForms')
  } catch {
    return undefined
  }
}

/**
 * 渲染侧边栏的设置面板。
 * @param props.ctx 客户端插件上下文。
 */
export default function SettingsPanel(props: { ctx?: ClientContext }) {
  const { ctx } = props
  const [service, setService] = useState<ConfigFormsLike | undefined>(() => readService(ctx))

  useEffect(() => {
    if (service) return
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
  }, [ctx, service])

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
  const getSnapshot = useCallback(
    () => (form ? form.getSnapshot() : LOADING),
    [form],
  )
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, () => LOADING) as ConfigFormSnapshot

  const pageForm: ConfigPageForm | undefined = form
    ? { state: snapshot, mutate: (ops, revision) => form.mutate(ops, revision) }
    : undefined

  return (
    <ConfigProvider locale={zhCN} theme={{ token: { colorPrimary: '#2b6cb0', borderRadius: 6 } }}>
      <div style={{ padding: '16px 18px 32px', maxWidth: 720 }}>
        <h2 style={{ margin: '0 0 4px', fontSize: 16, fontWeight: 600 }}>机器人设置</h2>
        <p style={{ margin: '0 0 16px', fontSize: 12, color: 'var(--dsw-alias-color-text-tertiary, #8b95a5)' }}>
          改动即时生效；凭据（AppID / AppSecret）需要重载插件。
          同一份表单也在 Plugins → @local/dsh-plugin-qq-bot → qq-bot 行里。
        </p>
        {service === undefined ? (
          <p style={{ fontSize: 12, color: 'var(--dsw-alias-color-text-tertiary, #8b95a5)' }}>
            正在等待设置服务…（此面板依赖插件管理页提供的 configForms 服务）
          </p>
        ) : form === undefined ? (
          <p style={{ fontSize: 12, color: 'var(--dsw-alias-color-text-tertiary, #8b95a5)' }}>
            读不到 `qq-bot` 的设置命名空间。通常是 Host 侧的 Config 尚未声明 volatile 字段，或插件刚改完还没重载。
          </p>
        ) : (
          <ConfigPanel view="page" form={pageForm} />
        )}
      </div>
    </ConfigProvider>
  )
}
