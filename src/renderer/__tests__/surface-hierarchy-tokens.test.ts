import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const RENDERER_DIR = resolve(__dirname, '..')

const REQUIRED_SURFACE_TOKENS = [
  '--surface-titlebar',
  '--surface-hub',
  '--surface-footer',
  '--surface-rail',
  '--surface-sidebar',
  '--surface-toolbar',
  '--surface-panel-header',
  '--surface-field',
  '--surface-field-border',
  '--surface-band-border',
  '--surface-divider',
  '--surface-list',
  '--surface-preview',
  '--surface-inspector'
] as const

describe('全站 Surface 语义背景层级守卫', () => {
  it('styles.css 的 :root 与 .dark 均定义完整 Surface 令牌且禁用 in oklch 混合', () => {
    const css = readFileSync(resolve(RENDERER_DIR, 'styles.css'), 'utf-8')
    const rootBlock = css.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? ''
    const darkBlock = css.match(/\.dark\s*\{([\s\S]*?)\n\}/)?.[1] ?? ''

    expect(rootBlock.length).toBeGreaterThan(0)
    expect(darkBlock.length).toBeGreaterThan(0)

    for (const token of REQUIRED_SURFACE_TOKENS) {
      expect(rootBlock, `:root 缺少 ${token}`).toContain(`${token}:`)
      expect(darkBlock, `.dark 缺少 ${token}`).toContain(`${token}:`)
    }

    // 防止低色度主题在 Chromium color-mix(in oklch, ...) 下偏粉
    for (const block of [rootBlock, darkBlock]) {
      const surfaceLines = block
        .split('\n')
        .filter(line => line.trim().startsWith('--surface-'))
        .join('\n')
      expect(surfaceLines).not.toContain('in oklch')
    }
  })

  it('核心壳层与各业务页面均已接入对应语义 Surface 令牌', () => {
    const expectations: Array<[string, string]> = [
      ['components/common/Footer.tsx', '--surface-footer'],
      ['components/common/SplitPane/SplitPaneHandle.tsx', '--surface-divider'],
      ['components/file-explorer/SplitPreviewPanel.tsx', '--surface-preview'],
      ['components/file-explorer/PreviewToolbar.tsx', '--surface-panel-header'],
      ['components/file-explorer/FileDetailsPanel/index.tsx', '--surface-inspector'],
      ['components/file-explorer/FileDetailsPanel/cards/DetailsCardWrapper.tsx', 'bg-card'],
      [
        'components/file-explorer/FileDetailsPanel/components/DetailsMicroActionStrip.tsx',
        '--surface-panel-header'
      ],
      [
        'components/file-explorer/FileDetailsPanel/components/DetailsBottomActions.tsx',
        '--surface-panel-header'
      ],
      ['components/file-explorer/AnalyzedDirectory/index.tsx', '--surface-sidebar'],
      ['components/file-explorer/DimensionTreeSidebar.tsx', '--surface-sidebar'],
      ['components/file-explorer/DimensionFileListPanel.tsx', '--surface-toolbar'],
      [
        'components/file-explorer/VirtualDirectory/components/VirtualDirectoryTabs.tsx',
        '--surface-rail'
      ],
      [
        'components/file-explorer/VirtualDirectory/components/VirtualDirectorySidebar.tsx',
        '--surface-sidebar'
      ],
      [
        'components/file-explorer/VirtualDirectory/components/VirtualDirectoryFileList.tsx',
        '--surface-toolbar'
      ],
      [
        'components/file-explorer/VirtualDirectory/components/ExportSelector.tsx',
        '--surface-inspector'
      ],
      ['components/file-explorer/Organize/index.tsx', '--surface-toolbar'],
      ['components/file-explorer/Organize/components/BatchRenameView.tsx', '--surface-sidebar'],
      [
        'components/file-explorer/Organize/components/batch-rename-view/BatchRenameTokenPool.tsx',
        '--surface-list'
      ],
      [
        'components/file-explorer/Organize/components/batch-rename-view/BatchRenamePreviewPane.tsx',
        '--surface-inspector'
      ],
      ['components/file-explorer/Organize/components/BatchTagView.tsx', '--surface-sidebar'],
      ['components/file-explorer/Organize/components/BatchDuplicateView.tsx', '--surface-preview'],
      [
        'components/file-explorer/Organize/components/batch-duplicate-view/DuplicateSidebarPane.tsx',
        '--surface-sidebar'
      ],
      ['components/file-explorer/GlobalSearchOverlay/index.tsx', '--surface-toolbar'],
      ['components/file-explorer/RealDirectory.tsx', '--surface-list']
    ]

    for (const [relPath, token] of expectations) {
      const content = readFileSync(resolve(RENDERER_DIR, relPath), 'utf-8')
      expect(content, `${relPath} 未接入 ${token}`).toContain(token)
    }
  })
})
