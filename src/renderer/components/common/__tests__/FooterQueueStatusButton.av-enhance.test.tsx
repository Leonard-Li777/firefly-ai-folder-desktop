// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent } from '@testing-library/react'
import {
  FooterQueueStatusButton,
  type FooterQueueStatusButtonProps
} from '../FooterQueueStatusButton'

const { mockOpenAndLocateQueue } = vi.hoisted(() => ({
  mockOpenAndLocateQueue: vi.fn()
}))

vi.mock('@/renderer/stores/analysis-queue-store', () => {
  const hook: any = (selector: (s: any) => any) => selector({})
  hook.getState = () => ({
    openAndLocateQueue: mockOpenAndLocateQueue
  })
  return {
    useAnalysisQueueStore: hook
  }
})

vi.mock('@app/languages', () => ({
  default: {},
  t: (str: string) => str
}))

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({
    t: (str: string, params?: Record<string, any>) => {
      if (!params) return str
      return Object.entries(params).reduce(
        (acc, [k, v]) => acc.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v)),
        str
      )
    },
    activeLanguage: 'zh-CN'
  })
}))

vi.mock('@/renderer/components/analysis/AnalysisQueueContent', () => ({
  getStageLabel: (stage: number) => `阶段${stage}`
}))

function buildBaseProps(
  overrides: Partial<FooterQueueStatusButtonProps> = {}
): FooterQueueStatusButtonProps {
  const workspace = {
    id: 7,
    name: '影视库',
    path: 'D:\\Videos'
  } as any
  return {
    analyzing: null,
    waiting: 0,
    isPaused: false,
    isQueueRunning: false,
    videoBackfill: null,
    avEnhance: null,
    runningWorkspace: null,
    currentWorkspaceDirectory: workspace,
    workspaceDirectories: [workspace],
    resolveEffectiveAnalysisMode: () => 'standard',
    onToggleQueue: vi.fn(),
    ...overrides
  }
}

describe('FooterQueueStatusButton WeMM 音画增强实时状态', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('Stage 2 增强中时显示当前文件名、分片进度与待增强数量，不显示空闲，点击直达分析队列音画增强页签而不弹出待补文件设置 Tab', () => {
    const onToggleQueue = vi.fn()

    render(
      <FooterQueueStatusButton
        {...buildBaseProps({
          onToggleQueue,
          avEnhance: {
            running: true,
            workspaceId: '7',
            pendingCount: 5,
            current: {
              workspaceId: '7',
              fileFingerprint: 'fp-1',
              fileName: 'demo.mp4',
              stage: 'stage2',
              completedChunks: 2,
              totalChunks: 6,
              progressPct: 33
            }
          }
        })}
      />
    )

    const button = screen.getByRole('button')
    expect(button.textContent).toContain('音画增强 (2/6)')
    expect(button.textContent).toContain('【影视库】demo.mp4')
    expect(button.textContent).toContain('待增强: 5')
    expect(button.textContent).not.toContain('空闲')
    expect(screen.getByTestId('footer-av-enhance-bar')).toBeTruthy()

    fireEvent.click(button)
    expect(mockOpenAndLocateQueue).toHaveBeenCalledWith({
      tab: 'av',
      avStage: 'stage2',
      workspaceId: 7,
      fileFingerprint: 'fp-1',
      highlight: true
    })
    expect(onToggleQueue).not.toHaveBeenCalled()
  })

  it('Stage 3 原生视频理解运行中时显示当前文件名与待增强数量，点击精准定位到阶段2 (stage3)', () => {
    render(
      <FooterQueueStatusButton
        {...buildBaseProps({
          avEnhance: {
            running: true,
            workspaceId: '7',
            pendingCount: 3,
            current: {
              workspaceId: '7',
              fileFingerprint: 'fp-2',
              fileName: 'clip.mp4',
              stage: 'stage3',
              completedChunks: 4,
              totalChunks: 4,
              progressPct: 100
            }
          }
        })}
      />
    )

    const button = screen.getByRole('button')
    expect(button.textContent).toContain('视频理解 (4/4):')
    expect(button.textContent).toContain('【影视库】clip.mp4')
    expect(button.textContent).toContain('待增强: 3')
    expect(button.textContent).not.toContain('空闲')

    fireEvent.click(button)
    expect(mockOpenAndLocateQueue).toHaveBeenCalledWith({
      tab: 'av',
      avStage: 'stage3',
      workspaceId: 7,
      fileFingerprint: 'fp-2',
      highlight: true
    })
  })

  it('文件切换间隙（running=true 但 current=null）时显示音画增强中，点击仍按 currentWave 精准定位阶段', () => {
    render(
      <FooterQueueStatusButton
        {...buildBaseProps({
          avEnhance: {
            running: true,
            workspaceId: '7',
            currentWave: 'stage3',
            pendingCount: 4,
            current: null
          }
        })}
      />
    )

    const button = screen.getByRole('button')
    expect(button.textContent).toContain('视频理解中')
    expect(button.textContent).toContain('待增强: 4')
    expect(button.textContent).not.toContain('空闲')

    fireEvent.click(button)
    expect(mockOpenAndLocateQueue).toHaveBeenCalledWith({
      tab: 'av',
      avStage: 'stage3',
      workspaceId: 7,
      fileFingerprint: undefined,
      highlight: true
    })
  })

  it('主队列分析优先于音画增强展示', () => {
    render(
      <FooterQueueStatusButton
        {...buildBaseProps({
          analyzing: {
            id: 101,
            name: 'main-doc.pdf',
            workspaceId: 7,
            stage: 2,
            progress: 40
          },
          waiting: 2,
          runningWorkspace: { id: 7, name: '影视库', path: 'D:\\Videos' } as any,
          avEnhance: {
            running: true,
            workspaceId: '7',
            pendingCount: 5,
            current: {
              workspaceId: '7',
              fileFingerprint: 'fp-1',
              fileName: 'demo.mp4',
              stage: 'stage2',
              completedChunks: 2,
              totalChunks: 6,
              progressPct: 33
            }
          }
        })}
      />
    )

    const button = screen.getByRole('button')
    expect(button.textContent).toContain('main-doc.pdf')
    expect(button.textContent).not.toContain('音画增强 (2/6)')
    expect(screen.queryByTestId('footer-av-enhance-bar')).toBeNull()
  })

  it('阶段 1 与阶段 2 进度条色彩分别对齐天蓝系与紫罗兰系（含 currentWave 准备期）', () => {
    const { rerender } = render(
      <FooterQueueStatusButton
        {...buildBaseProps({
          avEnhance: {
            running: true,
            workspaceId: '7',
            currentWave: 'stage2',
            pendingCount: 3,
            current: {
              workspaceId: '7',
              fileFingerprint: 'fp-1',
              fileName: 'clip.mp4',
              stage: 'stage2',
              completedChunks: 1,
              totalChunks: 4,
              progressPct: 25
            }
          }
        })}
      />
    )

    const barStage1 = screen.getByTestId('footer-av-enhance-bar')
    expect(barStage1.getAttribute('data-stage')).toBe('stage2')
    expect(barStage1.innerHTML).toContain('from-sky-500')

    rerender(
      <FooterQueueStatusButton
        {...buildBaseProps({
          avEnhance: {
            running: true,
            workspaceId: '7',
            currentWave: 'stage3',
            pendingCount: 2,
            current: null
          }
        })}
      />
    )

    const barStage2 = screen.getByTestId('footer-av-enhance-bar')
    expect(barStage2.getAttribute('data-stage')).toBe('stage3')
    expect(barStage2.innerHTML).toContain('from-violet-500')
    expect(screen.getByRole('button').textContent).toContain('视频理解中')
  })
})
