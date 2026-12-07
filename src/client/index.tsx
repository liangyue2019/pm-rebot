import React from 'react'
import { ConfigProvider } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import IssuePanel from './IssuePanel'
import ConfigPanel from './ConfigPanel'
import SettingsPanel from './SettingsPanel'
import type { ClientContext, RowConfigProps, SlotProps } from './types'

/** 面板 id：`main` 的 key 与 `sidebar.panellist` 的 id 必须一致。 */
const PANEL_ID = 'qq-bot-issues'
const PANEL_TITLE = '问题面板'

/** 设置面板：把配置入口放到侧边栏，比插件管理页里的行标题显眼。 */
const SETTINGS_PANEL_ID = 'qq-bot-settings'
const SETTINGS_PANEL_TITLE = '机器人设置'

/** 插件行的配置页 key：`<包名>#<行 id>`，与 cordis.patch.yml 里的行 id 对应。 */
const CONFIG_KEY = '@local/dsh-plugin-qq-bot#qq-bot'

/** 左侧栏入口图标；侧栏负责按钮与标签，这里只画图标。 */
function PanelIcon({ size = 18, active }: SlotProps) {
  return (
    <span
      aria-hidden
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: size,
        height: size,
        fontSize: Math.round(size * 0.8),
        lineHeight: 1,
        opacity: active ? 1 : 0.8,
      }}
    >
      🐞
    </span>
  )
}

/** 设置面板的侧栏图标。 */
function SettingsIcon({ size = 18, active }: SlotProps) {
  return (
    <span
      aria-hidden
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: size,
        height: size,
        fontSize: Math.round(size * 0.8),
        lineHeight: 1,
        opacity: active ? 1 : 0.8,
      }}
    >
      ⚙️
    </span>
  )
}

const plugin = {
  inject: ['slots', 'layout'],
  apply(ctx: ClientContext) {
    const closePanel = () => {
      try {
        ctx.layout?.selectPanel?.(null)
      } catch {
        // 面板未选中时忽略。
      }
    }

    ctx.slots.inject('main', () => ctx.slots.register(
      { name: 'main', key: PANEL_ID },
      () => (
        <ConfigProvider
          locale={zhCN}
          theme={{ token: { colorPrimary: '#2b6cb0', borderRadius: 6 } }}
        >
          <IssuePanel onClose={closePanel} />
        </ConfigProvider>
      ),
    ))

    ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
      { name: 'sidebar.panellist', id: PANEL_ID, order: 30, label: () => PANEL_TITLE },
      PanelIcon,
    ))

    // 设置面板：侧边栏第二个入口，比插件管理页里的行标题显眼。
    ctx.slots.inject('main', () => ctx.slots.register(
      { name: 'main', key: SETTINGS_PANEL_ID },
      () => <SettingsPanel ctx={ctx} />,
    ))

    ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
      { name: 'sidebar.panellist', id: SETTINGS_PANEL_ID, order: 31, label: () => SETTINGS_PANEL_TITLE },
      SettingsIcon,
    ))

    // 插件行的配置页：出现在「Plugins → 本插件 → 该行 → 配置」。
    ctx.slots.inject('plugins.row.config', () => ctx.slots.register<RowConfigProps>(
      { name: 'plugins.row.config', key: CONFIG_KEY },
      ConfigPanel,
    ))
  },
}

export default plugin
