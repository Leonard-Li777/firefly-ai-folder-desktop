// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

vi.mock('@app/languages', () => ({
  t: (str: string) => str,
  default: {}
}))

import { NoWorkspaceDirectoryMessage } from '../NoWorkspaceDirectoryMessage'

describe('NoWorkspaceDirectoryMessage（新建工作目录双卡片）', () => {
  beforeEach(() => {
    ;(window as any).electronAPI = {
      license: {
        getStatus: vi.fn().mockResolvedValue({ type: 'FREE' })
      }
    }
    vi.clearAllMocks()
  })

  it('极速目录与私有目录卡片展示核心隐私/匿名文案且点击回调正确触发', async () => {
    const onAdd = vi.fn().mockResolvedValue(undefined)
    render(<NoWorkspaceDirectoryMessage onAddWorkspaceDirectory={onAdd} />)

    await waitFor(() => {
      expect((window as any).electronAPI.license.getStatus).toHaveBeenCalledTimes(1)
    })

    // 极速目录新增文案：无 IP，全匿名
    expect(screen.getByText('极速目录')).toBeDefined()
    expect(screen.getByText('无 IP，全匿名')).toBeDefined()

    // 私有目录新增文案：100% 零上传，代码开源可审计
    expect(screen.getByText('私有目录')).toBeDefined()
    expect(screen.getByText('100% 零上传，代码开源可审计')).toBeDefined()

    fireEvent.click(screen.getByTestId('no-workspace-speedy-card'))
    expect(onAdd).toHaveBeenCalledWith('SPEEDY')

    fireEvent.click(screen.getByTestId('no-workspace-private-card'))
    expect(onAdd).toHaveBeenCalledWith('PRIVATE')
  })
})
