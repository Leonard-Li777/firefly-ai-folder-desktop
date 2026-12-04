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
      ['components/file-explorer/RealDirectory.tsx', '--surface-list'],
      ['components/settings/WorkspaceSettingsDialog.tsx', '--surface-inspector'],
      ['components/settings/workspace/ContentExtractionTab.tsx', 'bg-card'],
      ['components/settings/workspace/WorkspacePendingBackfillTab.tsx', '--surface-panel-header'],
      ['components/settings/workspace/WorkspaceConfigAuditTab.tsx', '--surface-panel-header']
    ]

    for (const [relPath, token] of expectations) {
      const content = readFileSync(resolve(RENDERER_DIR, relPath), 'utf-8')
      expect(content, `${relPath} 未接入 ${token}`).toContain(token)
    }
  })

  it('暗色模式 Surface 令牌与亮色层次 1:1 同构（主列表/输入框对齐 card，底板压沉托起卡片）', () => {
    const css = readFileSync(resolve(RENDERER_DIR, 'styles.css'), 'utf-8')
    const darkBlock = css.match(/\.dark\s*\{([\s\S]*?)\n\}/)?.[1] ?? ''

    // 主工作面与输入控件在暗色下与亮色一致，位于最高层级 var(--card)
    expect(darkBlock).toContain('--surface-list: var(--card);')
    expect(darkBlock).toContain('--surface-field: var(--card);')
    // 属性/设置/导出底板压沉在 --background 之下，确保与 bg-card 拉开清晰台阶
    expect(darkBlock).toMatch(
      /--surface-inspector:\s*color-mix\(in srgb,\s*var\(--background\)\s*\d+%,\s*black\s*\d+%\);/
    )
    // 顶部 Hub 与面板头不再混入 white 盖过卡片，改为介于 --background 与 --card 之间
    expect(darkBlock).not.toMatch(/--surface-hub:[^\n]*white/)
    expect(darkBlock).not.toMatch(/--surface-toolbar:[^\n]*white/)
    expect(darkBlock).not.toMatch(/--surface-panel-header:[^\n]*white/)
    // 卡片描边恢复足够对比度，不再塌陷为 10%
    expect(darkBlock).not.toContain(
      '--surface-border: color-mix(in srgb, var(--border) 10%, transparent);'
    )

    // 6 套主题的暗色 card 与 background 至少保持 6% 明度差
    const themeConfig = readFileSync(resolve(RENDERER_DIR, 'lib/theme-config.ts'), 'utf-8')
    const darkSections = Array.from(themeConfig.matchAll(/dark:\s*\{([\s\S]*?)\}/g)).map(m => m[1])
    expect(darkSections.length).toBe(6)
    for (const section of darkSections) {
      const bgL = Number(section.match(/background:\s*'[\d.]+\s+[\d.]+%\s+([\d.]+)%'/)?.[1])
      const cardL = Number(section.match(/card:\s*'[\d.]+\s+[\d.]+%\s+([\d.]+)%'/)?.[1])
      expect(cardL - bgL).toBeGreaterThanOrEqual(6)
    }
  })
})
