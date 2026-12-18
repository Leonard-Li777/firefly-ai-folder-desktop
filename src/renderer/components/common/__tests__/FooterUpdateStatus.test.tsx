// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, act, within } from '@testing-library/react'
import { FooterUpdateStatus, UPDATE_POPOVER_AUTO_HIDE_MS } from '../FooterUpdateStatus'
import type { UpdateStatePayload } from '@/shared/types/update-state'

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
  getOfficialSiteOrigin: (region?: string) =>
    region === 'intl' ? 'https://www.aifolder.net' : 'https://aifolder.iocn.cn',
  buildOfficialUpdatesUrl: (version?: string | null, opts?: { region?: string }) => {
    const origin = opts?.region === 'intl' ? 'https://www.aifolder.net' : 'https://aifolder.iocn.cn'
    const lang = opts?.region === 'intl' ? 'en-US' : 'zh-CN'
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
    ...overrides
  }
}

describe('FooterUpdateStatus 轻量气泡弹层交互', () => {
  let statusListener: ((state: UpdateStatePayload) => void) | null = null
  let getStateMock: ReturnType<typeof vi.fn>
  let quitAndInstallMock: ReturnType<typeof vi.fn>
  let openFileMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    statusListener = null
    getStateMock = vi.fn().mockResolvedValue(null)
    quitAndInstallMock = vi.fn().mockResolvedValue(undefined)
    openFileMock = vi.fn()
    ;(globalThis as any).__APP_VERSION__ = '4.1.0'
    ;(window as any).electronAPI = {
      utils: {
        getPlatform: () => 'win32',
        openFileWithDefaultApp: openFileMock
      },
      update: {
        getState: getStateMock,
        onStatusChanged: vi.fn((cb: (state: UpdateStatePayload) => void) => {
          statusListener = cb
          return () => {
            statusListener = null
          }
        }),
        quitAndInstall: quitAndInstallMock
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
})
