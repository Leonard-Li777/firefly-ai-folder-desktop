/**
 * 25 种专业设计 / 相机 RAW / 游戏纹理内置代表图预览与路由桥接单测
 */
// @vitest-environment jsdom

import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, cleanup, fireEvent } from '@testing-library/react'
import {
  DESIGN_COVER_EXTENSIONS,
  NATIVE_EXTENSIONS,
  getPreviewRouteType
} from '../../../lib/preview-utils'
import { PreviewRouter } from '../../../lib/preview-router'
import { DesignCoverPreviewSection } from '../FilePreview/DesignCoverPreviewSection'
import type { PreviewersChangedEvent } from '@firefly/types'

vi.mock('@app/languages', () => ({
  t: (key: string) => key
}))

vi.mock('@firefly/shared', async importOriginal => {
  const actual = await importOriginal<typeof import('@firefly/shared')>()
  return {
    ...actual,
    logger: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn()
    }
  }
})

vi.mock('../../common/TTSActionGroup', () => ({
  TTSActionGroup: () => null
}))

const ALL_25_DESIGN_FORMATS = [
  'psb',
  'cdr',
  'indd',
  'idml',
  'sketch',
  'fig',
  'xd',
  'afdesign',
  'afphoto',
  'afpub',
  'af',
  'cr2',
  'cr3',
  'dng',
  'arw',
  'nef',
  'raf',
  'rw2',
  'orf',
  'dds',
  'ktx2',
  'exr',
  'hdr',
  'ase',
  'aseprite'
]

describe('25 种新支持设计/RAW/纹理格式预览路由与 DesignCoverPreviewSection', () => {
  beforeEach(() => {
    PreviewRouter.getInstance().getCircuitBreaker().resetAll()
    ;(window as any).electronAPI = {
      preview: {
        getDesignCover: vi.fn()
      }
    }
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('25 种专业设计/RAW/纹理格式全部纳入 DESIGN_COVER_EXTENSIONS 且默认由 builtin_design_cover_previewer(priority=40) 接管', () => {
    const router = new PreviewRouter()
    expect(DESIGN_COVER_EXTENSIONS.size).toBe(25)
    for (const ext of ALL_25_DESIGN_FORMATS) {
      expect(DESIGN_COVER_EXTENSIONS.has(ext), `${ext} 应在 DESIGN_COVER_EXTENSIONS`).toBe(true)
      expect(NATIVE_EXTENSIONS.has(ext), `${ext} 不应混入高优先级 NATIVE_EXTENSIONS`).toBe(false)
      expect(getPreviewRouteType(ext), `${ext} 应路由至 native`).toBe('native')
      const top = router.peekTopCandidate(ext)
      expect(top?.id, `${ext} 默认首位候选应为 builtin_design_cover_previewer`).toBe(
        'builtin_design_cover_previewer'
      )
      expect(top?.declaredPriority).toBe(40)
    }
  })

  it('getDesignCover 返回高清 WebP 时正确渲染代表图与格式徽章', async () => {
    ;(window as any).electronAPI.preview.getDesignCover.mockResolvedValueOnce({
      success: true,
      dataUrl: 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=',
      bytes: 42,
      mimeType: 'image/webp'
    })

    render(
      <DesignCoverPreviewSection
        filePath="D:\\assets\\hero.sketch"
        fileName="hero.sketch"
        extension="sketch"
        isPrivate={false}
        handleOpenExternal={vi.fn()}
        handleShowInFolder={vi.fn()}
      />
    )

    await waitFor(() => {
      const img = screen.getByRole('img', { name: 'hero.sketch' })
      expect(img.getAttribute('src')).toContain('data:image/webp;base64,')
    })
    expect(screen.getByText('.SKETCH')).toBeTruthy()
    expect(screen.getByText('高清代表图预览')).toBeTruthy()
  })

  it('getDesignCover 返回 no_cover 时友好降级并保留外部打开入口', async () => {
    ;(window as any).electronAPI.preview.getDesignCover.mockResolvedValueOnce({
      success: false,
      reason: 'no_cover'
    })

    render(
      <DesignCoverPreviewSection
        filePath="D:\\assets\\draft.fig"
        fileName="draft.fig"
        extension="fig"
        isPrivate={false}
        handleOpenExternal={vi.fn()}
        handleShowInFolder={vi.fn()}
      />
    )

    await waitFor(() => {
      expect(
        screen.getByText('该设计文件未内嵌预览图或暂不支持直接解码，建议使用外部默认应用打开查看。')
      ).toBeTruthy()
    })
    expect(screen.getByText('用系统默认程序打开')).toBeTruthy()
  })

  it('快速切换文件时丢弃旧文件的异步响应，避免跨文件串图', async () => {
    let resolveFirst!: (val: any) => void
    const firstPromise = new Promise(resolve => {
      resolveFirst = resolve
    })
    const secondPromise = Promise.resolve({
      success: true,
      dataUrl: 'data:image/webp;base64,SECOND_COVER',
      bytes: 16,
      mimeType: 'image/webp'
    })

    const getDesignCover = vi
      .fn()
      .mockReturnValueOnce(firstPromise)
      .mockReturnValueOnce(secondPromise)
    ;(window as any).electronAPI.preview.getDesignCover = getDesignCover

    const { rerender } = render(
      <DesignCoverPreviewSection
        filePath="D:\\assets\\a.exr"
        fileName="a.exr"
        extension="exr"
        isPrivate={false}
        handleOpenExternal={vi.fn()}
        handleShowInFolder={vi.fn()}
      />
    )

    rerender(
      <DesignCoverPreviewSection
        filePath="D:\\assets\\b.ktx2"
        fileName="b.ktx2"
        extension="ktx2"
        isPrivate={false}
        handleOpenExternal={vi.fn()}
        handleShowInFolder={vi.fn()}
      />
    )

    await waitFor(() => {
      const img = screen.getByRole('img', { name: 'b.ktx2' })
      expect(img.getAttribute('src')).toBe('data:image/webp;base64,SECOND_COVER')
    })

    // 旧文件迟到响应绝不覆盖新文件预览
    resolveFirst({
      success: true,
      dataUrl: 'data:image/webp;base64,FIRST_STALE',
      bytes: 16,
      mimeType: 'image/webp'
    })
    await Promise.resolve()

    const imgAfter = screen.getByRole('img', { name: 'b.ktx2' })
    expect(imgAfter.getAttribute('src')).toBe('data:image/webp;base64,SECOND_COVER')
  })

  it('PreviewRouter 接入插件预览器事件后优先插件并可平滑回退至内置预览', () => {
    const router = new PreviewRouter()
    const enabledEvent: PreviewersChangedEvent = {
      pluginId: 'pack-pro-design',
      action: 'enabled',
      generation: 1,
      previewers: [
        {
          id: 'pro-design-viewer',
          name: 'Pro Design Asset Viewer',
          extensions: ['sketch', 'exr'],
          entryHtml: 'preview/index.html',
          declaredPriority: 60,
          allowPrivateWorkspace: true,
          pluginId: 'pack-pro-design',
          isOfficialCertified: true,
          generation: 1
        }
      ]
    }

    router.applyPreviewersChangedEvent(enabledEvent)
    const afterEnable = router.peekTopCandidate('sketch')
    expect(afterEnable?.kind).toBe('external_iframe')
    expect(afterEnable?.id).toBe('pack-pro-design:pro-design-viewer')

    // 停用插件后无缝回退至 builtin_design_cover_previewer（内置高清代表图预览）
    router.applyPreviewersChangedEvent({
      pluginId: 'pack-pro-design',
      action: 'disabled',
      generation: 2,
      previewers: []
    })
    const afterDisable = router.peekTopCandidate('sketch')
    expect(afterDisable?.kind).toBe('builtin_react')
    expect(afterDisable?.id).toBe('builtin_design_cover_previewer')

    // PRIVATE 工作区下非信任插件不参与路由，自动回退 builtin_design_cover_previewer
    router.applyPreviewersChangedEvent({
      pluginId: 'third-party-design',
      action: 'enabled',
      generation: 1,
      previewers: [
        {
          id: 'untrusted-viewer',
          name: 'Untrusted Viewer',
          extensions: ['sketch'],
          entryHtml: 'preview/index.html',
          declaredPriority: 90,
          allowPrivateWorkspace: false,
          pluginId: 'third-party-design',
          isOfficialCertified: false,
          generation: 1
        }
      ]
    })
    const privateCandidates = router.resolveCandidates({
      filePath: 'D:\\private\\secret.sketch',
      fileName: 'secret.sketch',
      extension: 'sketch',
      fileSize: 1024,
      fileFingerprint: 'fp-private',
      workspaceDirectoryType: 'PRIVATE',
      isPrivate: true,
      generation: 1,
      fallbackCursor: 0,
      abortSignal: new AbortController().signal
    })
    expect(privateCandidates[0]?.id).toBe('builtin_design_cover_previewer')
  })

  it('ensurePluginPreviewerBridge 幂等绑定、失败可重试水合且响应实时广播事件', async () => {
    const router = new PreviewRouter()
    let capturedListener: ((ev: PreviewersChangedEvent) => void) | null = null
    const onPreviewersChanged = vi.fn((cb: (ev: PreviewersChangedEvent) => void) => {
      capturedListener = cb
      return vi.fn()
    })
    const getActivePluginPreviewers = vi
      .fn()
      .mockRejectedValueOnce(new Error('IPC_TEMP_UNAVAILABLE'))
      .mockResolvedValueOnce([
        {
          pluginId: 'pack-pro-design',
          action: 'enabled',
          generation: 1,
          previewers: [
            {
              id: 'pro-design-viewer',
              name: 'Pro Design Asset Viewer',
              extensions: ['exr'],
              entryHtml: 'preview/index.html',
              declaredPriority: 60,
              allowPrivateWorkspace: true,
              pluginId: 'pack-pro-design',
              isOfficialCertified: true,
              generation: 1
            }
          ]
        }
      ])

    ;(window as any).electronAPI = {
      preview: {
        onPreviewersChanged,
        getActivePluginPreviewers
      }
    }

    // 首次水合失败后不应永久锁死
    router.ensurePluginPreviewerBridge()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(onPreviewersChanged).toHaveBeenCalledTimes(1)
    expect(router.peekTopCandidate('exr')?.id).toBe('builtin_design_cover_previewer')

    // 再次调用应重试水合并保持 listener 仅注册一次
    router.ensurePluginPreviewerBridge()
    await waitFor(() => {
      expect(router.peekTopCandidate('exr')?.id).toBe('pack-pro-design:pro-design-viewer')
    })
    expect(onPreviewersChanged).toHaveBeenCalledTimes(1)

    // 实时广播停用事件立即生效
    capturedListener?.({
      pluginId: 'pack-pro-design',
      action: 'disabled',
      generation: 2,
      previewers: []
    })
    expect(router.peekTopCandidate('exr')?.id).toBe('builtin_design_cover_previewer')
    router.resetBridgeForTest()
  })

  it('DesignCoverPreviewSection 正确处理私有遮罩、IPC 异常、图片解码失败与多模态描述', async () => {
    ;(window as any).electronAPI.preview.getDesignCover.mockRejectedValueOnce(new Error('boom'))
    const { container, rerender } = render(
      <DesignCoverPreviewSection
        filePath="D:\\assets\\broken.cr3"
        fileName="broken.cr3"
        extension="cr3"
        isPrivate={true}
        multimodalContent="这是一张测试 RAW 照片"
        handleOpenExternal={vi.fn()}
        handleShowInFolder={vi.fn()}
      />
    )
    await waitFor(() => {
      expect(
        screen.getByText('该设计文件未内嵌预览图或暂不支持直接解码，建议使用外部默认应用打开查看。')
      ).toBeTruthy()
    })
    expect(container.querySelector('.ph-no-capture')).toBeTruthy()
    expect(screen.getByText('这是一张测试 RAW 照片')).toBeTruthy()

    // 图片解码失败时触发 decode_error 降级
    ;(window as any).electronAPI.preview.getDesignCover.mockResolvedValueOnce({
      success: true,
      dataUrl: 'data:image/webp;base64,INVALID',
      bytes: 12,
      mimeType: 'image/webp'
    })
    rerender(
      <DesignCoverPreviewSection
        filePath="D:\\assets\\corrupt.dds"
        fileName="corrupt.dds"
        extension="dds"
        isPrivate={false}
        handleOpenExternal={vi.fn()}
        handleShowInFolder={vi.fn()}
      />
    )
    const img = await screen.findByRole('img', { name: 'corrupt.dds' })
    fireEvent.error(img)
    await waitFor(() => {
      expect(
        screen.getByText('该设计文件未内嵌预览图或暂不支持直接解码，建议使用外部默认应用打开查看。')
      ).toBeTruthy()
    })
  })
})
