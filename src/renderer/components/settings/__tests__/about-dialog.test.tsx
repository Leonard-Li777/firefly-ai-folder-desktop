// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { AboutDialog } from '../about-dialog'
import { useConfigStore } from '../../../stores/config-store'
import {
  MS_STORE_PDP_URI,
  MS_STORE_WEB_URL,
  type UpdateStatePayload
} from '../../../../shared/types/update-state'
import { getDismissedV3UpdateVersionKey } from '../../common/FooterUpdateStatus'

const mockAudienceState = vi.hoisted(() => ({
  activeRegion: 'cn' as 'cn' | 'intl',
  activeLanguage: 'zh-CN'
}))

vi.mock('@app/languages', () => ({
  default: {},
  i18nScope: {},
  t: (str: string, vars?: Record<string, unknown>) => {
    if (!vars) return str
    let res = str
    for (const [k, v] of Object.entries(vars)) {
      res = res.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v))
    }
    return res
  }
}))

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({
    activeLanguage: mockAudienceState.activeLanguage,
    t: (str: string, vars?: Record<string, unknown>) => {
      if (!vars) return str
      let res = str
      for (const [k, v] of Object.entries(vars)) {
        res = res.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v))
      }
      return res
    }
  })
}))

vi.mock('../../../lib/app-region', () => ({
  useAppRegion: () => ({ activeRegion: mockAudienceState.activeRegion })
}))

vi.mock('../../../lib/external-link', () => ({
  openExternalLink: vi.fn()
}))

vi.mock('../../../lib/marketing-link', () => ({
  getOfficialSiteDomain: () => 'https://aifolder.iocn.cn',
  getOfficialSiteOrigin: (region?: string) =>
    region === 'intl' ? 'https://www.aifolder.net' : 'https://aifolder.iocn.cn',
  getSupportEmail: () => 'support@example.com',
  getTelegramChannelUrl: () => 'https://t.me/test',
  GITHUB_REPO_URL: 'https://github.com/example/repo',
  TELEGRAM_OFFICIAL_HANDLE: '@test',
  TELEGRAM_OFFICIAL_URL: 'https://t.me/test_official',
  ZHIHU_COMMUNITY_URL: 'https://zhihu.com/test'
}))

import { openExternalLink } from '../../../lib/external-link'

function makeState(overrides: Partial<UpdateStatePayload> = {}): UpdateStatePayload {
  return {
    status: 'idle',
    currentVersion: '4.1.0',
    latestVersion: null,
    minVersion: null,
    isMandatory: false,
    progress: null,
    error: null,
    currentTrack: 'r2',
    downloadedFilePath: null,
    releaseNotes: null,
    releaseDate: null,
    distributionChannel: 'standalone',
    managedByStore: false,
    autoUpdateEnabled: true,
    ...overrides
  }
}

describe('AboutDialog 自动更新开关与更新日志回看入口', () => {
  let statusListener: ((state: UpdateStatePayload) => void) | null = null
  let getStateMock: ReturnType<typeof vi.fn>
  let checkMock: ReturnType<typeof vi.fn>
  let downloadMock: ReturnType<typeof vi.fn>
  let setAutoUpdateEnabledMock: ReturnType<typeof vi.fn>
  let openExternalMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.clearAllMocks()
    window.localStorage.clear()
    mockAudienceState.activeRegion = 'cn'
    mockAudienceState.activeLanguage = 'zh-CN'
    statusListener = null
    ;(globalThis as any).__APP_VERSION__ = '4.1.0'
    useConfigStore.setState({ config: null as any })

    getStateMock = vi.fn().mockResolvedValue(makeState())
    checkMock = vi.fn().mockResolvedValue(makeState({ status: 'not-available' }))
    downloadMock = vi.fn().mockResolvedValue(true)
    setAutoUpdateEnabledMock = vi.fn(async (enabled: boolean) =>
      makeState({ autoUpdateEnabled: enabled })
    )
    openExternalMock = vi.fn().mockResolvedValue({ success: true })
    ;(window as any).electronAPI = {
      getOmniVersion: vi.fn().mockResolvedValue('1.0.0'),
      utils: {
        openExternal: openExternalMock
      },
      update: {
        getState: getStateMock,
        check: checkMock,
        download: downloadMock,
        quitAndInstall: vi.fn().mockResolvedValue(true),
        setAutoUpdateEnabled: setAutoUpdateEnabledMock,
        onStatusChanged: vi.fn((cb: (state: UpdateStatePayload) => void) => {
          statusListener = cb
          return () => {
            statusListener = null
          }
        })
      }
    }
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('AC-2 & AC-5: standalone 渲染「启用自动更新」勾选框，切换触发 setAutoUpdateEnabled(next, { triggerCheck: false }) 且并发期间禁用', async () => {
    let resolveToggle!: (state: UpdateStatePayload) => void
    setAutoUpdateEnabledMock.mockImplementationOnce(
      () =>
        new Promise<UpdateStatePayload>(resolve => {
          resolveToggle = resolve
        })
    )

    render(<AboutDialog open={true} onOpenChange={vi.fn()} />)

    const checkbox = (await screen.findByLabelText('启用自动更新')) as HTMLInputElement
    expect(checkbox.checked).toBe(true)
    expect(checkbox.disabled).toBe(false)

    fireEvent.click(checkbox)
    expect(setAutoUpdateEnabledMock).toHaveBeenCalledWith(false, { triggerCheck: false })
    expect(checkbox.disabled).toBe(true)

    await act(async () => {
      resolveToggle(makeState({ autoUpdateEnabled: false }))
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(checkbox.disabled).toBe(false)
      expect(checkbox.checked).toBe(false)
    })
  })

  it('保存失败保留原勾选态并展示错误反馈；后续收到 downloading 广播自动清理陈旧 latest/error 反馈', async () => {
    setAutoUpdateEnabledMock.mockRejectedValueOnce(new Error('disk error'))

    render(<AboutDialog open={true} onOpenChange={vi.fn()} />)

    const checkbox = (await screen.findByLabelText('启用自动更新')) as HTMLInputElement
    expect(checkbox.checked).toBe(true)

    fireEvent.click(checkbox)

    await waitFor(() => {
      expect(screen.getByText('更新设置保存失败，请稍后重试')).toBeInTheDocument()
    })
    expect(checkbox.checked).toBe(true)

    // 收到 downloading 广播，清理陈旧的 error 反馈
    act(() => {
      statusListener?.(
        makeState({
          status: 'downloading',
          progress: { percent: 30, transferred: 30, total: 100, bytesPerSecond: 100 }
        })
      )
    })
    expect(screen.queryByText('更新设置保存失败，请稍后重试')).not.toBeInTheDocument()
  })

  it('AC-6: MSIX / Flatpak 及 standalone+managedByStore=true 与首帧 null 均不渲染「启用自动更新」勾选框', async () => {
    // 1. 首帧 null（pending promise）
    getStateMock.mockImplementationOnce(() => new Promise(() => {}))
    const { unmount } = render(<AboutDialog open={true} onOpenChange={vi.fn()} />)
    expect(screen.queryByLabelText('启用自动更新')).not.toBeInTheDocument()
    unmount()

    // 2. MSIX
    getStateMock.mockResolvedValueOnce(
      makeState({
        distributionChannel: 'msix',
        managedByStore: true,
        autoUpdateEnabled: false
      })
    )
    const msixView = render(<AboutDialog open={true} onOpenChange={vi.fn()} />)
    await screen.findByText('当前版本由应用商店管理更新')
    expect(screen.queryByLabelText('启用自动更新')).not.toBeInTheDocument()
    msixView.unmount()

    // 3. Flatpak
    getStateMock.mockResolvedValueOnce(
      makeState({
        distributionChannel: 'flatpak',
        managedByStore: true,
        autoUpdateEnabled: false
      })
    )
    const flatpakView = render(<AboutDialog open={true} onOpenChange={vi.fn()} />)
    await screen.findByText('当前版本由应用商店管理更新')
    expect(screen.queryByLabelText('启用自动更新')).not.toBeInTheDocument()
    flatpakView.unmount()

    // 4. standalone + managedByStore=true（Fail-Closed 门禁）
    getStateMock.mockResolvedValueOnce(
      makeState({
        distributionChannel: 'standalone',
        managedByStore: true,
        autoUpdateEnabled: false
      })
    )
    const failClosedView = render(<AboutDialog open={true} onOpenChange={vi.fn()} />)
    await screen.findByText('当前版本由应用商店管理更新')
    expect(screen.queryByLabelText('启用自动更新')).not.toBeInTheDocument()
    failClosedView.unmount()
  })

  it('AC-4: standalone + autoUpdateEnabled=true 通过「查看更新日志」以 about-review 打开时保持打开、仅渲染单按钮「关闭」且不写 localStorage 已读', async () => {
    useConfigStore.setState({
      config: {
        nextVersion: {
          version: '4.2.0',
          releaseNotes: ['新特性 A']
        }
      } as any
    })
    getStateMock.mockResolvedValueOnce(makeState({ autoUpdateEnabled: true }))

    render(<AboutDialog open={true} onOpenChange={vi.fn()} />)

    const viewChangelogBtn = await screen.findByRole('button', { name: /查看更新日志/ })
    fireEvent.click(viewChangelogBtn)

    expect(await screen.findByText('萤核智能文件夹 - 更新日志')).toBeInTheDocument()
    expect(screen.getByText('新特性 A')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /去官网下载新版/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /启动自动更新/ })).not.toBeInTheDocument()
    // 不写已读 localStorage
    expect(window.localStorage.getItem(getDismissedV3UpdateVersionKey('standalone'))).toBeNull()
  })

  it('AC-6: MSIX 通过「查看更新日志」以 about-review 打开时仅含「关闭」与「前往 Microsoft Store 更新」且失败回退网页链接', async () => {
    openExternalMock.mockResolvedValueOnce({ success: false })
    useConfigStore.setState({
      config: {
        NEXT_VERSION: {
          version: '4.3.0',
          msixVersion: '4.2.0',
          msixReleaseNotes: ['MSIX 4.2.0 更新日志']
        }
      } as any
    })
    getStateMock.mockResolvedValueOnce(
      makeState({
        distributionChannel: 'msix',
        managedByStore: true,
        autoUpdateEnabled: false
      })
    )

    render(<AboutDialog open={true} onOpenChange={vi.fn()} />)

    const viewChangelogBtn = await screen.findByRole('button', { name: /查看更新日志/ })
    fireEvent.click(viewChangelogBtn)

    expect(await screen.findByText('MSIX 4.2.0 更新日志')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /去官网下载新版/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /启动自动更新/ })).not.toBeInTheDocument()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /前往 Microsoft Store 更新/ }))
      await Promise.resolve()
    })

    expect(openExternalMock).toHaveBeenCalledWith(MS_STORE_PDP_URI)
    expect(openExternalLink).toHaveBeenCalledWith(MS_STORE_WEB_URL)
  })

  it('社群分流统一口径：海外+中文展示中文社群频道，海外+英文切换为 Telegram 国际频道', async () => {
    mockAudienceState.activeRegion = 'intl'
    mockAudienceState.activeLanguage = 'zh-CN'
    const { unmount } = render(<AboutDialog open={true} onOpenChange={vi.fn()} />)
    expect(await screen.findByText('Telegram 中文频道')).toBeInTheDocument()
    expect(screen.queryByText('Telegram 国际频道')).not.toBeInTheDocument()
    unmount()

    mockAudienceState.activeRegion = 'intl'
    mockAudienceState.activeLanguage = 'en-US'
    render(<AboutDialog open={true} onOpenChange={vi.fn()} />)
    expect(await screen.findByText('Telegram 国际频道')).toBeInTheDocument()
    expect(screen.queryByText('Telegram 中文频道')).not.toBeInTheDocument()
  })
})
