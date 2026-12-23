import { describe, it, expect, vi } from 'vitest'

vi.mock('@app/languages', () => ({
  t: (template: string, params?: Record<string, string>) => {
    if (!params) return template
    return Object.entries(params).reduce(
      (acc, [key, val]) => acc.replace(new RegExp(`\\{${key}\\}`, 'g'), String(val)),
      template
    )
  }
}))

import { diagnoseRenderError } from '../error-diagnosis'

describe('diagnoseRenderError: 渲染错误原因与解决办法诊断', () => {
  it('动态模块加载失败（如 ERR_INSUFFICIENT_RESOURCES 导致 PreviewContent.tsx 拉取失败）给出清晰原因与解决办法', () => {
    const err = new TypeError(
      'Failed to fetch dynamically imported module: http://127.0.0.1:38100/src/renderer/components/file-explorer/PreviewContent.tsx?t=1798022369825'
    )
    const result = diagnoseRenderError(err, { scope: 'panel', panelName: '文件预览' })

    expect(result.category).toBe('module-load')
    expect(result.title).toContain('文件预览')
    expect(result.title).toContain('加载失败')
    expect(result.reason).toContain('内存')
    expect(result.solutions.length).toBeGreaterThanOrEqual(2)
    expect(result.solutions.some(s => s.includes('重试'))).toBe(true)
  })

  it('系统资源/GPU 渲染不足类错误归类为 resource-exhausted 并提示释放内存/显存', () => {
    const err = new Error('net::ERR_INSUFFICIENT_RESOURCES while creating WebGL context')
    const result = diagnoseRenderError(err, { scope: 'panel', panelName: '文件预览' })

    expect(result.category).toBe('resource-exhausted')
    expect(result.reason).toContain('显存')
    expect(result.solutions.some(s => s.includes('GPU'))).toBe(true)
  })

  it('一般运行时渲染错误在局部面板模式明确说明不影响其他功能区域', () => {
    const err = new Error('Cannot read properties of undefined')
    const result = diagnoseRenderError(err, { scope: 'panel', panelName: '文件预览' })

    expect(result.category).toBe('render-runtime')
    expect(result.title).toBe('文件预览出现异常')
    expect(result.reason).toContain('其他功能区域不受影响')
    expect(result.solutions.length).toBeGreaterThanOrEqual(2)
  })
})
