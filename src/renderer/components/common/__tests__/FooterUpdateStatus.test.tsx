// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, act, within } from '@testing-library/react'
import {
  FooterUpdateStatus,
  getDismissedV3UpdateVersionKey,
  UPDATE_POPOVER_AUTO_HIDE_MS
} from '../FooterUpdateStatus'
import {
  MS_STORE_PDP_URI,
  MS_STORE_WEB_URL,
  type UpdateStatePayload
} from '@/shared/types/update-state'

const mockI18nState = vi.hoisted(() => ({
  activeLanguage: undefined as string | undefined
}))

const mockEditionState = vi.hoisted(() => ({
  isSearchFree: false
}))

vi.mock('@/shared/edition', async importOriginal => {
  const actual = await importOriginal<typeof import('@/shared/edition')>()
  return {
    ...actual,
    getEditionPolicy: () => ({
      ...actual.getEditionPolicy(),
      isSearchFree: mockEditionState.isSearchFree
    })
  }
})

vi.mock('@app/languages', () => ({
  default: {},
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
    activeLanguage: mockI18nState.activeLanguage,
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

vi.mock('@/renderer/lib/external-link', () => ({
  openExternalLink: vi.fn()
}))

vi.mock('@/renderer/lib/marketing-link', () => ({
  ALIGHT_SITE_ORIGIN: 'https://fireflyalight.com',
  getOfficialSiteOrigin: (region?: string) =>
    region === 'intl' ? 'https://www.aifolder.net' : 'https://aifolder.iocn.cn',
  buildOfficialUpdatesUrl: (
    version?: string | null,
    opts?: { region?: string; activeLanguage?: string | null }
  ) => {
    const origin = opts?.region === 'intl' ? 'https://www.aifolder.net' : 'https://aifolder.iocn.cn'
    const lang = opts?.activeLanguage || (opts?.region === 'intl' ? 'en-US' : 'zh-CN')
    const normalized = (version ?? '').trim().replace(/^[vV]+/, '')
    return `${origin}/${lang}/updates${normalized ? `#v${normalized}` : ''}`
  }
}))

import { openExternalLink } from '@/renderer/lib/external-link'

function makeState(overrides: Partial<UpdateStatePayload> = {}): UpdateStatePayload {
  return {
    status: 'downloading',
    currentVersion: '4.1.0',
    latestVersion: '4.2.0',
    minVersion: null,
    isMandatory: false,
    progress: { percent: 42, transferred: 420, total: 1000, bytesPerSecond: 1024 * 512 },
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

describe('FooterUpdateStatus 轻量气泡弹层交互', () => {
  let statusListener: ((state: UpdateStatePayload) => void) | null = null
  let getStateMock: ReturnType<typeof vi.fn>
  let quitAndInstallMock: ReturnType<typeof vi.fn>
  let setAutoUpdateEnabledMock: ReturnType<typeof vi.fn>
  let openFileMock: ReturnType<typeof vi.fn>
  let openExternalMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    window.localStorage.clear()
    mockI18nState.activeLanguage = undefined
    mockEditionState.isSearchFree = false
    statusListener = null
    getStateMock = vi.fn().mockResolvedValue(null)
    quitAndInstallMock = vi.fn().mockResolvedValue(undefined)
    setAutoUpdateEnabledMock = vi.fn().mockResolvedValue(
      makeState({
        status: 'idle',
        autoUpdateEnabled: true
      })
    )
    openFileMock = vi.fn()
    openExternalMock = vi.fn().mockResolvedValue({ success: true })
    ;(globalThis as any).__APP_VERSION__ = '4.1.0'
    ;(window as any).electronAPI = {
      utils: {
        getPlatform: () => 'win32',
        openFileWithDefaultApp: openFileMock,
        openExternal: openExternalMock
      },
      update: {
        getState: getStateMock,
        onStatusChanged: vi.fn((cb: (state: UpdateStatePayload) => void) => {
          statusListener = cb
          return () => {
            statusListener = null
          }
        }),
        quitAndInstall: quitAndInstallMock,
        setAutoUpdateEnabled: setAutoUpdateEnabledMock
      }
    }
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  it('downloading 首次进入自动弹出气泡并在超时后自动消失，点击进度胶囊可再次弹出且可点击「查看更新」', async () => {
    render(<FooterUpdateStatus activeRegion="cn" />)

    // 推送 downloading 状态
    act(() => {
      statusListener?.(makeState({ status: 'downloading', latestVersion: '4.2.0' }))
    })

    // 1. 自动弹出气泡弹层
    expect(screen.getByTestId('footer-update-popover')).toBeInTheDocument()
    expect(screen.getByText('正在后台下载新版本')).toBeInTheDocument()

    // 2. 下载进度高频刷新不应重置自动消失定时器
    act(() => {
      vi.advanceTimersByTime(UPDATE_POPOVER_AUTO_HIDE_MS / 2)
      statusListener?.(
        makeState({
          status: 'downloading',
          latestVersion: '4.2.0',
          progress: { percent: 68, transferred: 680, total: 1000, bytesPerSecond: 1024 * 1024 }
        })
      )
    })
    expect(screen.getByTestId('footer-update-popover')).toBeInTheDocument()

    // 再过剩余一半时间，气泡自动收起
    act(() => {
      vi.advanceTimersByTime(UPDATE_POPOVER_AUTO_HIDE_MS / 2)
    })
    expect(screen.queryByTestId('footer-update-popover')).not.toBeInTheDocument()

    // 3. 点击 Footer 进度胶囊后再次弹出，且手动展开不会自动消失
    const badge = screen.getByTestId('footer-update-downloading-badge')
    fireEvent.click(badge)
    expect(screen.getByTestId('footer-update-popover')).toBeInTheDocument()

    act(() => {
      vi.advanceTimersByTime(UPDATE_POPOVER_AUTO_HIDE_MS * 2)
    })
    expect(screen.getByTestId('footer-update-popover')).toBeInTheDocument()

    // 4. 点击「查看更新」跳转到对应区域与版本的官网更新日志
    const viewBtn = screen.getByRole('button', { name: /查看更新/ })
    fireEvent.click(viewBtn)
    expect(openExternalLink).toHaveBeenCalledWith('https://aifolder.iocn.cn/zh-CN/updates#v4.2.0')
  })

  it('鼠标悬停气泡期间暂停自动消失，移出后继续倒计时收起', () => {
    render(<FooterUpdateStatus activeRegion="intl" />)

    act(() => {
      statusListener?.(makeState({ status: 'downloading', latestVersion: '4.2.0' }))
    })

    const popover = screen.getByTestId('footer-update-popover')
    fireEvent.mouseEnter(popover)

    act(() => {
      vi.advanceTimersByTime(UPDATE_POPOVER_AUTO_HIDE_MS * 2)
    })
    expect(screen.getByTestId('footer-update-popover')).toBeInTheDocument()

    fireEvent.mouseLeave(popover)
    act(() => {
      vi.advanceTimersByTime(UPDATE_POPOVER_AUTO_HIDE_MS)
    })
    expect(screen.queryByTestId('footer-update-popover')).not.toBeInTheDocument()
  })

  it('downloaded 态自动弹出气泡，含「查看更新」「下次启动生效」「立即重启更新」，点击外部可收起', () => {
    render(<FooterUpdateStatus activeRegion="intl" />)

    act(() => {
      statusListener?.(makeState({ status: 'downloaded', latestVersion: '4.2.0' }))
    })

    expect(screen.getByTestId('footer-update-popover')).toBeInTheDocument()
    expect(screen.getByText('新版本已就绪')).toBeInTheDocument()

    // 查看更新（国际版域名）
    fireEvent.click(screen.getByRole('button', { name: /查看更新/ }))
    expect(openExternalLink).toHaveBeenCalledWith('https://www.aifolder.net/en-US/updates#v4.2.0')

    // 点击「下次启动生效」收起
    fireEvent.click(screen.getByRole('button', { name: /下次启动生效/ }))
    expect(screen.queryByTestId('footer-update-popover')).not.toBeInTheDocument()

    // 点击 Footer 就绪胶囊重新弹出
    fireEvent.click(screen.getByTestId('footer-update-ready-badge'))
    expect(screen.getByTestId('footer-update-popover')).toBeInTheDocument()

    // 点击「立即重启更新」触发 quitAndInstall
    const popover = screen.getByTestId('footer-update-popover')
    const restartBtn = within(popover).getByRole('button', { name: /立即重启更新/ })
    fireEvent.click(restartBtn)
    expect(quitAndInstallMock).toHaveBeenCalledTimes(1)

    // 点击气泡外部区域收起
    fireEvent.mouseDown(document.body)
    expect(screen.queryByTestId('footer-update-popover')).not.toBeInTheDocument()
  })

  it('macOS/Linux 下载就绪态在气泡内展示「打开安装包完成更新」并调用 openFileWithDefaultApp', () => {
    ;(window as any).electronAPI.utils.getPlatform = () => 'darwin'
    render(<FooterUpdateStatus activeRegion="cn" />)

    act(() => {
      statusListener?.(
        makeState({
          status: 'downloaded',
          latestVersion: '4.2.0',
          downloadedFilePath: '/tmp/firefly.dmg'
        })
      )
    })

    const openPkgBtn = screen.getByRole('button', { name: /打开安装包完成更新/ })
    fireEvent.click(openPkgBtn)
    expect(openFileMock).toHaveBeenCalledWith('/tmp/firefly.dmg')
  })

  it('强更态（isMandatory=true）不在 Footer 弹出气泡，交由 UpdateNotification 全屏遮罩承接', () => {
    render(<FooterUpdateStatus activeRegion="cn" />)

    act(() => {
      statusListener?.(makeState({ isMandatory: true, status: 'downloading' }))
    })

    expect(screen.queryByTestId('footer-update-popover')).not.toBeInTheDocument()
  })

  it('挂载时 getState() 直接返回 downloading 时自动弹出气泡并在超时后自动收起', async () => {
    getStateMock.mockResolvedValueOnce(
      makeState({
        status: 'downloading',
        latestVersion: 'v4.2.0',
        progress: { percent: 42.6789, transferred: 426, total: 1000, bytesPerSecond: 1024 * 256 }
      })
    )

    render(<FooterUpdateStatus activeRegion="cn" />)

    await act(async () => {
      await Promise.resolve()
    })

    const popover = screen.getByTestId('footer-update-popover')
    expect(popover).toBeInTheDocument()
    // 浮点进度应四舍五入显示 43% 且版本号不重复 v 前缀
    expect(within(popover).getByText('43%')).toBeInTheDocument()
    expect(popover.textContent).toContain('v4.2.0')
    expect(popover.textContent).not.toContain('vv4.2.0')

    act(() => {
      vi.advanceTimersByTime(UPDATE_POPOVER_AUTO_HIDE_MS)
    })
    expect(screen.queryByTestId('footer-update-popover')).not.toBeInTheDocument()
  })

  it('悬停气泡时点击关闭导致卸载（未触发 mouseLeave），后续状态跃迁仍可正常自动收起', () => {
    render(<FooterUpdateStatus activeRegion="cn" />)

    act(() => {
      statusListener?.(makeState({ status: 'downloading', latestVersion: '4.2.0' }))
    })

    const popover = screen.getByTestId('footer-update-popover')
    fireEvent.mouseEnter(popover)
    fireEvent.click(within(popover).getByRole('button', { name: '关闭' }))
    expect(screen.queryByTestId('footer-update-popover')).not.toBeInTheDocument()

    // 状态跃迁为 downloaded 自动弹出，isHoveringPopover 必须已归零，6s 后能正常自动收起
    act(() => {
      statusListener?.(makeState({ status: 'downloaded', latestVersion: '4.2.0' }))
    })
    expect(screen.getByTestId('footer-update-popover')).toBeInTheDocument()

    act(() => {
      vi.advanceTimersByTime(UPDATE_POPOVER_AUTO_HIDE_MS)
    })
    expect(screen.queryByTestId('footer-update-popover')).not.toBeInTheDocument()
  })

  it('按 Escape 键可收起气泡，且切换非默认语言（ja-JP）时「查看更新」透传 activeLanguage', () => {
    mockI18nState.activeLanguage = 'ja-JP'
    render(<FooterUpdateStatus activeRegion="intl" />)

    act(() => {
      statusListener?.(makeState({ status: 'downloading', latestVersion: '4.2.0' }))
    })

    expect(screen.getByTestId('footer-update-popover')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /查看更新/ }))
    expect(openExternalLink).toHaveBeenCalledWith('https://www.aifolder.net/ja-JP/updates#v4.2.0')

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('footer-update-popover')).not.toBeInTheDocument()
  })

  it('慢返回的 getState() 不会覆盖已先到达的 onStatusChanged 推送状态', async () => {
    let resolveInitial: ((val: UpdateStatePayload) => void) | null = null
    getStateMock.mockImplementationOnce(
      () =>
        new Promise<UpdateStatePayload>(resolve => {
          resolveInitial = resolve
        })
    )

    render(<FooterUpdateStatus activeRegion="cn" />)

    act(() => {
      statusListener?.(makeState({ status: 'downloaded', latestVersion: '4.2.0' }))
    })
    expect(screen.getByText('新版本已就绪')).toBeInTheDocument()

    await act(async () => {
      resolveInitial?.(makeState({ status: 'downloading', latestVersion: '4.2.0' }))
      await Promise.resolve()
    })
    expect(screen.getByText('新版本已就绪')).toBeInTheDocument()
    expect(screen.queryByText('正在后台下载新版本')).not.toBeInTheDocument()
  })

  it('AC-2: standalone + autoUpdateEnabled=true 时物理屏蔽 V3 胶囊（即使存在更高 nextVersion）', () => {
    render(
      <FooterUpdateStatus
        activeRegion="cn"
        nextVersion={{ version: '4.5.0', releaseNotes: ['重要更新'] }}
      />
    )

    for (const status of ['idle', 'not-available', 'error'] as const) {
      act(() => {
        statusListener?.(makeState({ status, autoUpdateEnabled: true }))
      })
      expect(screen.queryByTestId('footer-update-v3-badge')).not.toBeInTheDocument()
    }
  })

  it('AC-4 & AC-5: standalone + autoUpdateEnabled=false 点击 V3 胶囊即消失并按渠道持久化，点击「启动自动更新」非阻塞关闭弹窗', async () => {
    render(
      <FooterUpdateStatus
        activeRegion="cn"
        nextVersion={{ version: '4.5.0', releaseNotes: ['新增性能优化'] }}
      />
    )

    act(() => {
      statusListener?.(makeState({ status: 'idle', autoUpdateEnabled: false }))
    })

    const v3Badge = screen.getByTestId('footer-update-v3-badge')
    expect(v3Badge).toHaveTextContent('发现新版本 v4.5.0')

    // 点击 V3 胶囊：胶囊立即消失并写入 standalone 隔离键，弹出更新日志弹窗
    fireEvent.click(v3Badge)
    expect(screen.queryByTestId('footer-update-v3-badge')).not.toBeInTheDocument()
    expect(window.localStorage.getItem(getDismissedV3UpdateVersionKey('standalone'))).toBe('4.5.0')

    expect(screen.getByText('萤核智能文件夹 - 更新日志')).toBeInTheDocument()
    expect(screen.getByText('新增性能优化')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: '关闭' }).length).toBeGreaterThanOrEqual(1)
    expect(screen.getByRole('button', { name: /去官网下载新版/ })).toBeInTheDocument()

    const enableBtn = screen.getByRole('button', { name: /启动自动更新/ })
    await act(async () => {
      fireEvent.click(enableBtn)
      await Promise.resolve()
    })

    expect(setAutoUpdateEnabledMock).toHaveBeenCalledWith(true, { triggerCheck: true })
    expect(screen.queryByText('萤核智能文件夹 - 更新日志')).not.toBeInTheDocument()
  })

  it('AC-4: 「启动自动更新」IPC 失败时展示内联错误、不关闭弹窗并回滚清除已读标记', async () => {
    setAutoUpdateEnabledMock.mockRejectedValueOnce(new Error('save failed'))

    render(
      <FooterUpdateStatus
        activeRegion="cn"
        nextVersion={{ version: '4.5.0', releaseNotes: ['修复问题'] }}
      />
    )

    act(() => {
      statusListener?.(makeState({ status: 'idle', autoUpdateEnabled: false }))
    })

    fireEvent.click(screen.getByTestId('footer-update-v3-badge'))
    expect(window.localStorage.getItem(getDismissedV3UpdateVersionKey('standalone'))).toBe('4.5.0')

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /启动自动更新/ }))
      await Promise.resolve()
    })

    expect(screen.getByText('开启自动更新失败，请稍后重试')).toBeInTheDocument()
    expect(screen.getByText('萤核智能文件夹 - 更新日志')).toBeInTheDocument()
    // 已读标记被回滚清除，胶囊恢复
    expect(window.localStorage.getItem(getDismissedV3UpdateVersionKey('standalone'))).toBeNull()
    expect(screen.getByTestId('footer-update-v3-badge')).toBeInTheDocument()
  })

  it('AC-4: 首帧 appUpdateState=null 晚到就绪后按渠道恢复 localStorage 已读态（同版本不复活，更高版本重现）', () => {
    window.localStorage.setItem(getDismissedV3UpdateVersionKey('standalone'), '4.5.0')

    const { rerender } = render(
      <FooterUpdateStatus
        activeRegion="cn"
        nextVersion={{ version: '4.5.0', releaseNotes: ['旧版说明'] }}
      />
    )

    // 首帧 null 静默
    expect(screen.queryByTestId('footer-update-v3-badge')).not.toBeInTheDocument()

    // 晚到就绪，已读同版本不复活
    act(() => {
      statusListener?.(makeState({ status: 'idle', autoUpdateEnabled: false }))
    })
    expect(screen.queryByTestId('footer-update-v3-badge')).not.toBeInTheDocument()

    // 更高版本发布后重新出现
    rerender(
      <FooterUpdateStatus
        activeRegion="cn"
        nextVersion={{ version: '4.6.0', releaseNotes: ['新版说明'] }}
      />
    )
    expect(screen.getByTestId('footer-update-v3-badge')).toHaveTextContent('发现新版本 v4.6.0')
  })

  it('AC-4: v3-capsule 弹窗打开期间状态切换为 autoUpdateEnabled=true 或 downloading 时自动收口关闭', () => {
    render(
      <FooterUpdateStatus
        activeRegion="cn"
        nextVersion={{ version: '4.5.0', releaseNotes: ['日志'] }}
      />
    )

    act(() => {
      statusListener?.(makeState({ status: 'idle', autoUpdateEnabled: false }))
    })

    fireEvent.click(screen.getByTestId('footer-update-v3-badge'))
    expect(screen.getByText('萤核智能文件夹 - 更新日志')).toBeInTheDocument()

    act(() => {
      statusListener?.(makeState({ status: 'idle', autoUpdateEnabled: true }))
    })
    expect(screen.queryByText('萤核智能文件夹 - 更新日志')).not.toBeInTheDocument()
  })

  it('AC-6: MSIX 渠道仅消费 msixVersion，弹窗仅含「关闭」与「前往 Microsoft Store 更新」（失败回退网页链接），零官网下载与自动更新', async () => {
    openExternalMock.mockResolvedValueOnce({ success: false })

    render(
      <FooterUpdateStatus
        activeRegion="cn"
        nextVersion={{
          version: '4.6.0',
          msixVersion: '4.5.0',
          releaseNotes: ['Standalone 4.6.0 专属日志']
        }}
      />
    )

    act(() => {
      statusListener?.(
        makeState({
          status: 'idle',
          distributionChannel: 'msix',
          managedByStore: true,
          autoUpdateEnabled: false
        })
      )
    })

    const badge = screen.getByTestId('footer-update-v3-badge')
    expect(badge).toHaveTextContent('发现新版本 v4.5.0')
    expect(screen.queryByTestId('footer-update-popover')).not.toBeInTheDocument()

    fireEvent.click(badge)
    expect(screen.queryByTestId('footer-update-v3-badge')).not.toBeInTheDocument()
    expect(window.localStorage.getItem(getDismissedV3UpdateVersionKey('msix'))).toBe('4.5.0')

    // 错位窗口（msixVersion !== version 且无 msixReleaseNotes）展示商店降级文案
    expect(
      screen.getByText('应用商店已发布新版本，请前往商店查看更新说明并升级')
    ).toBeInTheDocument()
    expect(screen.queryByText('Standalone 4.6.0 专属日志')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /去官网下载新版/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /启动自动更新/ })).not.toBeInTheDocument()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /前往 Microsoft Store 更新/ }))
      await Promise.resolve()
    })

    expect(openExternalMock).toHaveBeenCalledWith(MS_STORE_PDP_URI)
    expect(openExternalLink).toHaveBeenCalledWith(MS_STORE_WEB_URL)
  })

  it('AC-6: Flatpak 渠道按 flatpakVersion 展示 V3 胶囊，弹窗正文附系统软件中心提示且仅含「知道了」按钮', () => {
    render(
      <FooterUpdateStatus
        activeRegion="intl"
        nextVersion={{
          version: '4.5.0',
          flatpakVersion: '4.5.0',
          flatpakReleaseNotes: ['Flatpak 优化']
        }}
      />
    )

    act(() => {
      statusListener?.(
        makeState({
          status: 'idle',
          distributionChannel: 'flatpak',
          managedByStore: true,
          autoUpdateEnabled: false
        })
      )
    })

    fireEvent.click(screen.getByTestId('footer-update-v3-badge'))
    expect(screen.getByText('Flatpak 优化')).toBeInTheDocument()
    expect(screen.getByText('请通过系统软件中心或 Flatpak 获取此版本更新')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '知道了' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /去官网下载新版/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /启动自动更新/ })).not.toBeInTheDocument()
  })

  it('动作时反拉: macOS/Linux 直播 downloaded（空路径）点击安装包通过 getState() 反拉并打开；空路径或失败不调 openFileWithDefaultApp', async () => {
    ;(window as any).electronAPI.utils.getPlatform = () => 'darwin'
    getStateMock.mockResolvedValueOnce(null).mockResolvedValueOnce(
      makeState({
        status: 'downloaded',
        latestVersion: '4.2.0',
        downloadedFilePath: '/tmp/firefly-live.dmg'
      })
    )

    render(<FooterUpdateStatus activeRegion="cn" />)

    act(() => {
      statusListener?.(
        makeState({
          status: 'downloaded',
          latestVersion: '4.2.0',
          downloadedFilePath: null
        })
      )
    })

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /打开安装包完成更新/ }))
      await Promise.resolve()
    })
    expect(openFileMock).toHaveBeenCalledWith('/tmp/firefly-live.dmg')

    // 模拟路径缺失与反拉抛错
    openFileMock.mockClear()
    getStateMock.mockRejectedValueOnce(new Error('ipc error'))
    act(() => {
      statusListener?.(
        makeState({
          status: 'downloaded',
          latestVersion: '4.3.0',
          downloadedFilePath: null
        })
      )
    })

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /打开安装包完成更新/ }))
      await Promise.resolve()
    })
    expect(openFileMock).not.toHaveBeenCalled()
    expect(screen.getByText('未找到安装包，请重新下载')).toBeInTheDocument()
  })

  it('Alight (isSearchFree=true) 下点击「查看更新」直跳 https://fireflyalight.com', () => {
    mockEditionState.isSearchFree = true
    render(<FooterUpdateStatus activeRegion="cn" />)

    act(() => {
      statusListener?.(makeState({ status: 'downloading', latestVersion: '4.3.1' }))
    })

    const viewBtn = screen.getByRole('button', { name: /查看更新/ })
    fireEvent.click(viewBtn)
    expect(openExternalLink).toHaveBeenCalledWith('https://fireflyalight.com')
  })
})
