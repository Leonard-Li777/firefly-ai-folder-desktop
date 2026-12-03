// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

const mockUpdateDirectoryContextAnalysis = vi.fn().mockResolvedValue(undefined)

;(window as any).electronAPI = {
  utils: {
    isPathEqual: (a: string, b: string) => a === b,
    normalizePath: (p: string) => p
  },
  updateDirectoryContextAnalysis: mockUpdateDirectoryContextAnalysis
}

vi.mock('@app/languages', () => ({
  t: (str: string) => str,
  getLanguage: () => 'zh-CN',
  default: {}
}))

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({
    t: (str: string) => str,
    activeLanguage: 'zh-CN'
  })
}))

vi.mock('../../../../common/Toast', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn()
  }
}))

vi.mock('../../../../common/PersistentTooltip', () => ({
  PersistentTooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>
}))

vi.mock('../../../../../lib/external-link', () => ({
  openExternalLink: vi.fn()
}))

vi.mock('../../../../../stores/settings-store', () => ({
  useSettingsStore: (selector: (s: any) => any) =>
    selector({
      getConfigValue: () => 'quick_name',
      openSettings: vi.fn()
    })
}))

import { DirectoryProfileSection } from '../DirectoryProfileSection'

describe('DirectoryProfileSection 智能文件名格式外部 AI 引导交互', () => {
  const baseAnalysisResult = {
    path: 'D:\\test\\docs',
    contextAnalysis: {
      namingPattern: '[领域]内容描述',
      namingPattern_suggestion: '',
      analysisStrategy: '',
      namingTemplate: '',
      inheritMode: {
        namingPattern: 'current_only',
        analysisStrategy: 'inherit',
        namingTemplate: 'inherit'
      }
    }
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('正常非编辑态不显示「让外部 AI 帮生成格式」引导卡片，点击编辑按钮后才显示，取消后重新隐藏', () => {
    render(
      <MemoryRouter>
        <DirectoryProfileSection
          analysisResult={baseAnalysisResult}
          isDirAnalysis={() => true}
          getTagColor={() => ''}
          formatDate={() => '2026-12-02'}
        />
      </MemoryRouter>
    )

    // 默认非编辑态：不显示外部 AI 帮生成格式卡片
    expect(screen.queryByText('让外部 AI 帮生成格式')).toBeNull()
    expect(screen.queryByText('复制格式提示词')).toBeNull()

    // 点击「编辑」按钮进入编辑态：显示外部 AI 帮生成格式卡片
    const editBtn = screen.getByTitle('编辑智能文件名格式')
    fireEvent.click(editBtn)

    expect(screen.getByText('让外部 AI 帮生成格式')).toBeDefined()
    expect(screen.getByText('复制格式提示词')).toBeDefined()

    // 再次点击按钮（此时为「取消」）退出编辑态：卡片重新隐藏
    fireEvent.click(editBtn)

    expect(screen.queryByText('让外部 AI 帮生成格式')).toBeNull()
    expect(screen.queryByText('复制格式提示词')).toBeNull()
  })

  it('编辑态点击保存成功后退出编辑态并隐藏「让外部 AI 帮生成格式」引导卡片', async () => {
    const onRefresh = vi.fn()

    render(
      <MemoryRouter>
        <DirectoryProfileSection
          analysisResult={baseAnalysisResult}
          isDirAnalysis={() => true}
          getTagColor={() => ''}
          formatDate={() => '2026-12-02'}
          onRefresh={onRefresh}
        />
      </MemoryRouter>
    )

    fireEvent.click(screen.getByTitle('编辑智能文件名格式'))
    expect(screen.getByText('让外部 AI 帮生成格式')).toBeDefined()

    const input = screen.getByPlaceholderText('[领域]内容描述')
    fireEvent.change(input, { target: { value: '[领域]内容描述_角色名' } })
    fireEvent.click(screen.getByText('保存'))

    await waitFor(() => {
      expect(mockUpdateDirectoryContextAnalysis).toHaveBeenCalledWith('D:\\test\\docs', {
        namingPattern: '[领域]内容描述_角色名'
      })
    })

    await waitFor(() => {
      expect(screen.queryByText('让外部 AI 帮生成格式')).toBeNull()
    })
    expect(onRefresh).toHaveBeenCalledTimes(1)
  })
})
