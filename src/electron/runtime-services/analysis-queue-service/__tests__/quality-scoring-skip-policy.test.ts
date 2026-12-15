/**
 * V4.1.3 Lane B（优化二：基于 magikaCategory 跳过不可评分文件评分与全 null 落库，§3 与 AC-2）单测
 *
 * 覆盖：
 * 1. `shouldSkipQualityScoring` 组合安全谓词（命中跳过 + 防误杀护栏）
 * 2. `processLocalAnalysis` 跳过/复用全链路契约（0 次 LLM 评分、四字段全 null、Stage 4 传 undefined、媒体零跳过）
 * 3. `FileDao.updateAnalysisStageAndQuality` 显式 NULL 落库 vs undefined 跳过
 * 4. `FileDao.updateFileAnalysisResult({ clearQuality: true })` 清空存量假分 vs 默认 COALESCE 兼容
 */
import Database from 'better-sqlite3'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron-conf', () => ({
  Conf: class MockConf {
    get() {
      return undefined
    }
    set() {}
  }
}))

vi.mock('fix-path', () => ({ default: () => {} }))

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => '/tmp/firefly-skip-policy-test'),
    getAppPath: vi.fn(() => process.cwd()),
    getVersion: vi.fn(() => '1.0.0'),
    isPackaged: false,
    on: vi.fn()
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on: vi.fn(), handle: vi.fn() },
  shell: { openExternal: vi.fn() }
}))

vi.mock('@app/languages', () => ({
  t: (s: string) => s
}))

const mockDbService = vi.hoisted(() => ({
  db: null as any,
  updateAnalysisStageAndQuality: vi.fn(async () => {})
}))

vi.mock('../../database/database-service', () => ({
  databaseService: mockDbService
}))

vi.mock('../../config/config-db-manager', () => ({
  ConfigDbManager: {
    getInstance: () => ({
      getFileDimensions: () => []
    })
  }
}))

import type { AnalysisQueueItem, MagikaFileCategory as MagikaCategory } from '@firefly/types'
import { PerformanceTimer } from '@firefly/shared'
import { GENESIS_V1_SCHEMA } from '../../database/database'
import { FileDao } from '../../database/dao/file-dao'
import {
  BINARY_NUL_PLACEHOLDER_PREFIX,
  hasMeaningfulContent,
  isBinaryNulPlaceholder,
  NON_SCORABLE_BINARY_EXTS,
  NON_SCORABLE_MAGIKA_GROUPS,
  shouldSkipQualityScoring
} from '../file-processor/quality-scoring-skip-policy'
import { compressText } from '../../../utils/text-compressor'
import { processLocalAnalysis } from '../file-processor/process-local-analysis'

function makeMagika(overrides: Partial<MagikaCategory>): MagikaCategory {
  return {
    description: '',
    extensions: [],
    group: 'unknown',
    is_text: false,
    label: 'unknown',
    mime_type: 'application/octet-stream',
    score: 0.99,
    ...overrides
  }
}

function makeDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(GENESIS_V1_SCHEMA)
  return db
}

describe('AC-2.1: shouldSkipQualityScoring 组合安全谓词', () => {
  it('导出预期常量集合（.dat / .bin 已移出无条件集合，archive 单独按正文判定）', () => {
    expect(NON_SCORABLE_BINARY_EXTS.has('.lnk')).toBe(true)
    expect(NON_SCORABLE_BINARY_EXTS.has('.exe')).toBe(true)
    expect(NON_SCORABLE_BINARY_EXTS.has('.url')).toBe(true)
    expect(NON_SCORABLE_BINARY_EXTS.has('.dat')).toBe(false)
    expect(NON_SCORABLE_BINARY_EXTS.has('.bin')).toBe(false)
    expect(NON_SCORABLE_MAGIKA_GROUPS).toEqual(new Set(['executable', 'inode', 'font']))
    expect(BINARY_NUL_PLACEHOLDER_PREFIX).toBe('[Binary File] NUL byte detected')
  })

  it('命中跳过：.lnk / 显式二进制扩展名（大小写不敏感）', () => {
    expect(
      shouldSkipQualityScoring({
        filePath: 'C:\\Users\\demo\\Desktop\\Chrome.lnk',
        magikaCategory: makeMagika({ group: 'application', label: 'lnk', is_text: false }),
        extractedContent: '',
        isMedia: false
      })
    ).toEqual({ skip: true, reason: 'ext:.lnk' })

    expect(
      shouldSkipQualityScoring({
        filePath: 'C:\\Tools\\SETUP.EXE',
        magikaCategory: null,
        extractedContent: 'some extracted strings',
        isMedia: false
      })
    ).toEqual({ skip: true, reason: 'ext:.exe' })
  })

  it('命中跳过：Magika group 为 executable / inode / font，以及无实质正文的 archive', () => {
    for (const group of ['executable', 'inode', 'font'] as const) {
      expect(
        shouldSkipQualityScoring({
          filePath: `/tmp/sample_${group}.custom`,
          magikaCategory: makeMagika({ group, label: group, is_text: false }),
          extractedContent: '',
          isMedia: false
        })
      ).toEqual({ skip: true, reason: `magika_group:${group}` })
    }

    // archive 且无正文 / NUL 占位符 / 纯控制字符噪声 → 跳过
    for (const extractedContent of [
      '',
      null,
      `${BINARY_NUL_PLACEHOLDER_PREFIX} (skipped extraction)`,
      '\x00\x01\u200b   \n'
    ]) {
      expect(
        shouldSkipQualityScoring({
          filePath: '/tmp/bundle.zip',
          magikaCategory: makeMagika({ group: 'archive', label: 'zip', is_text: false }),
          extractedContent,
          isMedia: false
        })
      ).toEqual({ skip: true, reason: 'magika_group:archive' })
    }
  })

  it('防误杀：文本型 .dat/.bin 与含实质正文的 archive 容器文档（.docx/.epub）均返回 skip: false', () => {
    // 1. 文本型 .dat 日志（is_text: true 或有可读正文）不跳过
    expect(
      shouldSkipQualityScoring({
        filePath: '/logs/sensor_2026.dat',
        magikaCategory: makeMagika({ group: 'unknown', label: 'txt', is_text: true }),
        extractedContent: '2026-12-15 INFO temperature=24.5',
        isMedia: false
      })
    ).toEqual({ skip: false })

    // 2. 含可读正文的 .bin 文件不跳过
    expect(
      shouldSkipQualityScoring({
        filePath: '/notes/export.bin',
        magikaCategory: makeMagika({ group: 'unknown', label: 'unknown', is_text: false }),
        extractedContent: '配置摘要：主节点已上线',
        isMedia: false
      })
    ).toEqual({ skip: false })

    // 3. 纯二进制无正文 .dat/.bin 由规则 4 组合判定跳过
    expect(
      shouldSkipQualityScoring({
        filePath: '/cache/blob.dat',
        magikaCategory: makeMagika({ group: 'unknown', label: 'unknown', is_text: false }),
        extractedContent: `${BINARY_NUL_PLACEHOLDER_PREFIX}`,
        isMedia: false
      })
    ).toEqual({ skip: true, reason: 'magika_binary_no_content:unknown:unknown' })

    // 4. 被 Magika 标为 archive 但已提取正文的容器文档（如 .docx / .epub）不跳过
    expect(
      shouldSkipQualityScoring({
        filePath: '/docs/report.docx',
        magikaCategory: makeMagika({ group: 'archive', label: 'zip', is_text: false }),
        extractedContent: '2026 年度产品路线图与架构评审纪要',
        isMedia: false
      })
    ).toEqual({ skip: false })

    expect(hasMeaningfulContent('待办：买牛奶')).toBe(true)
    expect(hasMeaningfulContent(`${BINARY_NUL_PLACEHOLDER_PREFIX} (skipped)`)).toBe(false)
    expect(hasMeaningfulContent('\x00\x01\u200b   ')).toBe(false)
    expect(isBinaryNulPlaceholder(`\x00\u200b  ${BINARY_NUL_PLACEHOLDER_PREFIX} (skipped)`)).toBe(
      true
    )
    expect(
      isBinaryNulPlaceholder(`正文日志中提到了 ${BINARY_NUL_PLACEHOLDER_PREFIX} 字样`)
    ).toBe(false)
  })

  it('命中跳过：unknown/application 且 is_text===false 且无正文 / NUL 占位符 / 纯控制字符噪声', () => {
    // 1. 空正文 / null / undefined
    for (const extractedContent of ['', '   \n\t  ', null, undefined]) {
      expect(
        shouldSkipQualityScoring({
          filePath: '/tmp/blob.custom',
          magikaCategory: makeMagika({ group: 'unknown', label: 'unknown', is_text: false }),
          extractedContent,
          isMedia: false
        })
      ).toEqual({ skip: true, reason: 'magika_binary_no_content:unknown:unknown' })
    }

    // 2. application + is_text === false + NUL 占位符
    expect(
      shouldSkipQualityScoring({
        filePath: '/tmp/payload.raw',
        magikaCategory: makeMagika({ group: 'application', label: 'octet-stream', is_text: false }),
        extractedContent: '[Binary File] NUL byte detected (skipped extraction)',
        isMedia: false
      })
    ).toEqual({ skip: true, reason: 'magika_binary_no_content:application:octet-stream' })

    // 3. unknown + is_text === false + 纯控制字符/零宽字符噪声
    expect(
      shouldSkipQualityScoring({
        filePath: '/tmp/noise.raw',
        magikaCategory: makeMagika({ group: 'unknown', label: 'unknown', is_text: false }),
        extractedContent: '\x00\x01\x02\x07\u200b\u200d\ufeff   \r\n\t',
        isMedia: false
      })
    ).toEqual({ skip: true, reason: 'magika_binary_no_content:unknown:unknown' })
  })

  it('防误杀：媒体文件（isMedia=true）一律不跳过（护栏 1 优先级最高）', () => {
    expect(
      shouldSkipQualityScoring({
        filePath: '/photos/IMG_0001.jpg',
        magikaCategory: makeMagika({ group: 'unknown', label: 'unknown', is_text: false }),
        extractedContent: '',
        isMedia: true
      })
    ).toEqual({ skip: false })

    expect(
      shouldSkipQualityScoring({
        filePath: '/photos/weird.bin',
        magikaCategory: makeMagika({ group: 'executable', label: 'pebin', is_text: false }),
        extractedContent: '',
        isMedia: true
      })
    ).toEqual({ skip: false })
  })

  it('防误杀：unknown && is_text===true、unknown && 极短实质正文(<10字)、is_text 缺失、document/code/text 均不跳过', () => {
    // unknown + is_text === true
    expect(
      shouldSkipQualityScoring({
        filePath: '/notes/empty.note',
        magikaCategory: makeMagika({ group: 'unknown', label: 'unknown', is_text: true }),
        extractedContent: '',
        isMedia: false
      })
    ).toEqual({ skip: false })

    // unknown + is_text === false 但含 <10 字真实短笔记
    expect(
      shouldSkipQualityScoring({
        filePath: '/notes/todo',
        magikaCategory: makeMagika({ group: 'unknown', label: 'unknown', is_text: false }),
        extractedContent: '待办：买牛奶',
        isMedia: false
      })
    ).toEqual({ skip: false })

    // is_text 为 undefined 时不误跳
    expect(
      shouldSkipQualityScoring({
        filePath: '/notes/unknown-flag.datx',
        magikaCategory: {
          ...makeMagika({ group: 'unknown', label: 'unknown' }),
          is_text: undefined as any
        },
        extractedContent: '',
        isMedia: false
      })
    ).toEqual({ skip: false })

    // document / code / text 均不跳过
    for (const group of ['document', 'code', 'text']) {
      expect(
        shouldSkipQualityScoring({
          filePath: `/docs/file.${group}`,
          magikaCategory: makeMagika({ group, label: group, is_text: false }),
          extractedContent: '',
          isMedia: false
        })
      ).toEqual({ skip: false })
    }
  })
})

describe('AC-2.2: processLocalAnalysis 跳过与复用全链路契约', () => {
  beforeEach(() => {
    mockDbService.db = null
    mockDbService.updateAnalysisStageAndQuality.mockClear()
  })

  function makeQueueItem(name: string, filePath: string): AnalysisQueueItem {
    return {
      id: 1,
      path: filePath,
      name,
      status: 'analyzing',
      progress: 0
    } as AnalysisQueueItem
  }

  it('跳过 .lnk 评分：0 次调用 processFileWithTimeout，Stage 3 写全 NULL，Stage 4 透传 undefined', async () => {
    const processFileWithTimeout = vi.fn()
    const quickAnalyzeFile = vi.fn(async () => ({ smartName: 'Chrome 快捷方式', tags: [] }))
    const updateItemStatus = vi.fn()
    const timer = new PerformanceTimer()

    const { processResult } = await processLocalAnalysis(
      makeQueueItem('Chrome.lnk', 'C:\\Users\\demo\\Desktop\\Chrome.lnk'),
      'fp-lnk-001',
      {
        path: 'C:\\Users\\demo\\Desktop\\Chrome.lnk',
        name: 'Chrome.lnk',
        type: 'other',
        size: 1024,
        content: '',
        metadata: {}
      } as any,
      undefined,
      'C:\\Users\\demo\\Desktop',
      timer,
      {
        fileProcessor: { processFileWithTimeout } as any,
        dimensionAnalyzer: { quickAnalyzeFile } as any,
        errorRecoveryConfig: {} as any
      },
      {
        language: 'zh-CN',
        directoryContext: null,
        magikaCategory: makeMagika({ group: 'application', label: 'lnk', is_text: false }),
        isSpeedy: false
      },
      updateItemStatus
    )

    expect(processFileWithTimeout).not.toHaveBeenCalled()
    expect(processResult.qualityScore).toBeNull()
    expect(processResult.qualityConfidence).toBeNull()
    expect(processResult.qualityReasoning).toBeNull()
    expect(processResult.qualityCriteria).toBeNull()
    expect(processResult.qualitySkipped).toBe(true)

    expect(mockDbService.updateAnalysisStageAndQuality).toHaveBeenCalledWith('fp-lnk-001', 3, {
      qualityScore: null,
      qualityConfidence: null,
      qualityReasoning: null,
      qualityCriteria: null
    })

    expect(quickAnalyzeFile).toHaveBeenCalledTimes(1)
    // 第 11 个参数（索引 10）为 qualityScore，必须为 undefined 而非 3
    expect(quickAnalyzeFile.mock.calls[0][10]).toBeUndefined()
    // 第 16 个参数（索引 15）为 enableGeoLocation，非媒体必须为 false
    expect(quickAnalyzeFile.mock.calls[0][15]).toBe(false)
  })

  it('媒体文件绝不跳过评分，且向 Stage 4 透传有效质量分与独立 enableGeoLocation=true', async () => {
    const processFileWithTimeout = vi.fn(async () => ({
      content: '',
      metadata: { gps: { lat: 31.23, lng: 121.47 } },
      qualityScore: 8,
      qualityConfidence: 0.92,
      qualityReasoning: '画面清晰',
      qualityCriteria: { clarity: 8 },
      multimodalContent: '上海外滩夜景'
    }))
    const quickAnalyzeFile = vi.fn(async () => ({ smartName: '外滩夜景', tags: [] }))
    const timer = new PerformanceTimer()

    const { processResult } = await processLocalAnalysis(
      makeQueueItem('IMG_2026.jpg', '/photos/IMG_2026.jpg'),
      'fp-img-001',
      {
        path: '/photos/IMG_2026.jpg',
        name: 'IMG_2026.jpg',
        type: 'image',
        size: 204800,
        content: '',
        metadata: {}
      } as any,
      'thumbs/img.jpg',
      '/photos',
      timer,
      {
        fileProcessor: { processFileWithTimeout } as any,
        dimensionAnalyzer: { quickAnalyzeFile } as any,
        errorRecoveryConfig: {} as any
      },
      {
        language: 'zh-CN',
        directoryContext: null,
        magikaCategory: makeMagika({ group: 'unknown', label: 'unknown', is_text: false }),
        isSpeedy: false
      },
      vi.fn()
    )

    expect(processFileWithTimeout).toHaveBeenCalledTimes(1)
    expect(processResult.qualityScore).toBe(8)
    expect(quickAnalyzeFile.mock.calls[0][10]).toBe(8)
    expect(quickAnalyzeFile.mock.calls[0][15]).toBe(true)
  })

  it('图片/视频在 Stage 3 评分失败（qualityScore=null）时，Stage 4 仍透传 enableGeoLocation=true；音频透传 false', async () => {
    const processFileWithTimeout = vi.fn(async () => ({
      content: '',
      metadata: { gps: { lat: 31.23, lng: 121.47 } },
      qualityScore: null,
      qualityConfidence: null,
      qualityReasoning: null,
      qualityCriteria: null,
      multimodalContent: undefined
    }))

    // 1. 图片评分失败/超时（qualityScore=null）→ enableGeoLocation=true
    const imgQuickAnalyze = vi.fn(async () => ({ smartName: '外滩照片', tags: [] }))
    await processLocalAnalysis(
      makeQueueItem('broken.heic', '/photos/broken.heic'),
      'fp-img-fail',
      {
        path: '/photos/broken.heic',
        name: 'broken.heic',
        type: 'image',
        size: 102400,
        content: '',
        metadata: { gps: { lat: 31.23, lng: 121.47 } }
      } as any,
      undefined,
      '/photos',
      new PerformanceTimer(),
      {
        fileProcessor: { processFileWithTimeout } as any,
        dimensionAnalyzer: { quickAnalyzeFile: imgQuickAnalyze } as any,
        errorRecoveryConfig: {} as any
      },
      {
        language: 'zh-CN',
        directoryContext: null,
        magikaCategory: makeMagika({ group: 'image', label: 'heic', is_text: false }),
        isSpeedy: false
      },
      vi.fn()
    )
    expect(imgQuickAnalyze.mock.calls[0][10]).toBeUndefined()
    expect(imgQuickAnalyze.mock.calls[0][15]).toBe(true)

    // 2. 视频评分失败/超时（qualityScore=null）→ enableGeoLocation=true
    const vidQuickAnalyze = vi.fn(async () => ({ smartName: '外滩视频', tags: [] }))
    await processLocalAnalysis(
      makeQueueItem('clip.mp4', '/videos/clip.mp4'),
      'fp-vid-fail',
      {
        path: '/videos/clip.mp4',
        name: 'clip.mp4',
        type: 'video',
        size: 512000,
        content: '',
        metadata: { gps: { lat: 31.23, lng: 121.47 } }
      } as any,
      undefined,
      '/videos',
      new PerformanceTimer(),
      {
        fileProcessor: { processFileWithTimeout } as any,
        dimensionAnalyzer: { quickAnalyzeFile: vidQuickAnalyze } as any,
        errorRecoveryConfig: {} as any
      },
      {
        language: 'zh-CN',
        directoryContext: null,
        magikaCategory: makeMagika({ group: 'video', label: 'mp4', is_text: false }),
        isSpeedy: false
      },
      vi.fn()
    )
    expect(vidQuickAnalyze.mock.calls[0][10]).toBeUndefined()
    expect(vidQuickAnalyze.mock.calls[0][15]).toBe(true)

    // 3. 音频文件 → enableGeoLocation=false
    const audioQuickAnalyze = vi.fn(async () => ({ smartName: '会议录音', tags: [] }))
    await processLocalAnalysis(
      makeQueueItem('voice.mp3', '/audio/voice.mp3'),
      'fp-audio-001',
      {
        path: '/audio/voice.mp3',
        name: 'voice.mp3',
        type: 'audio',
        size: 64000,
        content: '',
        metadata: {}
      } as any,
      undefined,
      '/audio',
      new PerformanceTimer(),
      {
        fileProcessor: { processFileWithTimeout } as any,
        dimensionAnalyzer: { quickAnalyzeFile: audioQuickAnalyze } as any,
        errorRecoveryConfig: {} as any
      },
      {
        language: 'zh-CN',
        directoryContext: null,
        magikaCategory: makeMagika({ group: 'audio', label: 'mp3', is_text: false }),
        isSpeedy: false
      },
      vi.fn()
    )
    expect(audioQuickAnalyze.mock.calls[0][15]).toBe(false)
  })

  it('存量已有 quality_score=6 的 .lnk 在 initialStage===3 恢复与 forceReanalyze 重分析两条路径均优先触发跳过并清空为 NULL', async () => {
    const db = makeDb()
    try {
      const fp = 'fp-legacy-lnk-6'
      db.prepare('INSERT INTO files (file_fingerprint, extension) VALUES (?, ?)').run(fp, '.lnk')
      db.prepare(
        `INSERT INTO file_contents (file_fingerprint, quality_score, quality_confidence, quality_reasoning, quality_criteria, analysis_stats)
         VALUES (?, 6, 0.85, 'legacy fake score', '{"clarity":6}', '{"analysis_stage":3}')`
      ).run(fp)

      mockDbService.db = db

      for (const forceReanalyze of [false, true]) {
        mockDbService.updateAnalysisStageAndQuality.mockClear()
        const processFileWithTimeout = vi.fn()
        const quickAnalyzeFile = vi.fn(async () => ({ smartName: 'Chrome 快捷方式', tags: [] }))

        const { processResult } = await processLocalAnalysis(
          makeQueueItem('Chrome.lnk', 'C:\\Desktop\\Chrome.lnk'),
          fp,
          {
            path: 'C:\\Desktop\\Chrome.lnk',
            name: 'Chrome.lnk',
            type: 'other',
            size: 512,
            content: '',
            metadata: {}
          } as any,
          undefined,
          'C:\\Desktop',
          new PerformanceTimer(),
          {
            fileProcessor: { processFileWithTimeout } as any,
            dimensionAnalyzer: { quickAnalyzeFile } as any,
            errorRecoveryConfig: {} as any
          },
          {
            language: 'zh-CN',
            directoryContext: null,
            magikaCategory: makeMagika({ group: 'application', label: 'lnk', is_text: false }),
            isSpeedy: false,
            initialStage: 3,
            forceReanalyze
          },
          vi.fn()
        )

        expect(processFileWithTimeout).not.toHaveBeenCalled()
        expect(processResult.qualitySkipped).toBe(true)
        expect(processResult.qualityScore).toBeNull()
        expect(processResult.qualityConfidence).toBeNull()
        expect(processResult.qualityReasoning).toBeNull()
        expect(processResult.qualityCriteria).toBeNull()
        expect(mockDbService.updateAnalysisStageAndQuality).toHaveBeenCalledWith(fp, 3, {
          qualityScore: null,
          qualityConfidence: null,
          qualityReasoning: null,
          qualityCriteria: null
        })
        expect(quickAnalyzeFile.mock.calls[0][10]).toBeUndefined()
        expect(quickAnalyzeFile.mock.calls[0][15]).toBe(false)
      }
    } finally {
      db.close()
    }
  })

  it('非跳过文件在 initialStage === 3 && !forceReanalyze 复用 quality_score = NULL 记录时不篡改为 3 / 0.5', async () => {
    const db = makeDb()
    try {
      db.prepare('INSERT INTO files (file_fingerprint, extension) VALUES (?, ?)').run(
        'fp-reuse-null',
        '.txt'
      )
      db.prepare(
        `INSERT INTO file_contents (file_fingerprint, quality_score, quality_confidence, quality_reasoning, quality_criteria)
         VALUES (?, NULL, NULL, NULL, NULL)`
      ).run('fp-reuse-null')

      mockDbService.db = db

      const processFileWithTimeout = vi.fn()
      const quickAnalyzeFile = vi.fn(async () => ({ smartName: '复用笔记', tags: [] }))
      const timer = new PerformanceTimer()

      const { processResult } = await processLocalAnalysis(
        makeQueueItem('notes.txt', 'C:\\Desktop\\notes.txt'),
        'fp-reuse-null',
        {
          path: 'C:\\Desktop\\notes.txt',
          name: 'notes.txt',
          type: 'text',
          size: 512,
          content: '会议纪要正文',
          metadata: {}
        } as any,
        undefined,
        'C:\\Desktop',
        timer,
        {
          fileProcessor: { processFileWithTimeout } as any,
          dimensionAnalyzer: { quickAnalyzeFile } as any,
          errorRecoveryConfig: {} as any
        },
        {
          language: 'zh-CN',
          directoryContext: null,
          magikaCategory: makeMagika({ group: 'text', label: 'txt', is_text: true }),
          isSpeedy: false,
          initialStage: 3,
          forceReanalyze: false
        },
        vi.fn()
      )

      expect(processFileWithTimeout).not.toHaveBeenCalled()
      expect(processResult.qualitySkipped).toBeUndefined()
      expect(processResult.qualityScore).toBeNull()
      expect(processResult.qualityConfidence).toBeNull()
      expect(quickAnalyzeFile.mock.calls[0][10]).toBeUndefined()
    } finally {
      db.close()
    }
  })

  it('Stage 3 恢复时，被标为 archive 且 fileInfo.content 为空但库内已有提取正文的容器文档不被误跳过', async () => {
    const db = makeDb()
    try {
      const fp = 'fp-archive-docx-resume'
      db.prepare('INSERT INTO files (file_fingerprint, extension) VALUES (?, ?)').run(fp, '.docx')
      db.prepare(
        `INSERT INTO file_contents (file_fingerprint, content, quality_score, quality_confidence, analysis_stats)
         VALUES (?, ?, 8, 0.9, '{"analysis_stage":3}')`
      ).run(fp, compressText('2026 年度财务审计报告正文内容'))

      mockDbService.db = db

      const processFileWithTimeout = vi.fn()
      const quickAnalyzeFile = vi.fn(async () => ({ smartName: '财务审计报告', tags: [] }))

      const { processResult } = await processLocalAnalysis(
        makeQueueItem('audit.docx', 'C:\\Docs\\audit.docx'),
        fp,
        {
          path: 'C:\\Docs\\audit.docx',
          name: 'audit.docx',
          type: 'document',
          size: 4096,
          content: '',
          metadata: {}
        } as any,
        undefined,
        'C:\\Docs',
        new PerformanceTimer(),
        {
          fileProcessor: { processFileWithTimeout } as any,
          dimensionAnalyzer: { quickAnalyzeFile } as any,
          errorRecoveryConfig: {} as any
        },
        {
          language: 'zh-CN',
          directoryContext: null,
          magikaCategory: makeMagika({ group: 'archive', label: 'zip', is_text: false }),
          isSpeedy: false,
          initialStage: 3,
          forceReanalyze: false
        },
        vi.fn()
      )

      expect(processFileWithTimeout).not.toHaveBeenCalled()
      expect(processResult.qualitySkipped).toBeUndefined()
      expect(processResult.qualityScore).toBe(8)
      expect(processResult.qualityConfidence).toBe(0.9)
      expect(quickAnalyzeFile.mock.calls[0][10]).toBe(8)
    } finally {
      db.close()
    }
  })
})

describe('AC-2.3: FileDao 显式 NULL 落库与 clearQuality 清空存量假分', () => {
  it('updateAnalysisStageAndQuality 区分 undefined（保留）与 null（显式清空为 SQLite NULL）', async () => {
    const db = makeDb()
    try {
      const dao = new FileDao(db)
      const fp = 'fp-stage3-clear'
      db.prepare('INSERT INTO files (file_fingerprint, extension) VALUES (?, ?)').run(fp, '.lnk')
      db.prepare(
        `INSERT INTO file_contents (file_fingerprint, quality_score, quality_confidence, quality_reasoning, quality_criteria, analysis_stats)
         VALUES (?, 6, 0.8, 'old reasoning', '{"clarity":6}', '{"analysis_stage":3}')`
      ).run(fp)

      // 传 undefined 时应跳过质量列更新，保留存量值
      await dao.updateAnalysisStageAndQuality(fp, 3, {
        qualityScore: undefined,
        qualityConfidence: undefined,
        qualityReasoning: undefined,
        qualityCriteria: undefined
      })
      const kept = db
        .prepare(
          'SELECT quality_score, quality_confidence, quality_reasoning, quality_criteria FROM file_contents WHERE file_fingerprint = ?'
        )
        .get(fp) as any
      expect(kept).toEqual({
        quality_score: 6,
        quality_confidence: 0.8,
        quality_reasoning: 'old reasoning',
        quality_criteria: '{"clarity":6}'
      })

      // 传 null 时应显式写入 SQLite NULL（quality_criteria 不写成字符串 "null"）
      await dao.updateAnalysisStageAndQuality(fp, 3, {
        qualityScore: null,
        qualityConfidence: null,
        qualityReasoning: null,
        qualityCriteria: null
      })
      const cleared = db
        .prepare(
          'SELECT quality_score, quality_confidence, quality_reasoning, quality_criteria FROM file_contents WHERE file_fingerprint = ?'
        )
        .get(fp) as any
      expect(cleared).toEqual({
        quality_score: null,
        quality_confidence: null,
        quality_reasoning: null,
        quality_criteria: null
      })
    } finally {
      db.close()
    }
  })

  it('updateFileAnalysisResult 支持 clearQuality: true 彻底清空存量假分，默认保持 COALESCE 语义', async () => {
    const db = makeDb()
    try {
      const dao = new FileDao(db)
      const fp = 'fp-crud-clear'
      db.prepare('INSERT INTO files (file_fingerprint, extension) VALUES (?, ?)').run(fp, '.lnk')
      db.prepare(`INSERT INTO workspaces (workspace_id, path, name) VALUES (1, '/ws', 'ws')`).run()
      db.prepare(
        `INSERT INTO workspace_directories (id, workspace_id, path, name) VALUES (1, 1, '/ws', 'ws')`
      ).run()
      db.prepare(
        `INSERT INTO workspace_files
           (id, workspace_id, directory_id, path, name, file_fingerprint, is_analyzed, status)
         VALUES (1, 1, 1, '/ws/app.lnk', 'app.lnk', ?, 1, 1)`
      ).run(fp)
      db.prepare(
        `INSERT INTO file_contents (file_fingerprint, quality_score, quality_confidence, quality_reasoning, quality_criteria, analysis_stats)
         VALUES (?, 6, 0.85, 'legacy score', '{"completeness":6}', '{"analysis_stage":4}')`
      ).run(fp)

      // 1. 默认未传 clearQuality 时，qualityScore: null 走 COALESCE 保留存量假分（100% 向后兼容）
      await dao.updateFileAnalysisResult('1', {
        contentHash: fp,
        qualityScore: null,
        qualityConfidence: null,
        qualityReasoning: null,
        qualityCriteria: null
      })
      const afterDefault = db
        .prepare(
          'SELECT quality_score, quality_confidence, quality_reasoning, quality_criteria FROM file_contents WHERE file_fingerprint = ?'
        )
        .get(fp) as any
      expect(afterDefault).toEqual({
        quality_score: 6,
        quality_confidence: 0.85,
        quality_reasoning: 'legacy score',
        quality_criteria: '{"completeness":6}'
      })

      // 2. clearQuality: true 时显式将四项质量字段置为 SQLite NULL
      await dao.updateFileAnalysisResult('1', {
        contentHash: fp,
        qualityScore: null,
        qualityConfidence: null,
        qualityReasoning: null,
        qualityCriteria: null,
        clearQuality: true
      })
      const afterClear = db
        .prepare(
          'SELECT quality_score, quality_confidence, quality_reasoning, quality_criteria FROM file_contents WHERE file_fingerprint = ?'
        )
        .get(fp) as any
      expect(afterClear).toEqual({
        quality_score: null,
        quality_confidence: null,
        quality_reasoning: null,
        quality_criteria: null
      })
    } finally {
      db.close()
    }
  })
})
