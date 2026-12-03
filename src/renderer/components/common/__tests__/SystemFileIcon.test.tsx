import React from 'react'
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { SystemFileIcon } from '../SystemFileIcon'
import { getCachedFileIconDataUrl, getFileIconDataUrl } from '../../../lib/file-icon-provider'

describe('SystemFileIcon synchronous cache fast-path', () => {
  const mockGetFileIcon = vi.fn()

  beforeEach(() => {
    mockGetFileIcon.mockReset()
    ;(window as any).electronAPI = {
      ...(window as any).electronAPI,
      getFileIcon: mockGetFileIcon
    }
  })

  it('renders cached icon synchronously on first paint with zero fallback flash', async () => {
    const fakeDataUrl = 'data:image/png;base64,CACHED_ICON_DATA'
    mockGetFileIcon.mockResolvedValueOnce(fakeDataUrl)

    // 先预热唯一扩展名缓存
    const ext = 'syncfastpath'
    const loaded = await getFileIconDataUrl(`D:/docs/a.${ext}`, ext, 'small')
    expect(loaded).toBe(fakeDataUrl)
    expect(getCachedFileIconDataUrl(`D:/docs/b.${ext}`, ext, 'small')).toBe(fakeDataUrl)
    expect(mockGetFileIcon).toHaveBeenCalledTimes(1)

    // 挂载新组件（模拟虚拟列表行复用）应首帧直接渲染 <img>，不渲染 fallback，不再发起 IPC
    const { container } = render(
      <SystemFileIcon
        path={`D:/docs/b.${ext}`}
        extension={ext}
        iconSize="small"
        fallback={<span data-testid="icon-fallback">fallback</span>}
      />
    )

    expect(screen.queryByTestId('icon-fallback')).toBeNull()
    const img = container.querySelector('img')
    expect(img).not.toBeNull()
    expect(img?.getAttribute('src')).toBe(fakeDataUrl)
    expect(mockGetFileIcon).toHaveBeenCalledTimes(1)
  })
})
