import Database from 'better-sqlite3'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CONTROLLED_CONCEPTS,
  CONTROLLED_CONCEPT_DETAILS,
  DIMENSION_CODES,
  concept
} from '@firefly/shared'

vi.mock('electron', () => ({
  app: {
    getPath: () => os.tmpdir(),
    isPackaged: false,
    getLocale: () => 'zh-CN'
  }
}))

vi.mock('electron-conf', () => ({
  Conf: class {
    get() {
      return undefined
    }
    set() {}
  }
}))

vi.mock('@app/languages', () => ({
  t: (text: string, vars?: Record<string, any>) =>
    vars ? text.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? '')) : text
}))

import { GENESIS_V1_SCHEMA } from '../../database/database'
import {
  SAFETY_OWNED_DIMENSION_CODES,
  buildVideoTimelineNamingEvidence,
  collectControlledAncestorCodes,
  isExcludedVideoNamingCode,
  prepareVideoNamingContext,
  pruneAncestorTimelineTags,
  synthesizeVideoCoreNameFromTags
} from '../file-processor/video-timeline-context'
import { processLocalAnalysis } from '../file-processor/process-local-analysis'
import { processQuickNameAnalysis } from '../file-processor/process-quick-name-analysis'

function createInMemoryDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(GENESIS_V1_SCHEMA)
  return db
}

function seedFile(db: Database.Database, fp: string) {
  db.prepare(
    `INSERT INTO files (file_fingerprint, smart_name, size, extension, file_group)
     VALUES (?, ?, 102400, '.mp4', 'video')`
  ).run(fp, 'a1b2c3d4e5f67890.mp4')
}

function insertChunk(
  db: Database.Database,
  fp: string,
  idx: number,
  startSec: number,
  endSec: number,
  meta: unknown
) {
  const metaStr = typeof meta === 'string' ? meta : JSON.stringify(meta)
  db.prepare(
    `INSERT INTO file_video_chunks (
       file_fingerprint, chunk_index, start_sec, end_sec, meta
     ) VALUES (?, ?, ?, ?, ?)`
  ).run(fp, idx, startSec, endSec, metaStr)
}

describe('video-timeline-context (AC-6 / AC-10 / AC-11 / AC-13)', () => {
  let db: Database.Database
  let tmpDir: string
  let dummyCoverPath: string

  beforeAll(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ff-timeline-test-'))
    dummyCoverPath = path.join(tmpDir, 'cover.webp')
    await fs.promises.writeFile(dummyCoverPath, Buffer.from('mock-webp-bytes'))
  })

  afterAll(async () => {
    if (tmpDir) {
      await fs.promises.rm(tmpDir, { recursive: true, force: true })
    }
  })

  beforeEach(() => {
    db = createInMemoryDb()
  })

  afterEach(() => {
    db.close()
  })

  it('AC-10 & AC-13 (TS 侧): 10 有效切片夹具（含 50% 黑帧、缺 visual_tags、空数组、畸形 JSON、同片重复 code、0.50 边界、父子剪枝与 1e-4 量化全序）', () => {
    const fp = 'fp_10_valid_slices'
    seedFile(db, fp)

    const catCode = 'omw.02121620.n'
    const animalCode = 'omw.00015388.n'
    const beachCode = 'omw.09217230.n'
    const rareNoiseCode = 'omw.04334599.n'
    const edgePassCode = 'omw.15169248.n'
    const lowConfCode = 'omw.03001627.n'
    const blackNoiseCode = 'omw.04960277.n'
    const safetyCode = concept('R-18') || 'omw.00844254.n'

    // 10 个有效非退化切片（chunk 0..9）+ 10 个退化黑帧切片（chunk 10..19）+ 1 个畸形 JSON（chunk 20）
    // chunk 0: 首切片非黑，含动物（父）+ 猫（子，同片重复 2 次取 MAX=0.80），含非法 confidence(NaN/1.5/-0.1) 与安全维度 R-18
    insertChunk(db, fp, 0, 0, 10, {
      degenerate_blank: false,
      visual_tags: [
        { code: animalCode, confidence: 0.92 },
        { code: catCode, confidence: 0.65, via_parent_code: animalCode },
        { code: catCode, confidence: 0.8, via_parent_code: animalCode },
        { code: catCode, confidence: 1.5, via_parent_code: animalCode },
        { code: safetyCode, confidence: 0.99, via_parent_code: DIMENSION_CODES.CONTENT_RATING },
        { code: '_ext.deadbeef', confidence: 0.95 },
        { code: concept('横屏'), confidence: 0.95 }
      ]
    })
    // chunk 1..3: 猫 + 动物 + 海滩
    for (let i = 1; i <= 3; i++) {
      insertChunk(db, fp, i, i * 10, (i + 1) * 10, {
        degenerate_blank: false,
        visual_tags: [
          { code: animalCode, confidence: 0.9 },
          { code: catCode, confidence: 0.8, via_parent_code: animalCode },
          { code: beachCode, confidence: 0.72 }
        ]
      })
    }
    // chunk 4: 0.50 边界通过 + 0.499 淘汰 + 单帧低置信噪声 (<0.75，N=10>=3 应被阻尼淘汰)
    insertChunk(db, fp, 4, 40, 50, {
      degenerate_blank: false,
      visual_tags: [
        { code: edgePassCode, confidence: 0.5 },
        { code: lowConfCode, confidence: 0.499 },
        { code: rareNoiseCode, confidence: 0.74 }
      ]
    })
    // chunk 5: 日落再次命中（2 切片命中，避免单帧阻尼）
    insertChunk(db, fp, 5, 50, 60, {
      degenerate_blank: false,
      visual_tags: [{ code: edgePassCode, confidence: 0.5 }]
    })
    // chunk 6..7: 空 visual_tags 数组（仍计入有效切片分母 N）
    insertChunk(db, fp, 6, 60, 70, { degenerate_blank: false, visual_tags: [] })
    insertChunk(db, fp, 7, 70, 80, { degenerate_blank: false, visual_tags: [] })
    // chunk 8..9: 无 visual_tags 字段（仍计入有效切片分母 N，使 N 严格等于 10）
    insertChunk(db, fp, 8, 80, 90, { degenerate_blank: false })
    insertChunk(db, fp, 9, 90, 100, { degenerate_blank: false })

    // chunk 10..19: 50% 退化黑帧（不计入分母 N，且不触发 hasDegenerateRepFrame 因为 chunk 0 正常）
    for (let i = 10; i < 20; i++) {
      insertChunk(db, fp, i, i * 10, (i + 1) * 10, {
        degenerate_blank: true,
        visual_tags: [{ code: blackNoiseCode, confidence: 0.99 }]
      })
    }
    // chunk 20: 畸形 JSON 行（严禁抛错）
    insertChunk(db, fp, 20, 200, 210, '{broken json...')

    const evidence = buildVideoTimelineNamingEvidence({
      db,
      fileFingerprint: fp,
      language: 'zh-CN'
    })

    // chunk 0 正常 -> hasDegenerateRepFrame 必为 false（不被中段黑场误杀）
    expect(evidence.hasDegenerateRepFrame).toBe(false)

    const codes = evidence.topTags.map(t => t.code)
    // 截断前父子剪枝：动物(父)被猫(子)剪除
    expect(codes).toContain(catCode)
    expect(codes).not.toContain(animalCode)
    expect(codes).toContain(beachCode)
    expect(codes).toContain(edgePassCode)
    // 单帧阻尼(<0.75) / 低于0.50 / 安全维度 / 物理元数据 / _ext.{hash8} / 黑帧标签全部拦截
    expect(codes).not.toContain(rareNoiseCode)
    expect(codes).not.toContain(lowConfCode)
    expect(codes).not.toContain(safetyCode)
    expect(codes).not.toContain('_ext.deadbeef')
    expect(codes).not.toContain(concept('横屏'))
    expect(codes).not.toContain(blackNoiseCode)

    // 核对 N = 10 分母公式：猫 hits=4, mean=0.80 => 0.80 * sqrt(4/10) ≈ 0.505964
    const catItem = evidence.topTags.find(t => t.code === catCode)!
    expect(catItem.sliceHits).toBe(4)
    expect(catItem.meanConf).toBeCloseTo(0.8, 4)
    expect(catItem.rankingScore).toBeCloseTo(0.8 * Math.sqrt(4 / 10), 4)

    // 核对海滩 hits=3, mean=0.72 => 0.72 * sqrt(3/10) ≈ 0.39436
    const beachItem = evidence.topTags.find(t => t.code === beachCode)!
    expect(beachItem.sliceHits).toBe(3)
    expect(beachItem.rankingScore).toBeCloseTo(0.72 * Math.sqrt(3 / 10), 4)

    // 排序顺序：猫 > 海滩 > 日落
    expect(codes.indexOf(catCode)).toBeLessThan(codes.indexOf(beachCode))
    expect(codes.indexOf(beachCode)).toBeLessThan(codes.indexOf(edgePassCode))

    // 提示词长度 <= 300 Unicode 码点且不含安全码与 _ext
    expect(Array.from(evidence.promptText).length).toBeLessThanOrEqual(300)
    expect(evidence.promptText).not.toContain('R-18')
    expect(evidence.promptText).not.toContain('_ext.')
  })

  it('AC-6: 720-chunk 内存 SQLite 夹具下 buildVideoTimelineNamingEvidence 耗时 < 15ms 且输出 <= 300 码点', () => {
    const fp = 'fp_720_chunks_perf'
    seedFile(db, fp)

    const sampleCodes = [
      concept('海滩'),
      concept('日落'),
      concept('冲浪'),
      concept('帆船'),
      concept('海岸线'),
      concept('旅行'),
      concept('摄影'),
      concept('风景'),
      concept('无人机航拍'),
      concept('夏日度假')
    ]

    const insertMany = db.transaction(() => {
      for (let i = 0; i < 720; i++) {
        const c1 = sampleCodes[i % sampleCodes.length]
        const c2 = sampleCodes[(i + 3) % sampleCodes.length]
        insertChunk(db, fp, i, i * 5, (i + 1) * 5, {
          degenerate_blank: false,
          visual_tags: [
            { code: c1, confidence: 0.78 },
            { code: c2, confidence: 0.71 }
          ]
        })
      }
    })
    insertMany()

    // 预热一次消除 SQLite stmt 编译抖动后测量
    buildVideoTimelineNamingEvidence({ db, fileFingerprint: fp, language: 'zh-CN' })
    const start = performance.now()
    const evidence = buildVideoTimelineNamingEvidence({
      db,
      fileFingerprint: fp,
      language: 'zh-CN'
    })
    const elapsedMs = performance.now() - start

    expect(evidence.topTags.length).toBeGreaterThan(0)
    expect(Array.from(evidence.promptText).length).toBeLessThanOrEqual(300)
    expect(elapsedMs).toBeLessThan(15)
  })

  it('首切片 degenerate_blank=1 准确置 hasDegenerateRepFrame=true 并使 prepareVideoNamingContext 屏蔽封面', async () => {
    const fp = 'fp_seg0_black'
    seedFile(db, fp)
    insertChunk(db, fp, 0, 0, 10, { degenerate_blank: true, visual_tags: [] })
    insertChunk(db, fp, 1, 10, 20, {
      degenerate_blank: false,
      visual_tags: [
        { code: concept('旅行'), confidence: 0.85 },
        { code: concept('美食'), confidence: 0.82 }
      ]
    })

    const prepareVisualInput = vi.fn(async () => ({ usable: true }))
    const ctx = await prepareVideoNamingContext({
      db,
      fileFingerprint: fp,
      language: 'zh-CN',
      rootWorkspaceDirPath: tmpDir,
      thumbnailRelativePath: 'cover.webp',
      prepareVisualInput
    })

    expect(ctx.hasDegenerateRepFrame).toBe(true)
    expect(ctx.videoCoverPath).toBeUndefined()
    // 首切片退化短路，无需再调用 prepareVisualInput
    expect(prepareVisualInput).not.toHaveBeenCalled()
    expect(ctx.videoTimelineContext).toBeTruthy()
  })

  it('synthesizeVideoCoreNameFromTags 遵循整标签贪心与 CJK<=14 / 空格语种<=48 码点规则', () => {
    expect(synthesizeVideoCoreNameFromTags(['海滩', '日落', '旅行'], 'zh-CN')).toBe('海滩日落')
    expect(synthesizeVideoCoreNameFromTags(['Beach', 'Sunset', 'Travel'], 'en-US')).toBe(
      'Beach Sunset'
    )
    // 超过 14 码点的第二标签不腰斩
    expect(
      synthesizeVideoCoreNameFromTags(['海滩', '这是一个超过十四个字符的超长标签名'], 'zh-CN')
    ).toBe('海滩')
  })

  it('AC-11: full 有效 Stage 3 视觉编码 <= 1 次，full 纯黑封面 0 次，quick_name 有效封面 1 次，原始 fileInfo.content 零污染', async () => {
    const rawContent = '原始视频字幕正文'
    const baseItem = {
      id: 'item-1',
      name: 'a1b2c3d4e5f67890.mp4',
      path: 'D:\\videos\\a1b2c3d4e5f67890.mp4',
      type: 'video'
    } as any
    const timer = {
      start: vi.fn(),
      end: vi.fn(),
      startStage: vi.fn(),
      endStage: vi.fn(),
      getTotalDuration: vi.fn(() => 1000)
    } as any

    // 1. full 模式 + 有效封面 + Stage 3 返回非空洞 multimodalContent -> Stage 3 吃图 (1)，Stage 4 不传图 (0)，总计 1 次
    const fullImageCalls: string[] = []
    const fullDeps = {
      fileProcessor: {
        processFileWithTimeout: vi.fn(async (_fp: string, _info: any, thumbPath?: string) => {
          if (thumbPath) fullImageCalls.push(`stage3:${thumbPath}`)
          return {
            qualityScore: 4,
            multimodalContent: '航拍海岸线日落与冲浪者划水画面',
            author: ''
          }
        })
      },
      dimensionAnalyzer: {
        quickAnalyzeFile: vi.fn(async (...args: any[]) => {
          const videoOpts = args[14]
          if (videoOpts?.visualCoverPath) {
            fullImageCalls.push(`stage4:${videoOpts.visualCoverPath}`)
          }
          return { smartName: '海岸日落冲浪', description: '海岸日落冲浪', tags: {} }
        })
      }
    } as any

    const fileInfoFull = {
      path: baseItem.path,
      name: baseItem.name,
      type: 'video',
      size: 102400,
      content: rawContent,
      metadata: {}
    }

    await processLocalAnalysis(
      baseItem,
      'fp_full_valid',
      fileInfoFull,
      'cover.webp',
      tmpDir,
      timer,
      fullDeps,
      {
        language: 'zh-CN',
        magikaCategory: { group: 'video' },
        videoCoverPath: dummyCoverPath,
        videoCoverPrechecked: true,
        videoTimelineContext: '高频画面标签: 海滩、冲浪'
      },
      vi.fn()
    )

    expect(fullImageCalls).toHaveLength(1)
    expect(fullImageCalls[0]).toBe(`stage3:${dummyCoverPath}`)
    expect(fileInfoFull.content).toBe(rawContent)

    // 2. full 模式 + 纯黑封面（预检置 videoCoverPath=undefined）-> Stage 3 & Stage 4 均为 0 次
    const blackImageCalls: string[] = []
    const blackDeps = {
      fileProcessor: {
        processFileWithTimeout: vi.fn(async (_fp: string, _info: any, thumbPath?: string) => {
          if (thumbPath) blackImageCalls.push(`stage3:${thumbPath}`)
          return { qualityScore: 3, multimodalContent: '' }
        })
      },
      dimensionAnalyzer: {
        quickAnalyzeFile: vi.fn(async (...args: any[]) => {
          const videoOpts = args[14]
          if (videoOpts?.visualCoverPath) {
            blackImageCalls.push(`stage4:${videoOpts.visualCoverPath}`)
          }
          return { smartName: '海岸冲浪', description: '海岸冲浪', tags: {} }
        })
      }
    } as any

    await processLocalAnalysis(
      baseItem,
      'fp_full_black',
      { ...fileInfoFull },
      'cover.webp',
      tmpDir,
      timer,
      blackDeps,
      {
        language: 'zh-CN',
        magikaCategory: { group: 'video' },
        videoCoverPath: undefined,
        videoCoverPrechecked: true,
        videoTimelineContext: '高频画面标签: 海滩、冲浪'
      },
      vi.fn()
    )
    expect(blackImageCalls).toHaveLength(0)

    // 3. quick_name 模式 + 有效封面 -> Stage 4 恰 1 次传图
    const quickImageCalls: string[] = []
    const quickDeps = {
      dimensionAnalyzer: {
        quickAnalyzeFile: vi.fn(async (...args: any[]) => {
          const videoOpts = args[14]
          if (videoOpts?.visualCoverPath) {
            quickImageCalls.push(`stage4:${videoOpts.visualCoverPath}`)
          }
          return { smartName: '海岸冲浪', description: '海岸冲浪', tags: {} }
        })
      }
    } as any

    await processQuickNameAnalysis(
      baseItem,
      'fp_quick_valid',
      { ...fileInfoFull },
      'cover.webp',
      tmpDir,
      timer,
      quickDeps,
      {
        language: 'zh-CN',
        magikaCategory: { group: 'video' },
        videoCoverPath: dummyCoverPath,
        videoCoverPrechecked: true,
        videoTimelineContext: '高频画面标签: 海滩、冲浪'
      },
      vi.fn()
    )
    expect(quickImageCalls).toHaveLength(1)
    expect(quickImageCalls[0]).toBe(`stage4:${dummyCoverPath}`)
  })

  it('跨泳道接缝回归：缺 via_parent_code 时准确拦截安全/画幅/水印叶子码，并完成 BFS 多跳传递闭包剪枝与环路保护', () => {
    const fp = 'fp_seam_leaf_and_bfs'
    seedFile(db, fp)

    const catCode = 'omw.02121620.n'
    const beachCode = 'omw.09217230.n'

    // 切片 meta 均不带 via_parent_code（与 perceive.rs 真实输出一致）
    for (let i = 0; i < 3; i++) {
      insertChunk(db, fp, i, i * 10, (i + 1) * 10, {
        visual_tags: [
          { code: catCode, confidence: 0.85 },
          { code: beachCode, confidence: 0.8 },
          { code: concept('横屏'), confidence: 0.99 },
          { code: concept('无字图'), confidence: 0.99 },
          { code: concept('R-18'), confidence: 0.99 },
          { code: concept('全年龄'), confidence: 0.99 },
          { code: concept('无水印'), confidence: 0.99 },
          { code: concept('视频'), confidence: 0.99 }
        ]
      })
    }

    const evidence = buildVideoTimelineNamingEvidence({
      db,
      fileFingerprint: fp,
      language: 'zh-CN'
    })
    const codes = evidence.topTags.map(t => t.code)

    // 1. 物理/安全/水印/泛载体叶子码 100% 拦截（即使 chunk.meta 无 via_parent_code）
    expect(codes).not.toContain(concept('横屏'))
    expect(codes).not.toContain(concept('无字图'))
    expect(codes).not.toContain(concept('R-18'))
    expect(codes).not.toContain(concept('全年龄'))
    expect(codes).not.toContain(concept('无水印'))
    expect(codes).not.toContain(concept('视频'))
    expect(codes).toContain(catCode)
    expect(codes).toContain(beachCode)

    // 2. BFS 多跳传递闭包剪枝（root -> mid -> leaf 剪掉 root 与 mid）+ 环路防互杀（cycleA <-> cycleB 均保留）
    const pruned = pruneAncestorTimelineTags([
      { code: 'omw.root.n' },
      { code: 'omw.mid.n', viaParentCode: 'omw.root.n' },
      { code: 'omw.leaf.n', viaParentCode: 'omw.mid.n' },
      { code: 'omw.cycle_a.n', parentCodes: ['omw.cycle_b.n'] },
      { code: 'omw.cycle_b.n', parentCodes: ['omw.cycle_a.n'] }
    ]).map(item => item.code)
    expect(pruned).toContain('omw.leaf.n')
    expect(pruned).not.toContain('omw.root.n')
    expect(pruned).not.toContain('omw.mid.n')
    expect(pruned).toContain('omw.cycle_a.n')
    expect(pruned).toContain('omw.cycle_b.n')

    // 3. 中英边界自动补空格 + 跳过单字第二拼接词（与 Rust av_salience_router 同口径）
    expect(synthesizeVideoCoreNameFromTags(['cave', '典', '山洞'], 'zh-CN')).toBe('cave 山洞')
    expect(synthesizeVideoCoreNameFromTags(['swimming hole', '典'], 'zh-CN')).toBe('swimming hole')
    expect(synthesizeVideoCoreNameFromTags(['海滩', 'vlog'], 'zh-CN')).toBe('海滩 vlog')
  })

  it('P2-5 & P2-8: 受控本体 3 层继承（A -> B -> C 且中间节点 B 缺席）多跳剪枝与防环，且 supplementaryCodes 阻断敏感子叶子绕过', () => {
    // 1. 直接验证 collectControlledAncestorCodes 3 层多跳收集（A <- B <- C）及环路防死循环
    const syntheticParentMap = new Map<string, string>([
      ['omw.leaf_c.n', 'omw.mid_b.n'],
      ['omw.mid_b.n', 'omw.root_a.n'],
      ['omw.cycle_1.n', 'omw.cycle_2.n'],
      ['omw.cycle_2.n', 'omw.cycle_1.n']
    ])
    expect(collectControlledAncestorCodes('omw.leaf_c.n', undefined, syntheticParentMap)).toEqual([
      'omw.mid_b.n',
      'omw.root_a.n'
    ])
    expect(collectControlledAncestorCodes('omw.cycle_1.n', undefined, syntheticParentMap)).toEqual([
      'omw.cycle_2.n'
    ])

    // 2. 在真实受控本体中找一对非排除的 (rootA <- midB)，并构造 3 层链 A <- B <- C（中间节点 B 缺席，C 仅带 via_parent_code=B）
    const parentByCode = new Map<string, string>()
    for (const detail of Object.values(CONTROLLED_CONCEPT_DETAILS)) {
      if (!detail?.code || !detail.parentName) continue
      const parentCode = (CONTROLLED_CONCEPTS as Record<string, string>)[detail.parentName]
      if (parentCode && parentCode !== detail.code) {
        parentByCode.set(detail.code.toLowerCase(), parentCode.toLowerCase())
      }
    }

    const leafC = concept('旅行')
    const helperTag = concept('美食')
    expect(leafC).toBeDefined()
    expect(helperTag).toBeDefined()
    let midB: string | undefined
    let rootA: string | undefined
    for (const [child, parent] of parentByCode.entries()) {
      if (child === leafC || parent === leafC || child === helperTag || parent === helperTag) {
        continue
      }
      if (!isExcludedVideoNamingCode(child) && !isExcludedVideoNamingCode(parent)) {
        midB = child
        rootA = parent
        break
      }
    }
    expect(midB).toBeDefined()
    expect(rootA).toBeDefined()

    // 3. 寻找真实存在且自身不在 SAFETY_OWNED_DIMENSION_CODES 直列白名单、但父链在安全维度的敏感子叶子（如 色情细分 子叶子）
    let sensitiveSubLeaf: string | undefined
    for (const [code] of parentByCode.entries()) {
      if (SAFETY_OWNED_DIMENSION_CODES.has(code)) continue
      const ancestors = collectControlledAncestorCodes(code)
      if (ancestors.some(a => SAFETY_OWNED_DIMENSION_CODES.has(a))) {
        sensitiveSubLeaf = code
        break
      }
    }
    expect(sensitiveSubLeaf).toBeDefined()

    const fp = 'fp_3hop_and_supp_safety'
    seedFile(db, fp)
    // 切片中仅存在祖父节点 A 与孙子节点 C（中间节点 B 缺席；C 仅携带直接父码 via_parent_code=B）
    for (let i = 0; i < 2; i++) {
      insertChunk(db, fp, i, i * 10, (i + 1) * 10, {
        degenerate_blank: false,
        visual_tags: [
          { code: rootA!, confidence: 0.95 },
          { code: leafC, confidence: 0.8, via_parent_code: midB }
        ]
      })
    }

    const evidence = buildVideoTimelineNamingEvidence({
      db,
      fileFingerprint: fp,
      language: 'zh-CN',
      stage2VisualTagCodes: [sensitiveSubLeaf!, helperTag]
    })
    const codes = evidence.topTags.map(t => t.code)

    // A -> B -> C 在 B 缺席时，多跳父链补全应沿 B 追到 A 并剪除祖父 A、保留具体子叶 C
    expect(codes).toContain(leafC)
    expect(codes).not.toContain(rootA!)
    // supplementaryCodes 路径应沿完整祖先链拦截敏感子叶子，同时保留普通补充标签
    expect(codes).not.toContain(sensitiveSubLeaf!)
    expect(codes).toContain(helperTag)
  })
})
