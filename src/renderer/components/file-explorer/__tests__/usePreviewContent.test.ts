import { describe, it, expect, beforeEach } from 'vitest'
import { resolvePreviewContentCapabilities } from '../hooks/usePreviewContent'
import { PreviewRouter } from '../../../lib/preview-router'
import {
  FLYFISH_EXTENSIONS,
  NATIVE_EXTENSIONS,
  getPreviewRouteType,
  resolvePreviewExtension
} from '../../../lib/preview-utils'

describe('resolvePreviewContentCapabilities 原文/预览切换与路由策略', () => {
  beforeEach(() => {
    PreviewRouter.getInstance().getCircuitBreaker().resetAll()
  })

  it('NATIVE_EXTENSIONS 与 FLYFISH_EXTENSIONS 不存在交集冲突', () => {
    const overlap = [...NATIVE_EXTENSIONS].filter(ext => FLYFISH_EXTENSIONS.has(ext))
    expect(overlap).toEqual([])
  })
  it('Markdown (.md / .markdown) 启用原文切换开关且由 Flyfish 渲染，不被脏 extension 污染', () => {
    expect(getPreviewRouteType('md')).toBe('flyfish')
    expect(getPreviewRouteType('markdown')).toBe('flyfish')

    const mdRes = resolvePreviewContentCapabilities({
      filePath: 'D:\\docs\\README.md',
      fileName: 'README',
      extension: 'txt' // 模拟数据库/Magika 脏扩展名
    })
    expect(mdRes.resolvedExt).toBe('md')
    expect(mdRes.routeType).toBe('flyfish')
    expect(mdRes.showSwitch).toBe(true)
    expect(mdRes.isTextCapable).toBe(true)
    expect(mdRes.needsFallbackRawText).toBe(false)

    const markdownRes = resolvePreviewContentCapabilities({
      filePath: 'D:\\docs\\notes.markdown',
      fileName: 'notes.markdown',
      extension: 'markdown'
    })
    expect(markdownRes.resolvedExt).toBe('markdown')
    expect(markdownRes.routeType).toBe('flyfish')
    expect(markdownRes.showSwitch).toBe(true)
    expect(markdownRes.isTextCapable).toBe(true)
  })

  it('HTML (.html / .htm) 保留 Flyfish 内置切换栏，隐藏外层重复开关', () => {
    for (const ext of ['html', 'htm']) {
      const res = resolvePreviewContentCapabilities({
        filePath: `D:\\web\\index.${ext}`,
        fileName: `index.${ext}`,
        extension: ext
      })
      expect(res.routeType).toBe('flyfish')
      expect(res.showSwitch).toBe(false)
      expect(res.isTextCapable).toBe(true)
      expect(res.needsFallbackRawText).toBe(false)
    }
  })

  it('txt / log / lrc 移交 Flyfish 渲染并启用原文切换开关', () => {
    for (const ext of ['txt', 'log', 'lrc']) {
      const res = resolvePreviewContentCapabilities({
        filePath: `D:\\files\\sample.${ext}`,
        fileName: `sample.${ext}`,
        extension: ext
      })
      expect(res.routeType).toBe('flyfish')
      expect(res.showSwitch).toBe(true)
      expect(res.isTextCapable).toBe(true)
      expect(res.needsFallbackRawText).toBe(false)
    }
  })

  it('Flyfish preset-standard 新增收录的电子表格格式（tsv/dbf/xla/xlam）正确路由到 Flyfish', () => {
    for (const ext of ['tsv', 'dbf', 'xla', 'xlam']) {
      expect(getPreviewRouteType(ext), `ext=${ext} 应路由到 flyfish`).toBe('flyfish')
    }
    const tsvRes = resolvePreviewContentCapabilities({
      filePath: 'D:\\data\\table.tsv',
      fileName: 'table.tsv',
      extension: 'tsv'
    })
    expect(tsvRes.showSwitch).toBe(true)
    expect(tsvRes.isTextCapable).toBe(true)
  })

  it('具备富预览的文本/图表/表格/SVG 格式启用原文切换开关', () => {
    const richTextExts = [
      'csv',
      'tsv',
      'svg',
      'mermaid',
      'mmd',
      'plantuml',
      'puml',
      'typ',
      'typst',
      'drawio',
      'dio',
      'excalidraw',
      'geojson',
      'kml',
      'gpx',
      'ini',
      'jsonc',
      'json5',
      'proto',
      'hcl',
      'gv',
      'http',
      'react'
    ]
    for (const ext of richTextExts) {
      const res = resolvePreviewContentCapabilities({
        filePath: `D:\\files\\sample.${ext}`,
        fileName: `sample.${ext}`,
        extension: ext
      })
      expect(res.showSwitch, `ext=${ext} 应显示原文切换`).toBe(true)
      expect(res.isTextCapable, `ext=${ext} 应支持原文`).toBe(true)
    }
  })

  it('仅渲染纯文本的原生脚本/文本格式隐藏无效开关', () => {
    for (const ext of [
      'bat',
      'cmd',
      'ps1',
      'ahk',
      'bib',
      'sty',
      'rdf',
      'rst',
      'sgml',
      'vtt',
      'webvtt',
      'mts'
    ]) {
      const res = resolvePreviewContentCapabilities({
        filePath: `D:\\scripts\\run.${ext}`,
        fileName: `run.${ext}`,
        extension: ext
      })
      expect(res.routeType, `ext=${ext} 应路由到 native`).toBe('native')
      expect(res.showSwitch, `ext=${ext} 不应显示无效切换`).toBe(false)
      expect(res.needsFallbackRawText, `ext=${ext} 不应触发兜底原文加载`).toBe(false)
    }
  })

  it('未接入 Flyfish 的 CODE 格式（如 .dart / .lua / .zig）隐藏无效开关并自动加载兜底原文', () => {
    for (const ext of ['dart', 'lua', 'zig', 'scala', 'cmake']) {
      const res = resolvePreviewContentCapabilities({
        filePath: `D:\\src\\main.${ext}`,
        fileName: `main.${ext}`,
        extension: ext
      })
      expect(res.routeType).toBe('unsupported')
      expect(res.showSwitch).toBe(false)
      expect(res.isTextCapable).toBe(true)
      expect(res.needsFallbackRawText).toBe(true)
    }
  })

  it('无扩展名文件被 AI 判定为纯文本时，触发兜底原文自动加载且不显示无效开关', () => {
    expect(resolvePreviewExtension({ filePath: 'D:\\docs\\Makefile', fileName: 'Makefile' })).toBe(
      ''
    )
    const res = resolvePreviewContentCapabilities({
      filePath: 'D:\\docs\\Makefile',
      fileName: 'Makefile',
      extension: '',
      isTextFile: true
    })
    expect(res.routeType).toBe('unsupported')
    expect(res.showSwitch).toBe(false)
    expect(res.isTextCapable).toBe(true)
    expect(res.needsFallbackRawText).toBe(true)
  })

  it('二进制电子书（epub/umd/mobi/azw3）不纳入原文能力，不显示开关也不自动按纯文本解码', () => {
    for (const ext of ['epub', 'umd', 'mobi', 'azw3']) {
      const res = resolvePreviewContentCapabilities({
        filePath: `D:\\books\\book.${ext}`,
        fileName: `book.${ext}`,
        extension: ext
      })
      expect(res.isTextCapable, `ext=${ext} 不应判定为可按纯文本读取`).toBe(false)
      expect(res.showSwitch, `ext=${ext} 不应显示原文开关`).toBe(false)
      expect(res.needsFallbackRawText, `ext=${ext} 不应触发兜底纯文本解码`).toBe(false)
    }
  })

  it('ipynb 属于文本富预览格式，显示原文切换开关', () => {
    const res = resolvePreviewContentCapabilities({
      filePath: 'D:\\notebooks\\demo.ipynb',
      fileName: 'demo.ipynb',
      extension: 'ipynb'
    })
    expect(res.routeType).toBe('flyfish')
    expect(res.isTextCapable).toBe(true)
    expect(res.showSwitch).toBe(true)
  })

  it('第三方 external_iframe 插件接管文本/代码格式时保留原文切换开关且不触发兜底纯文本劫持', () => {
    const router = PreviewRouter.getInstance()
    const pluginId = 'test_custom_rst_viewer'
    router.registerProvider({
      id: pluginId,
      name: '测试 RST 富预览插件',
      kind: 'external_iframe',
      supportedExtensions: ['rst'],
      declaredPriority: 90,
      effectivePriority: 90,
      isOfficialCertified: true,
      isTrustedForPrivate: true
    })
    try {
      const res = resolvePreviewContentCapabilities({
        filePath: 'D:\\docs\\manual.rst',
        fileName: 'manual.rst',
        extension: 'rst'
      })
      expect(res.showSwitch).toBe(true)
      expect(res.needsFallbackRawText).toBe(false)
      expect(res.showSwitch && res.needsFallbackRawText).toBe(false)
    } finally {
      router.unregisterProvider(pluginId)
    }
  })

  it('第三方 external_iframe 插件接管原 unsupported 的 CODE 格式（如 .dart）时，showSwitch 与 needsFallbackRawText 严格互斥', () => {
    const router = PreviewRouter.getInstance()
    const pluginId = 'test_custom_dart_viewer'
    router.registerProvider({
      id: pluginId,
      name: '测试 Dart 富预览插件',
      kind: 'external_iframe',
      supportedExtensions: ['dart'],
      declaredPriority: 90,
      effectivePriority: 90,
      isOfficialCertified: true,
      isTrustedForPrivate: true
    })
    try {
      const res = resolvePreviewContentCapabilities({
        filePath: 'D:\\src\\main.dart',
        fileName: 'main.dart',
        extension: 'dart'
      })
      expect(res.showSwitch).toBe(true)
      expect(res.needsFallbackRawText).toBe(false)
    } finally {
      router.unregisterProvider(pluginId)
    }
  })

  it('所有 isTextCapable 纯文本类文件在预览与原文双态均自动加载原文以供工具栏常驻 TTS，非文本格式不触发', () => {
    const autoLoadCases = [
      { filePath: 'D:\\docs\\README.md', fileName: 'README.md', extension: 'md' },
      { filePath: 'D:\\docs\\note.txt', fileName: 'note.txt', extension: 'txt' },
      { filePath: 'D:\\logs\\app.log', fileName: 'app.log', extension: 'log' },
      { filePath: 'D:\\music\\song.lrc', fileName: 'song.lrc', extension: 'lrc' },
      { filePath: 'D:\\web\\index.html', fileName: 'index.html', extension: 'html' },
      { filePath: 'D:\\img\\diagram.svg', fileName: 'diagram.svg', extension: 'svg' },
      { filePath: 'D:\\scripts\\run.bat', fileName: 'run.bat', extension: 'bat' },
      { filePath: 'D:\\src\\main.dart', fileName: 'main.dart', extension: 'dart' },
      { filePath: 'D:\\docs\\Makefile', fileName: 'Makefile', extension: '', isTextFile: true }
    ]
    for (const item of autoLoadCases) {
      const res = resolvePreviewContentCapabilities(item)
      expect(res.isTextCapable, `${item.fileName} 应为 isTextCapable`).toBe(true)
      expect(res.shouldAutoLoadRawText, `${item.fileName} 应在双态均自动加载文本供 TTS`).toBe(true)
    }

    const nonTextCases = [
      { filePath: 'D:\\docs\\report.pdf', fileName: 'report.pdf', extension: 'pdf' },
      { filePath: 'D:\\img\\photo.png', fileName: 'photo.png', extension: 'png' },
      { filePath: 'D:\\video\\clip.mp4', fileName: 'clip.mp4', extension: 'mp4' },
      { filePath: 'D:\\books\\book.epub', fileName: 'book.epub', extension: 'epub' }
    ]
    for (const item of nonTextCases) {
      const res = resolvePreviewContentCapabilities(item)
      expect(res.isTextCapable, `${item.fileName} 不应为 isTextCapable`).toBe(false)
      expect(res.shouldAutoLoadRawText, `${item.fileName} 不应触发文本预读`).toBe(false)
    }
  })
})
