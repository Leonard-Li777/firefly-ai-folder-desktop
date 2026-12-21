import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, act } from '@testing-library/react'
import { OrganizeComputeYieldHint } from '../components/OrganizeComputeYieldHint'
import { useAnalysisQueueStore } from '../../../../stores/analysis-queue-store'

vi.mock('@app/languages', () => ({
  t: (str: string) => str,
  default: {}
}))

describe('OrganizeComputeYieldHint (归类/聚类加载期算力让路提示)', () => {
  beforeEach(() => {
    act(() => {
      useAnalysisQueueStore.setState({
        snapshot: {
          items: [],
          running: false,
          status: 'idle',
          autoYieldedForOrganize: false
        } as any
      })
    })
  })

  it('队列空闲且未自动让路时不渲染', () => {
    const { container } = render(<OrganizeComputeYieldHint />)
    expect(container.firstChild).toBeNull()
  })

  it('处于自动让路暂停态（autoYieldedForOrganize=true）时展示自动暂停与恢复轻提示', () => {
    act(() => {
      useAnalysisQueueStore.setState({
        snapshot: {
          items: [],
          running: false,
          status: 'paused',
          autoYieldedForOrganize: true
        } as any
      })
    })

    render(<OrganizeComputeYieldHint />)
    const hint = screen.getByTestId('organize-compute-yield-hint')
    expect(hint.getAttribute('data-mode')).toBe('auto-yielded')
    expect(hint.textContent).toContain('已临时暂停后台文件分析')
    expect(screen.queryByRole('button', { name: '暂停文件分析' })).toBeNull()
  })

  it('未处于自动让路态但分析队列仍在运行时，展示建议暂停提示并支持一键暂停活跃工作区队列', async () => {
    const pauseSpy = vi.fn().mockResolvedValue(undefined)
    act(() => {
      useAnalysisQueueStore.setState({
        snapshot: {
          items: [],
          running: true,
          status: 'running',
          activeRunningWorkspaceId: 99,
          autoYieldedForOrganize: false
        } as any,
        pause: pauseSpy
      })
    })

    render(<OrganizeComputeYieldHint />)
    const hint = screen.getByTestId('organize-compute-yield-hint')
    expect(hint.getAttribute('data-mode')).toBe('suggest-pause')
    expect(hint.textContent).toContain('建议暂停文件分析')

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '暂停文件分析' }))
    })
    expect(pauseSpy).toHaveBeenCalledTimes(1)
    expect(pauseSpy).toHaveBeenCalledWith(99)
  })
})
