/**
 * @vitest-environment jsdom
 */
import React from 'react'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, act } from '@testing-library/react'
import '@testing-library/jest-dom'

vi.mock('@app/languages', () => ({
  t: (text: string) => text,
  default: { t: (text: string) => text, activeLanguage: 'zh' }
}))

vi.mock('../interface-settings', () => ({
  InterfaceSettings: () => <div data-testid="mock-interface-settings">Interface</div>
}))

vi.mock('../external-api-settings', () => ({
  ExternalApiSettingsTab: () => <div data-testid="mock-external-api-settings">ExternalApi</div>
}))

import { SettingsCategory } from '@firefly/types'
import { SETTINGS_COMPONENT_MAP } from '../settings-component-map'
import { SystemSettingsDialog } from '../SystemSettingsDialog'
import { useSettingsStore } from '../../../stores/settings-store'
import {
  loadSystemSettingsDialog,
  prefetchSystemSettingsDialog,
  resetPluginAndSystemSettingsPrefetchForTest
} from '../../../lib/plugin-and-system-settings-prefetch'

const REACT_LAZY_TYPE = Symbol.for('react.lazy')

describe('SystemSettingsDialog 首开性能与按需懒加载回归测试', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetPluginAndSystemSettingsPrefetchForTest()
    useSettingsStore.setState({
      isSystemSettingsOpen: false,
      currentCategory: SettingsCategory.INTERFACE,
      error: null,
      validationResult: null
    })
  })

  it('SETTINGS_COMPONENT_MAP 仅默认界面面板保持同步，其余重型全局面板均为 React.lazy', () => {
    expect((SETTINGS_COMPONENT_MAP.interface as any)?.$$typeof).not.toBe(REACT_LAZY_TYPE)

    const lazyKeys = [
      'storage_energy',
      'ai_engine_config',
      'tts_moss',
      'tts_m5',
      'analysis_ignore_rules',
      'unit_recognition',
      'external_api',
      'generic_plugin_settings'
    ]
    for (const key of lazyKeys) {
      expect(SETTINGS_COMPONENT_MAP[key]).toBeDefined()
      expect((SETTINGS_COMPONENT_MAP[key] as any)?.$$typeof).toBe(REACT_LAZY_TYPE)
    }
  })

  it('直接定位到非默认分类打开时，仅挂载目标分类而不提前挂载 interface 面板', async () => {
    act(() => {
      useSettingsStore.setState({
        isSystemSettingsOpen: true,
        currentCategory: SettingsCategory.EXTERNAL_API
      })
    })

    render(<SystemSettingsDialog />)
    expect(await screen.findByTestId('mock-external-api-settings')).toBeInTheDocument()
    expect(screen.queryByTestId('mock-interface-settings')).not.toBeInTheDocument()
  })

  it('prefetchSystemSettingsDialog 与 loadSystemSettingsDialog 共享同一幂等 Promise', async () => {
    prefetchSystemSettingsDialog()
    const p1 = loadSystemSettingsDialog()
    const p2 = loadSystemSettingsDialog()
    expect(p1).toBe(p2)
    const mod = await p1
    expect(mod.default).toBeDefined()
  })
})
