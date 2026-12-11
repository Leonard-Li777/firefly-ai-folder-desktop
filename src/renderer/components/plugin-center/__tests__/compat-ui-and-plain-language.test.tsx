import React from 'react'
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import {
  assertPlainLanguageCompatText,
  getOfflineImportUserErrorMessage,
  getCompatibleOutdatedNoticeMessage,
  getPlainResourceDisplayName,
  type OfflineImportUserErrorCode
} from '@firefly/shared'
import {
  getPluginErrorMessages,
  formatPluginErrorMessage,
  type PluginModuleItem
} from '../../../stores/plugin-center-store.support'
import { PluginListItem } from '../PluginListItem'

const ALL_SIX_ERROR_CODES: OfflineImportUserErrorCode[] = [
  'UPDATE_DESKTOP_REQUIRED',
  'REDOWNLOAD_PACKAGE_REQUIRED',
  'PACKAGE_CORRUPT_OR_TAMPERED',
  'VERSION_CONFLICT_OR_ACTIVE',
  'DOWNGRADE_REJECTED',
  'LOCAL_RUNTIME_UNAVAILABLE'
]

function makeModule(overrides: Partial<PluginModuleItem> = {}): PluginModuleItem {
  return {
    id: 'engine_classic_light',
    name: '经典轻量语义引擎',
    version: '1.0.0',
    category: 'ai-engine',
    capability_slot: 'base_embedding',
    slot_policy: 'exclusive_required',
    author_code: 'official',
    availability: 'approved',
    total_bytes: 1024 * 1024 * 50,
    install_state: 'active',
    description: '本地图文语义检索核心组件',
    ...overrides
  }
}

describe('Ticket 08: 前端兼容态 UI、双入口恢复与 AC-8 大白话红线门禁', () => {
  it('AC-8: 全部 6 态错误码与兼容提示文案均通过零黑话、零诱导换底座正则红线门禁', () => {
    const rendererDict = getPluginErrorMessages()
    for (const code of ALL_SIX_ERROR_CODES) {
      const sharedMsg = getOfflineImportUserErrorMessage(code)
      expect(sharedMsg.length).toBeGreaterThan(8)
      expect(() => assertPlainLanguageCompatText(sharedMsg)).not.toThrow()

      const uiMsg = rendererDict[code]
      expect(uiMsg).toBeTruthy()
      expect(() => assertPlainLanguageCompatText(uiMsg)).not.toThrow()
    }

    // 校验兼容旧版非阻断文案与业务大白话名称
    const outdatedNotice = getCompatibleOutdatedNoticeMessage([
      {
        resourceId: 'chinese-clip',
        displayName: getPlainResourceDisplayName('chinese-clip'),
        reasons: ['visual_vocab_outdated']
      }
    ])
    expect(() => assertPlainLanguageCompatText(outdatedNotice)).not.toThrow()
    expect(outdatedNotice).toContain('中文图像与画面理解组件')
    expect(outdatedNotice).not.toMatch(/chinese-clip|encoder_id|key_epoch|base_embedding/i)

    // 校验 formatPluginErrorMessage 能准确解析 6 态错误码
    for (const code of ALL_SIX_ERROR_CODES) {
      const formatted = formatPluginErrorMessage(new Error(`[${code}] internal raw detail`))
      expect(() => assertPlainLanguageCompatText(formatted)).not.toThrow()
    }
  })

  it('AC-12c: 有网自动升级期间展示非错误态进度提示，热重载失败展示重启生效提示', () => {
    const { rerender } = render(
      <PluginListItem
        module={makeModule({
          compat_status: 'upgrade_required',
          auto_upgrade_state: 'downloading'
        })}
      />
    )
    const upgradingNotice = screen.getByTestId('compat-auto-upgrading-notice')
    expect(upgradingNotice.textContent).toContain('正在自动升级')
    expect(() => assertPlainLanguageCompatText(upgradingNotice.textContent || '')).not.toThrow()

    rerender(
      <PluginListItem
        module={makeModule({
          compat_status: 'current',
          auto_upgrade_state: 'pending_reload'
        })}
      />
    )
    const reloadNotice = screen.getByTestId('compat-pending-reload-notice')
    expect(reloadNotice.textContent).toContain('重启后生效')
  })

  it('AC-12d: 断网隔离态呈现「重试在线更新」与「导入新版离线插件包」双入口，check_failed 提供手动重试按钮', () => {
    const onRetryOnline = vi.fn()
    const onImportOffline = vi.fn()
    const onRetryCheck = vi.fn()

    const { rerender } = render(
      <PluginListItem
        module={makeModule({
          compat_status: 'upgrade_required',
          auto_upgrade_state: 'failed_retryable'
        })}
        onRetryOnlineUpdate={onRetryOnline}
        onImportOfflinePackage={onImportOffline}
      />
    )

    const retryOnlineBtn = screen.getByTestId('compat-retry-online-update-btn')
    const importOfflineBtn = screen.getByTestId('compat-import-offline-btn')
    fireEvent.click(retryOnlineBtn)
    fireEvent.click(importOfflineBtn)
    expect(onRetryOnline).toHaveBeenCalledWith('engine_classic_light')
    expect(onImportOffline).toHaveBeenCalledTimes(1)

    rerender(
      <PluginListItem
        module={makeModule({
          compat_status: 'check_failed'
        })}
        onRetryCompatCheck={onRetryCheck}
      />
    )
    const checkNotice = screen.getByTestId('compat-check-failed-notice')
    expect(checkNotice.textContent).toContain('自检未完成')
    fireEvent.click(screen.getByTestId('compat-check-failed-retry-btn'))
    expect(onRetryCheck).toHaveBeenCalledWith('engine_classic_light')

    // UPDATE_DESKTOP_REQUIRED 时隐藏「重试在线更新」与「导入新版离线插件包」按钮，避免引导无效重试
    rerender(
      <PluginListItem
        module={makeModule({
          compat_status: 'upgrade_required',
          compat_user_error_code: 'UPDATE_DESKTOP_REQUIRED'
        })}
        onRetryOnlineUpdate={onRetryOnline}
        onImportOfflinePackage={onImportOffline}
      />
    )
    expect(screen.getByTestId('compat-upgrade-required-notice').textContent).toContain(
      '当前软件版本过旧'
    )
    expect(screen.queryByTestId('compat-retry-online-update-btn')).toBeNull()
    expect(screen.queryByTestId('compat-import-offline-btn')).toBeNull()
  })
})
