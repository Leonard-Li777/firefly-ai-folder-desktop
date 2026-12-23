// @vitest-environment jsdom
import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, waitFor, act, fireEvent } from '@testing-library/react'
import fs from 'node:fs'
import path from 'node:path'

const mockFileViewerProps = vi.fn()

vi.mock('@file-viewer/react', () => ({
  default: React.forwardRef((props: any, _ref) => {
    mockFileViewerProps(props)
    return (
      <div data-testid="mock-file-viewer" className={props.className} tabIndex={props.tabIndex} />
    )
  })
}))

vi.mock('@file-viewer/preset-standard', () => ({
  default: {}
}))

vi.mock('@file-viewer/core/assets', () => ({
  setDefaultFileViewerAssetBaseUrl: vi.fn()
}))

vi.mock('../../../stores/config-store', () => ({
  useConfigStore: (selector: (s: { config: { language: string } }) => unknown) =>
    selector({ config: { language: 'zh-CN' } })
}))

import { FlyfishPreview, resolveFlyfishExtension } from '../FlyfishPreview'

describe('FlyfishPreview 底部工具栏自动隐藏与紧凑配置', () => {
  beforeEach(() => {
    mockFileViewerProps.mockClear()
    ;(window as any).electronAPI = undefined
  })

  it('为预览容器与 FileViewer 宿主配置可聚焦属性和自动隐藏样式类，并启用 compact 紧凑工具栏', async () => {
    const { container, findByTestId } = render(
      <FlyfishPreview filePath="D:\\docs\\sample.pdf" fileName="sample.pdf" theme="light" />
    )

    const viewerEl = await findByTestId('mock-file-viewer')
    const wrapper = container.firstElementChild as HTMLElement

    expect(wrapper.className).toContain('flyfish-preview-container')
    expect(wrapper.getAttribute('tabindex')).toBe('-1')
    expect(viewerEl.className).toContain('flyfish-preview-host')
    expect(viewerEl.getAttribute('tabindex')).toBe('-1')

    await waitFor(() => {
      expect(mockFileViewerProps).toHaveBeenCalled()
    })

    const lastCallProps = mockFileViewerProps.mock.calls.at(-1)?.[0]
    expect(lastCallProps.options.styleIsolation).toBe('shadow')
    expect(lastCallProps.options.ui).toEqual({ density: 'compact' })
    expect(lastCallProps.options.toolbar).toEqual({
      position: 'bottom-right',
      theme: false
    })
    expect(lastCallProps.options.model.dracoDecoderPath).toMatch(
      /\/file-viewer\/wasm\/model\/draco\/$/
    )
  })

  it('styles.css 通过 ::part(toolbar) 默认隐藏悬浮条并在 focus-within / hover 时显示', () => {
    const cssPath = path.resolve(__dirname, '../FlyfishPreview/styles.css')
    const css = fs.readFileSync(cssPath, 'utf-8')

    expect(css).toContain('.flyfish-preview-host::part(toolbar)')
    expect(css).toContain('opacity: 0')
    expect(css).toContain('pointer-events: none')
    expect(css).toContain(
      '.flyfish-preview-container:focus-within .flyfish-preview-host::part(toolbar)'
    )
    expect(css).toContain('.flyfish-preview-container:hover .flyfish-preview-host::part(toolbar)')
    expect(css).toContain('opacity: 1')
    expect(css).toContain('pointer-events: auto')
  })

  it('物理路径为 .md 但数据库脏扩展名为 txt 时，仍优先解析为 md 传给 FileViewer', async () => {
    expect(resolveFlyfishExtension('智能文件名', 'D:\\docs\\guide.md', 'txt')).toBe('md')

    render(
      <FlyfishPreview
        filePath="D:\\docs\\guide.md"
        fileName="智能文件名"
        extension="txt"
        theme="light"
      />
    )

    await waitFor(() => {
      expect(mockFileViewerProps).toHaveBeenCalled()
    })

    const lastCallProps = mockFileViewerProps.mock.calls.at(-1)?.[0]
    expect(lastCallProps.type).toBe('md')
  })

  it('当 WebGL 上下文被封禁导致渲染失败时，在预览区展示清晰原因与重试按钮', async () => {
    const { findByText, queryByText } = render(
      <FlyfishPreview filePath="D:\\models\\scene.obj" fileName="scene.obj" theme="light" />
    )

    await waitFor(() => {
      expect(mockFileViewerProps).toHaveBeenCalled()
    })

    const onEvent = mockFileViewerProps.mock.calls.at(-1)?.[0]?.onEvent
    expect(typeof onEvent).toBe('function')

    act(() => {
      onEvent({
        type: 'error',
        payload: {
          message:
            'THREE.WebGLRenderer: A WebGL context could not be created. Reason: Web page caused context loss and was blocked'
        }
      })
    })

    expect(await findByText('3D 渲染引擎暂时不可用')).toBeTruthy()
    expect(await findByText(/GPU 图形进程异常重启/)).toBeTruthy()
    const retryBtn = await findByText('重试渲染')
    expect(retryBtn).toBeTruthy()

    const callsBeforeRetry = mockFileViewerProps.mock.calls.length
    fireEvent.click(retryBtn)

    await waitFor(() => {
      expect(mockFileViewerProps.mock.calls.length).toBeGreaterThan(callsBeforeRetry)
    })
    expect(queryByText('3D 渲染引擎暂时不可用')).toBeNull()
  })
})
