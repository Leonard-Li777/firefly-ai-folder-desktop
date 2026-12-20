// @vitest-environment jsdom
import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, waitFor } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const mockParseIges = vi.fn()
const mockHasIgesSurface = vi.fn()
const mockDetectDraco = vi.fn()
const mockParseIfc = vi.fn()
const mockFileViewerProps = vi.fn()

vi.mock('@file-viewer/react', () => ({
  default: React.forwardRef((props: any, _ref) => {
    mockFileViewerProps(props)
    return <div data-testid="mock-file-viewer" />
  })
}))

vi.mock('@file-viewer/preset-standard', () => ({
  default: {}
}))

vi.mock('@file-viewer/core/assets', () => ({
  setDefaultFileViewerAssetBaseUrl: vi.fn()
}))

vi.mock('../stores/config-store', () => ({
  useConfigStore: (selector: (s: { config: { language: string } }) => unknown) =>
    selector({ config: { language: 'zh-CN' } })
}))

vi.mock('../lib/iges-curve-parser', () => ({
  parseIgesCurves: (...args: unknown[]) => mockParseIges(...args),
  hasIgesSurfaceOrSolidEntities: (...args: unknown[]) => mockHasIgesSurface(...args)
}))

vi.mock('../lib/glb-draco-detect', () => ({
  inspectGlbDraco: (...args: unknown[]) => mockDetectDraco(...args)
}))

vi.mock('../lib/ifc-parser', () => ({
  parseIfcModel: (...args: unknown[]) => mockParseIfc(...args)
}))

vi.mock('../components/common/FlyfishPreview/IgesWireframeViewport', () => ({
  IgesWireframeViewport: () => <div data-testid="lazy-iges-viewport" />
}))

vi.mock('../components/common/FlyfishPreview/GlbThreeViewport', () => ({
  GlbThreeViewport: () => <div data-testid="lazy-glb-viewport" />
}))

vi.mock('../components/common/FlyfishPreview/IfcThreeViewport', () => ({
  IfcThreeViewport: () => <div data-testid="lazy-ifc-viewport" />
}))

import { FlyfishPreview } from '../components/common/FlyfishPreview'
import {
  precomputeWorkspacePrefixes,
  matchWorkspaceIdByPrefix
} from '../components/file-explorer/FilePreview'

const RENDERER_DIR = resolve(__dirname, '..')

describe('Ticket 05: 虚拟列表零 backdrop-blur 与 9 类专科预览按需加载守卫', () => {
  beforeEach(() => {
    mockParseIges.mockReset()
    mockHasIgesSurface.mockReset()
    mockDetectDraco.mockReset()
    mockParseIfc.mockReset()
    mockFileViewerProps.mockReset()
    ;(window as any).electronAPI = undefined
  })

  it('静态门禁：FileList 4 个高频滚动组件与工具文件 0 处 backdrop-blur 残留', () => {
    const targets = [
      'components/file-explorer/FileList/components/GridCell.tsx',
      'components/file-explorer/FileList/components/SearchListCard.tsx',
      'components/file-explorer/FileList/components/VirtualRowRenderer.tsx',
      'components/file-explorer/FileList/utils.ts'
    ]
    for (const rel of targets) {
      const content = readFileSync(resolve(RENDERER_DIR, rel), 'utf-8')
      expect(content, `${rel} 不应包含 backdrop-blur`).not.toMatch(/backdrop-blur/)
    }
  })

  it('静态门禁：FilePreview 与 FlyfishPreview 对 9 类专科解析器与视口 0 处顶层静态值导入', () => {
    const filePreviewSrc = readFileSync(
      resolve(RENDERER_DIR, 'components/file-explorer/FilePreview.tsx'),
      'utf-8'
    )
    const flyfishSrc = readFileSync(
      resolve(RENDERER_DIR, 'components/common/FlyfishPreview/index.tsx'),
      'utf-8'
    )

    const filePreviewForbidden = [
      /^\s*import\s+(?!type\b)[^\n]*from\s+['"][^'"]*BlendPreviewSection['"]/m,
      /^\s*import\s+(?!type\b)[^\n]*from\s+['"][^'"]*IdmlPreviewSection['"]/m,
      /^\s*import\s+(?!type\b)[^\n]*from\s+['"][^'"]*EpsPreviewSection['"]/m,
      /^\s*import\s+(?!type\b)[^\n]*from\s+['"][^'"]*Moc3PreviewSection['"]/m,
      /^\s*import\s+(?!type\b)[^\n]*from\s+['"][^'"]*AtlasPreviewSection['"]/m,
      /^\s*import\s+(?!type\b)[^\n]*from\s+['"][^'"]*LottiePreviewSection['"]/m
    ]
    for (const re of filePreviewForbidden) {
      expect(filePreviewSrc).not.toMatch(re)
    }
    expect(filePreviewSrc).toContain('React.lazy')
    expect(filePreviewSrc).toContain('<ErrorBoundary>')
    expect(filePreviewSrc).toContain('<Suspense')

    const flyfishForbidden = [
      /^\s*import\s+(?!type\b)[^\n]*from\s+['"][^'"]*iges-curve-parser['"]/m,
      /^\s*import\s+(?!type\b)[^\n]*from\s+['"][^'"]*glb-draco-detect['"]/m,
      /^\s*import\s+(?!type\b)[^\n]*from\s+['"][^'"]*ifc-parser['"]/m,
      /^\s*import\s+(?!type\b)[^\n]*from\s+['"][^'"]*IgesWireframeViewport['"]/m,
      /^\s*import\s+(?!type\b)[^\n]*from\s+['"][^'"]*GlbThreeViewport['"]/m,
      /^\s*import\s+(?!type\b)[^\n]*from\s+['"][^'"]*IfcThreeViewport['"]/m
    ]
    for (const re of flyfishForbidden) {
      expect(flyfishSrc).not.toMatch(re)
    }
    expect(flyfishSrc).toContain("import('../../../lib/iges-curve-parser')")
    expect(flyfishSrc).toContain("import('../../../lib/glb-draco-detect')")
    expect(flyfishSrc).toContain("import('../../../lib/ifc-parser')")
  })

  it('功能回归：预览普通 PDF 文件时不触发 3D/CAD 专科解析器加载', async () => {
    const { findByTestId } = render(
      <FlyfishPreview filePath="D:\\docs\\report.pdf" fileName="report.pdf" theme="light" />
    )
    await findByTestId('mock-file-viewer')
    expect(mockParseIges).not.toHaveBeenCalled()
    expect(mockDetectDraco).not.toHaveBeenCalled()
    expect(mockParseIfc).not.toHaveBeenCalled()
  })

  it('功能回归：预览 .iges 专科格式时按需加载解析器并通过 Suspense 渲染专属视口', async () => {
    mockParseIges.mockReturnValue({
      polylines: [[0, 0, 0, 1, 1, 1]],
      entityCounts: { 110: 1 },
      bounds: { min: [0, 0, 0], max: [1, 1, 1] }
    })
    mockHasIgesSurface.mockReturnValue(false)
    ;(window as any).electronAPI = {
      utils: {
        readFileBuffer: vi.fn().mockResolvedValue(new Uint8Array([73, 71, 69, 83]))
      }
    }

    const { findByTestId } = render(
      <FlyfishPreview filePath="D:\\cad\\part.iges" fileName="part.iges" theme="light" />
    )

    const viewport = await findByTestId('lazy-iges-viewport')
    expect(viewport).toBeTruthy()
    await waitFor(() => {
      expect(mockParseIges).toHaveBeenCalledTimes(1)
    })
    expect(mockDetectDraco).not.toHaveBeenCalled()
    expect(mockParseIfc).not.toHaveBeenCalled()
  })

  it('功能回归：预览 .ifc 专科格式时按需触发 parseIfcModel 并通过 Suspense 渲染专属视口', async () => {
    mockParseIfc.mockReturnValue({
      header: { schema: 'IFC4', fileName: 'tower.ifc', originatingSystem: 'test', timestamp: '' },
      entityCount: 1,
      buildingElementCount: 1,
      elementCounts: { IFCWALL: 1 },
      storeyCount: 1,
      opaqueMesh: {
        positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
        colors: new Float32Array([1, 1, 1, 1, 1, 1, 1, 1, 1]),
        triangleCount: 1
      },
      glassMesh: {
        positions: new Float32Array([]),
        colors: new Float32Array([]),
        triangleCount: 0
      },
      bounds: { min: [0, 0, 0], max: [1, 1, 0], radius: 1 }
    })
    ;(window as any).electronAPI = {
      utils: {
        readFileBuffer: vi.fn().mockResolvedValue(new Uint8Array([73, 83, 79, 45]))
      }
    }

    const { findByTestId } = render(
      <FlyfishPreview filePath="D:\\bim\\tower.ifc" fileName="tower.ifc" theme="light" />
    )

    const viewport = await findByTestId('lazy-ifc-viewport')
    expect(viewport).toBeTruthy()
    await waitFor(() => {
      expect(mockParseIfc).toHaveBeenCalledTimes(1)
    })
    expect(mockParseIges).not.toHaveBeenCalled()
    expect(mockDetectDraco).not.toHaveBeenCalled()
  })

  it('工作区路径前缀预计算：边界安全、最长前缀优先且显式剥离非根目录尾斜杠', () => {
    const rawNormalizer = (p: string) => p.toLowerCase()
    const workspaces = [
      { id: 1, path: 'C:\\work\\' },
      { id: 2, path: 'C:\\work\\project-a' },
      { id: 3, path: 'C:\\workspace' },
      { id: 4, path: 'E:\\' }
    ]
    const prefixes = precomputeWorkspacePrefixes(workspaces, rawNormalizer)
    expect(prefixes).toHaveLength(4)
    // 按归一化路径长度降序排列
    expect(prefixes[0].id).toBe(2)

    // 最长前缀优先
    expect(
      matchWorkspaceIdByPrefix('C:\\work\\project-a\\docs\\spec.md', prefixes, rawNormalizer)
    ).toBe(2)
    // 边界隔离：C:\workspace 不应误匹配 C:\work
    expect(matchWorkspaceIdByPrefix('C:\\workspace\\notes.txt', prefixes, rawNormalizer)).toBe(3)
    // 目录自身精确匹配（即使 normalizer 未去尾斜杠）
    expect(matchWorkspaceIdByPrefix('C:\\work', prefixes, rawNormalizer)).toBe(1)
    // 盘符根目录保持根语义
    expect(matchWorkspaceIdByPrefix('E:\\photo.jpg', prefixes, rawNormalizer)).toBe(4)
    // 未命中任何工作区
    expect(
      matchWorkspaceIdByPrefix('D:\\unrelated\\file.png', prefixes, rawNormalizer)
    ).toBeUndefined()

    // 确认 FilePreview 使用 useMemo 仅依赖 workspaceDirectories 预计算，不随 filePath 重复计算
    const filePreviewSrc = readFileSync(
      resolve(RENDERER_DIR, 'components/file-explorer/FilePreview.tsx'),
      'utf-8'
    )
    expect(filePreviewSrc).toMatch(
      /useMemo\(\s*\(\)\s*=>\s*precomputeWorkspacePrefixes\(workspaceDirectories\)\s*,\s*\[workspaceDirectories\]\s*\)/
    )
  })
})
