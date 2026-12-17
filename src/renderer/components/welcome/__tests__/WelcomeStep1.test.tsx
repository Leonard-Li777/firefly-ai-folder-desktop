/**
 * @vitest-environment jsdom
 */
import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, fireEvent, waitFor, act, cleanup } from '@testing-library/react'
import {
  _resetAppRegionStoreForTesting,
  applyAppRegionStateSnapshot
} from '../../../lib/app-region'

const mockChangeLanguage = vi.fn().mockResolvedValue(undefined)
let mockActiveLanguage = 'zh-CN'

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({
    t: (s: string) => s,
    changeLanguage: mockChangeLanguage,
    activeLanguage: mockActiveLanguage
  })
}))

vi.mock('@src/languages', () => ({
  default: { activeLanguage: 'zh-CN' },
  i18nScope: { activeLanguage: 'zh-CN' }
}))

import { useSettingsStore } from '../../../stores/settings-store'
import { WelcomeStep1 } from '../WelcomeStep1'

describe('WelcomeStep1 国际版默认英文与延迟水合兜底 (Ticket 04)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockActiveLanguage = 'zh-CN'
    _resetAppRegionStoreForTesting()
    useSettingsStore.setState({ config: {} as any })
  })

  afterEach(() => {
    cleanup()
    _resetAppRegionStoreForTesting()
    delete (window as any).__APP_REGION__
    delete (window as any).electronAPI
  })

  it('activeRegion === "intl" 且未配置 DEFAULT_LANGUAGE 时，默认选中 en-US 并同步试用语言', async () => {
    applyAppRegionStateSnapshot({ activeRegion: 'intl', hydrated: true })

    const { getByTestId } = render(<WelcomeStep1 onNext={vi.fn()} />)
    const enRadio = getByTestId('welcome-lang-en-US').querySelector('input, button[role="radio"]')
    expect(
      enRadio?.getAttribute('aria-checked') ?? (enRadio as HTMLInputElement)?.checked
    ).toBeTruthy()
    await waitFor(() => {
      expect(mockChangeLanguage).toHaveBeenCalledWith('en-US')
    })
  })

  it('activeRegion === "cn" 且未配置 DEFAULT_LANGUAGE 时，默认选中 zh-CN', () => {
    applyAppRegionStateSnapshot({ activeRegion: 'cn', hydrated: true })

    const { getByTestId } = render(<WelcomeStep1 onNext={vi.fn()} />)
    const zhRadio = getByTestId('welcome-lang-zh-CN').querySelector('input, button[role="radio"]')
    expect(
      zhRadio?.getAttribute('aria-checked') ?? (zhRadio as HTMLInputElement)?.checked
    ).toBeTruthy()
  })

  it('settingsStore 延迟水合且用户未手动切换语言时同步一次初始语种；若用户已手动切换则严禁覆盖用户选择', async () => {
    applyAppRegionStateSnapshot({ activeRegion: 'intl', hydrated: true })

    const { getByTestId } = render(<WelcomeStep1 onNext={vi.fn()} />)
    // 延迟水合 DEFAULT_LANGUAGE = 'ja-JP' -> 尚未手动切换，应同步一次
    act(() => {
      useSettingsStore.setState({
        config: { DEFAULT_LANGUAGE: 'ja-JP' } as any
      })
    })
    await waitFor(() => {
      expect(mockChangeLanguage).toHaveBeenCalledWith('ja-JP')
    })

    // 用户手动切换为 fr-FR 后，即使 store 再次变更也不得覆盖
    fireEvent.click(getByTestId('welcome-lang-fr-FR'))
    await waitFor(() => {
      expect(mockChangeLanguage).toHaveBeenCalledWith('fr-FR')
    })
    mockChangeLanguage.mockClear()

    act(() => {
      useSettingsStore.setState({
        config: { DEFAULT_LANGUAGE: 'zh-CN' } as any
      })
    })
    await Promise.resolve()
    expect(mockChangeLanguage).not.toHaveBeenCalledWith('zh-CN')
  })
})
