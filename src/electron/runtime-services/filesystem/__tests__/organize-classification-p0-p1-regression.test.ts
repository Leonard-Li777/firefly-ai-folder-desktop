import '@test/mocks/electron-mock'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { concept } from '@firefly/shared'
import {
  PathCosineService,
  type FileMetaItem,
  type FilePathScoreResult,
  type PathCandidateHit
} from '@firefly/core-engine'
import { LOCAL_WORKFLOW_SOURCE } from '../../../config/local-workflow-source'
import { parseFileGroupValue } from '../file-semantic-representation-service'
import { DECISION_ESCAPE_OPTION_KEY } from '../../ai/decision-runtime-port'

const mockIsReady = vi.fn(() => false)
const mockBatchEvaluate = vi.fn()

vi.mock('../../ai/decision-runtime-singleton', () => ({
  getDecisionRuntimeSingleton: () => ({
    isReady: mockIsReady,
    cachingPort: {
      batchEvaluate: mockBatchEvaluate
    }
  })
}))

import {
  arbitrateOrganizeGrayZoneWithDecision,
  DECISION_ORGANIZE_DEGRADED_MAX_GRAY_ITEMS,
  DECISION_ORGANIZE_GLOBAL_MAX_GRAY_ITEMS,
  DECISION_ORGANIZE_LISTWISE_MAX_GRAY_ITEMS,
  resolveDecisionTaskFrozenSnapshot,
  sanitizeDecisionFileDescription
} from '../organize-vector-match-orchestrator'

const DOMAIN_KEYWORDS = {
  document: ['文档', '报表', '总结', 'document', 'report'],
  image: ['截图', '图片', '参考图片', 'image', 'screenshot', 'picture'],
  video: ['视频', '影音', 'video', 'media'],
  audio: ['音频', '音乐', 'audio', 'music'],
  archive: ['压缩包', '压缩文件', 'archive', 'zip'],
  code: ['代码', '开发', 'code', 'dev']
}

function makeFileMeta(rawName: string, extension: string, fileGroup?: string): FileMetaItem {
  return {
    rawName,
    extension,
    fileGroup,
    tags: [],
    ancestorTagNames: [],
    tagCodes: [],
    codePaths: []
  }
}

describe('P0/P1 文件归类错分根治回归测试', () => {
  const cosineService = PathCosineService.getInstance()

  beforeEach(() => {
    vi.clearAllMocks()
    mockIsReady.mockReturnValue(false)
  })

  it('修复 2a: 非快捷方式/应用文件 (.txt/.pdf/.docx/.mp4) 进入 01-常用软件快捷方式/办公与聊天 返回 isExcluded: true', () => {
    const targetPath = '01-常用软件快捷方式/办公与聊天'
    const files = [
      makeFileMeta('notes.txt', '.txt', 'text'),
      makeFileMeta('report.pdf', '.pdf', 'document'),
      makeFileMeta('plan.docx', '.docx', 'document'),
      makeFileMeta('demo.mp4', '.mp4', 'video')
    ]
    for (const f of files) {
      const res = cosineService.computeTypeScore(targetPath, f, DOMAIN_KEYWORDS)
      expect(res.isExcluded, `${f.rawName} 应被快捷方式目录硬排他`).toBe(true)
      expect(res.score).toBe(0)
    }

    const lnkRes = cosineService.computeTypeScore(
      targetPath,
      makeFileMeta('WeChat.lnk', '.lnk', 'unknown'),
      DOMAIN_KEYWORDS
    )
    expect(lnkRes.isExcluded).toBe(false)
    expect(lnkRes.score).toBe(1.0)
  })

  it('修复 2b: 纯快捷方式 (.lnk) 进入文档与图片目录返回 isExcluded: true', () => {
    const lnk = makeFileMeta('WeChat.lnk', '.lnk', 'unknown')

    const docRes = cosineService.computeTypeScore(
      '02-工作与个人文档/报表与总结',
      lnk,
      DOMAIN_KEYWORDS
    )
    expect(docRes.isExcluded).toBe(true)
    expect(docRes.score).toBe(0)

    const imgRes = cosineService.computeTypeScore('03-截图与图片/参考图片', lnk, DOMAIN_KEYWORDS)
    expect(imgRes.isExcluded).toBe(true)
    expect(imgRes.score).toBe(0)
  })

  it('修复 1: local-workflow-source 中 01-常用软件快捷方式/办公与聊天 不再包含 concept("文档")', () => {
    const tpl = LOCAL_WORKFLOW_SOURCE().find(
      item => item.id === 'builtin.workflow.desktop-classic-classification'
    )
    expect(tpl).toBeTruthy()
    const shortcutRoot = tpl?.preset_directory_tree?.find(node =>
      node.name.includes('01-常用软件快捷方式')
    )
    expect(shortcutRoot).toBeTruthy()
    const officeChat = shortcutRoot?.children?.find(child => child.name.includes('办公与聊天'))
    expect(officeChat).toBeTruthy()
    expect(officeChat?.conceptCodes).not.toContain(concept('文档'))
    expect(officeChat?.conceptCodes).toContain(concept('办公'))
    expect(officeChat?.conceptCodes).toContain(concept('聊天'))
  })

  it('修复 3: parseFileGroupValue 正确解析 Magika JSON 与纯字符串并安全降级', () => {
    expect(parseFileGroupValue('{"group":"document","score":0.99}')).toBe('document')
    expect(parseFileGroupValue('{"group":"video","label":"mp4"}')).toBe('video')
    expect(parseFileGroupValue('{"group":"unknown"}')).toBe('unknown')
    expect(parseFileGroupValue('  image  ')).toBe('image')
    expect(parseFileGroupValue('{invalid-json')).toBeUndefined()
    expect(parseFileGroupValue(null)).toBeUndefined()
    expect(parseFileGroupValue('')).toBeUndefined()
  })

  it('修复 4a: 灰区决策仲裁翻转非办公 .lnk 并对 none_of_the_above 低分文件拒识', async () => {
    mockIsReady.mockReturnValue(true)

    const officePath = '01-常用软件快捷方式/办公与聊天'
    const browserPath = '01-常用软件快捷方式/上网与下载工具'
    const mediaPath = '01-常用软件快捷方式/设计与影音播放'
    const toolPath = '01-常用软件快捷方式/系统小工具'

    const fileIds = [1, 2, 3, 4]
    const fileMetaMap: Record<number, FileMetaItem> = {
      1: makeFileMeta('Google Chrome.lnk', '.lnk', 'unknown'),
      2: makeFileMeta('CapCut.lnk', '.lnk', 'unknown'),
      3: makeFileMeta('FastCopy.lnk', '.lnk', 'unknown'),
      4: makeFileMeta('MysteryApp.lnk', '.lnk', 'unknown')
    }
    const matches: Record<number, PathCandidateHit[]> = {
      1: [
        { path: officePath, score: 0.62, isLeaf: true },
        { path: browserPath, score: 0.59, isLeaf: true }
      ],
      2: [
        { path: officePath, score: 0.64, isLeaf: true },
        { path: mediaPath, score: 0.61, isLeaf: true }
      ],
      3: [
        { path: officePath, score: 0.58, isLeaf: true },
        { path: toolPath, score: 0.56, isLeaf: true }
      ],
      4: [
        { path: officePath, score: 0.52, isLeaf: true },
        { path: toolPath, score: 0.5, isLeaf: true }
      ]
    }
    const results: Record<number, FilePathScoreResult> = {
      1: { fileId: 1, candidates: matches[1], topScore: 0.62, isUnclassified: false },
      2: { fileId: 2, candidates: matches[2], topScore: 0.64, isUnclassified: false },
      3: { fileId: 3, candidates: matches[3], topScore: 0.58, isUnclassified: false },
      4: { fileId: 4, candidates: matches[4], topScore: 0.52, isUnclassified: false }
    }

    const mockedAnswersByFileId: Record<number, { choiceKey: string; confidence: number }> = {
      1: { choiceKey: 'opt_1', confidence: 0.88 },
      2: { choiceKey: 'opt_1', confidence: 0.91 },
      3: { choiceKey: 'opt_1', confidence: 0.84 },
      4: { choiceKey: DECISION_ESCAPE_OPTION_KEY, confidence: 0.79 }
    }
    mockBatchEvaluate.mockImplementation(
      async (_state: unknown, questions: Array<{ id: string; instructions?: string }>) => {
        const answers: Record<string, unknown> = {}
        for (const q of questions) {
          const idMatch = q.instructions?.match(/file (\d+)/)
          const fId = idMatch ? Number(idMatch[1]) : -1
          const picked = mockedAnswersByFileId[fId]
          if (picked) {
            const remainder = Math.max(0, Number(((1 - picked.confidence) / 2).toFixed(4)))
            const probabilities: Record<string, number> = {
              opt_0: remainder,
              opt_1: remainder,
              [DECISION_ESCAPE_OPTION_KEY]: remainder,
              [picked.choiceKey]: picked.confidence
            }
            answers[q.id] = {
              questionId: q.id,
              type: 'choice',
              choiceKey: picked.choiceKey,
              probabilities,
              confidence: picked.confidence,
              route: 'auto',
              source: 'model'
            }
          }
        }
        return {
          tier: 'tier2_cpu_onnx',
          degradeChain: [],
          answers
        }
      }
    )

    const stats = await arbitrateOrganizeGrayZoneWithDecision(
      fileIds,
      results,
      matches,
      fileMetaMap,
      { reviewAdoptionGatePassed: true }
    )

    expect(stats.grayItems).toBe(4)
    expect(stats.flipped).toBe(3)
    expect(stats.vetoed).toBe(1)
    expect(matches[1][0].path).toBe(browserPath)
    expect(matches[2][0].path).toBe(mediaPath)
    expect(matches[3][0].path).toBe(toolPath)
    expect(matches[4]).toEqual([])
    expect(results[4].isUnclassified).toBe(true)
    expect(results[4].topScore).toBe(0)
  })

  it('修复 4b: 决策模型未就绪或异常/超时时透明保留原向量结果', async () => {
    const officePath = '01-常用软件快捷方式/办公与聊天'
    const browserPath = '01-常用软件快捷方式/上网与下载工具'
    const makeState = () => {
      const matches: Record<number, PathCandidateHit[]> = {
        1: [
          { path: officePath, score: 0.62, isLeaf: true },
          { path: browserPath, score: 0.58, isLeaf: true }
        ]
      }
      const results: Record<number, FilePathScoreResult> = {
        1: { fileId: 1, candidates: matches[1], topScore: 0.62, isUnclassified: false }
      }
      return { matches, results }
    }

    // 1. 未就绪
    mockIsReady.mockReturnValue(false)
    const s1 = makeState()
    const stats1 = await arbitrateOrganizeGrayZoneWithDecision([1], s1.results, s1.matches, {
      1: makeFileMeta('Google Chrome.lnk', '.lnk')
    })
    expect(stats1.arbitrated).toBe(0)
    expect(s1.matches[1][0].path).toBe(officePath)
    expect(mockBatchEvaluate).not.toHaveBeenCalled()

    // 2. 抛错/超时
    mockIsReady.mockReturnValue(true)
    mockBatchEvaluate.mockRejectedValueOnce(new Error('decision_timeout'))
    const s2 = makeState()
    const stats2 = await arbitrateOrganizeGrayZoneWithDecision([1], s2.results, s2.matches, {
      1: makeFileMeta('Google Chrome.lnk', '.lnk')
    })
    expect(stats2.arbitrated).toBe(0)
    expect(s2.matches[1][0].path).toBe(officePath)
  })

  it('修复 4c: 模板叶子总数 <= 11 时向决策模型自动补全跨分支全量叶子目录，零目录名硬编码即可纠正跨分支错分', async () => {
    mockIsReady.mockReturnValue(true)

    const allLeafPaths = [
      '01-软件安装包/应用程序安装包',
      '01-软件安装包/驱动与系统补丁',
      '02-文档与电子书/办公文档',
      '02-文档与电子书/电子书与说明书',
      '03-压缩包与归档/常规压缩包',
      '04-多媒体资源/图片素材',
      '04-多媒体资源/音视频文件'
    ]
    const matches: Record<number, PathCandidateHit[]> = {
      1: [
        { path: '02-文档与电子书/电子书与说明书', score: 0.44, isLeaf: true },
        { path: '02-文档与电子书/办公文档', score: 0.39, isLeaf: true }
      ]
    }
    const results: Record<number, FilePathScoreResult> = {
      1: { fileId: 1, candidates: matches[1], topScore: 0.44, isUnclassified: false }
    }
    const fileMetaMap: Record<number, FileMetaItem> = {
      1: {
        ...makeFileMeta('百度网盘.lnk', '.lnk', 'unknown'),
        description: '快捷方式指向的链接，内容为未定义'
      }
    }

    let capturedOptions: Array<{ key: string; description: string }> = []
    mockBatchEvaluate.mockImplementationOnce(
      async (
        _state: unknown,
        questions: Array<{ id: string; options?: Array<{ key: string; description: string }> }>
      ) => {
        capturedOptions = questions[0]?.options ?? []
        const appOpt = capturedOptions.find(opt => opt.description.includes('应用程序安装包'))
        expect(appOpt).toBeTruthy()
        return {
          tier: 'tier2_cpu_onnx',
          degradeChain: [],
          answers: {
            [questions[0].id]: {
              questionId: questions[0].id,
              type: 'choice',
              choiceKey: appOpt!.key,
              probabilities: { [appOpt!.key]: 0.72, opt_0: 0.14 },
              confidence: 0.72,
              route: 'auto',
              source: 'model'
            }
          }
        }
      }
    )

    const stats = await arbitrateOrganizeGrayZoneWithDecision([1], results, matches, fileMetaMap, {
      allLeafPaths,
      reviewAdoptionGatePassed: true
    })

    expect(stats.grayItems).toBe(1)
    expect(stats.flipped).toBe(1)
    // 所有 7 个跨分支叶子目录均应进入候选，且不包含 escape 外的缺失
    for (const leaf of allLeafPaths) {
      expect(capturedOptions.some(opt => opt.description === leaf)).toBe(true)
    }
    expect(matches[1][0].path).toBe('01-软件安装包/应用程序安装包')
  })

  it('修复 4d: sanitizeDecisionFileDescription 过滤真实库中观测到的快捷方式/空内容占位描述', () => {
    expect(sanitizeDecisionFileDescription('未提供文件内容，信息不足')).toBeUndefined()
    expect(sanitizeDecisionFileDescription('快捷方式指向的链接，内容为未定义')).toBeUndefined()
    expect(sanitizeDecisionFileDescription('快捷方式指向未定义，内容为空')).toBeUndefined()
    expect(
      sanitizeDecisionFileDescription('快捷方式指向未指明，仅显示名称为 Google Drive.lnk')
    ).toBeUndefined()
    expect(sanitizeDecisionFileDescription('快捷方式，指向未指定的程序')).toBeUndefined()
    expect(sanitizeDecisionFileDescription('快捷方式，指向未知程序')).toBeUndefined()
    expect(sanitizeDecisionFileDescription('该快捷方式位于桌面，但内容为未定义')).toBeUndefined()
    expect(sanitizeDecisionFileDescription('可执行文件的快捷方式，大小为2.3KB')).toBeUndefined()
    expect(sanitizeDecisionFileDescription('火绒安全软件客户端')).toBe('火绒安全软件客户端')
  })

  it('修复 4e: 非降级 listwise_schema (V2.2) 解锁 500 条灰区配额，避免 >120 文件工作区被截断漏判', () => {
    const v22Snap = resolveDecisionTaskFrozenSnapshot({
      reviewAdoptionGatePassed: true,
      scorerArchitecture: 'listwise_schema',
      effectiveSupportsSharedOptionEmbs: false,
      effectiveMaxSeqLen: 448
    })
    expect(v22Snap.degraded).toBe(false)
    expect(v22Snap.maxGrayItems).toBe(DECISION_ORGANIZE_LISTWISE_MAX_GRAY_ITEMS)
    expect(v22Snap.maxGrayItems).toBe(500)

    const siameseSnap = resolveDecisionTaskFrozenSnapshot({
      reviewAdoptionGatePassed: true,
      effectiveSupportsSharedOptionEmbs: true,
      effectiveMaxSeqLen: 256
    })
    expect(siameseSnap.degraded).toBe(false)
    expect(siameseSnap.maxGrayItems).toBe(DECISION_ORGANIZE_GLOBAL_MAX_GRAY_ITEMS)

    const degradedSnap = resolveDecisionTaskFrozenSnapshot({
      reviewAdoptionGatePassed: true,
      effectiveSupportsSharedOptionEmbs: false,
      effectiveMaxSeqLen: 256
    })
    expect(degradedSnap.degraded).toBe(true)
    expect(degradedSnap.maxGrayItems).toBe(DECISION_ORGANIZE_DEGRADED_MAX_GRAY_ITEMS)
  })

  it('修复 4f: 校准门禁通过且 V2.2 极高置信度拒识 (escapeProb >= 0.85) 时，允许推翻 top1Score >= 0.60 的向量虚高错分', async () => {
    mockIsReady.mockReturnValue(true)

    const makeCase = () => {
      const matches: Record<number, PathCandidateHit[]> = {
        1: [
          { path: '01-家庭老照片与相册/老照片扫描件', score: 0.64, isLeaf: true },
          { path: '01-家庭老照片与相册/全家福与亲友合影', score: 0.6, isLeaf: true }
        ]
      }
      const results: Record<number, FilePathScoreResult> = {
        1: { fileId: 1, candidates: matches[1], topScore: 0.64, isUnclassified: false }
      }
      const fileMetaMap: Record<number, FileMetaItem> = {
        1: makeFileMeta('vim_editor_interface_java_code_2009.png', '.png', 'image')
      }
      return { matches, results, fileMetaMap }
    }

    mockBatchEvaluate.mockImplementation(
      async (_state: unknown, questions: Array<{ id: string }>) => ({
        tier: 'tier2_cpu_onnx',
        degradeChain: [],
        answers: {
          [questions[0].id]: {
            questionId: questions[0].id,
            type: 'choice',
            choiceKey: DECISION_ESCAPE_OPTION_KEY,
            probabilities: {
              opt_0: 0.001,
              opt_1: 0.0,
              [DECISION_ESCAPE_OPTION_KEY]: 0.999
            },
            confidence: 0.999,
            route: 'abstain',
            source: 'model'
          }
        }
      })
    )

    // 1. 门禁通过 -> 允许高置信度推翻 0.64 虚高向量分
    const c1 = makeCase()
    const stats1 = await arbitrateOrganizeGrayZoneWithDecision(
      [1],
      c1.results,
      c1.matches,
      c1.fileMetaMap,
      { reviewAdoptionGatePassed: true }
    )
    expect(stats1.vetoed).toBe(1)
    expect(c1.results[1].isUnclassified).toBe(true)
    expect(c1.matches[1]).toEqual([])

    // 2. 门禁未通过 -> 仍受 top1Score < 0.60 保护，不推翻
    const c2 = makeCase()
    const stats2 = await arbitrateOrganizeGrayZoneWithDecision(
      [1],
      c2.results,
      c2.matches,
      c2.fileMetaMap,
      { reviewAdoptionGatePassed: false }
    )
    expect(stats2.vetoed).toBe(0)
    expect(c2.results[1].isUnclassified).toBe(false)
  })

  it('修复 4g: 校准非降级 V2.2 listwise_schema 灰区上界放宽至 0.85，拦截 top1>=0.60 且 margin>=0.06 的词面陷阱快捷方式', async () => {
    mockIsReady.mockReturnValue(true)

    const makeTrapCase = () => {
      const matches: Record<number, PathCandidateHit[]> = {
        1: [
          { path: '01-家庭老照片与相册/老照片扫描件', score: 0.72, isLeaf: true },
          { path: '01-家庭老照片与相册/全家福与亲友合影', score: 0.6, isLeaf: true }
        ]
      }
      const results: Record<number, FilePathScoreResult> = {
        1: { fileId: 1, candidates: matches[1], topScore: 0.72, isUnclassified: false }
      }
      const fileMetaMap: Record<number, FileMetaItem> = {
        1: makeFileMeta('Photoshop.lnk', '.lnk', 'document', 'Adobe Photoshop CS6')
      }
      return { matches, results, fileMetaMap }
    }

    mockBatchEvaluate.mockImplementation(
      async (_state: unknown, questions: Array<{ id: string }>) => ({
        tier: 'tier2_cpu_onnx',
        degradeChain: [],
        answers: {
          [questions[0].id]: {
            questionId: questions[0].id,
            type: 'choice',
            choiceKey: DECISION_ESCAPE_OPTION_KEY,
            probabilities: {
              opt_0: 0.001,
              opt_1: 0.0,
              [DECISION_ESCAPE_OPTION_KEY]: 0.999
            },
            confidence: 0.999,
            route: 'abstain',
            source: 'model'
          }
        }
      })
    )

    // 1. 校准非降级 listwise_schema (V2.2) -> 0.72 < 0.85 进入灰区并被 V2.2 0.999 拒识
    const c1 = makeTrapCase()
    const stats1 = await arbitrateOrganizeGrayZoneWithDecision(
      [1],
      c1.results,
      c1.matches,
      c1.fileMetaMap,
      {
        reviewAdoptionGatePassed: true,
        frozenSnapshot: {
          reviewAdoptionGatePassed: true,
          scorerArchitecture: 'listwise_schema',
          effectiveSupportsSharedOptionEmbs: false,
          effectiveMaxSeqLen: 512,
          manifestTemplateVersion: 'v2.0',
          actualTemplateVersion: 'v2.0'
        }
      }
    )
    expect(stats1.grayItems).toBe(1)
    expect(stats1.vetoed).toBe(1)
    expect(c1.results[1].isUnclassified).toBe(true)
    expect(c1.matches[1]).toEqual([])

    // 2. 非 listwise (legacy siamese) -> 保持 0.60 上界，0.72 且 margin=0.12 不进入灰区
    const c2 = makeTrapCase()
    const stats2 = await arbitrateOrganizeGrayZoneWithDecision(
      [1],
      c2.results,
      c2.matches,
      c2.fileMetaMap,
      {
        reviewAdoptionGatePassed: true,
        frozenSnapshot: {
          reviewAdoptionGatePassed: true,
          scorerArchitecture: 'siamese',
          effectiveSupportsSharedOptionEmbs: true,
          effectiveMaxSeqLen: 256
        }
      }
    )
    expect(stats2.grayItems).toBe(0)
    expect(stats2.vetoed).toBe(0)
    expect(c2.results[1].isUnclassified).toBe(false)
  })

  it('修复 4h: 多路 listwise softmax 下 escapeProb >= 0.40 且领先最佳候选 >= 0.10 时允许拒识，边界模糊 (margin < 0.10) 保持安全不误拒', async () => {
    mockIsReady.mockReturnValue(true)

    const makeCase = () => {
      const matches: Record<number, PathCandidateHit[]> = {
        1: [
          { path: '01-家庭老照片与相册/老照片扫描件', score: 0.72, isLeaf: true },
          { path: '01-家庭老照片与相册/全家福与亲友合影', score: 0.6, isLeaf: true }
        ]
      }
      const results: Record<number, FilePathScoreResult> = {
        1: { fileId: 1, candidates: matches[1], topScore: 0.72, isUnclassified: false }
      }
      const fileMetaMap: Record<number, FileMetaItem> = {
        1: makeFileMeta('Photoshop.lnk', '.lnk', 'unknown', 'Adobe Photoshop CS6')
      }
      return { matches, results, fileMetaMap }
    }

    const listwiseSnap = {
      reviewAdoptionGatePassed: true,
      scorerArchitecture: 'listwise_schema' as const,
      effectiveSupportsSharedOptionEmbs: false,
      effectiveMaxSeqLen: 512,
      manifestTemplateVersion: 'v2.0',
      actualTemplateVersion: 'v2.0'
    }

    // 1. escape=0.45 vs opt_0=0.33 (margin=0.12 >= 0.10) -> 推翻词面陷阱
    mockBatchEvaluate.mockImplementationOnce(
      async (_state: unknown, questions: Array<{ id: string }>) => ({
        tier: 'tier2_cpu_onnx',
        degradeChain: [],
        answers: {
          [questions[0].id]: {
            questionId: questions[0].id,
            type: 'choice',
            choiceKey: DECISION_ESCAPE_OPTION_KEY,
            probabilities: {
              opt_0: 0.33,
              opt_1: 0.22,
              [DECISION_ESCAPE_OPTION_KEY]: 0.45
            },
            confidence: 0.45,
            route: 'abstain',
            source: 'model'
          }
        }
      })
    )
    const c1 = makeCase()
    const stats1 = await arbitrateOrganizeGrayZoneWithDecision(
      [1],
      c1.results,
      c1.matches,
      c1.fileMetaMap,
      { reviewAdoptionGatePassed: true, frozenSnapshot: listwiseSnap }
    )
    expect(stats1.vetoed).toBe(1)
    expect(c1.results[1].isUnclassified).toBe(true)

    // 2. escape=0.42 vs opt_0=0.38 (margin=0.04 < 0.10) -> 边界模糊，不误拒
    mockBatchEvaluate.mockImplementationOnce(
      async (_state: unknown, questions: Array<{ id: string }>) => ({
        tier: 'tier2_cpu_onnx',
        degradeChain: [],
        answers: {
          [questions[0].id]: {
            questionId: questions[0].id,
            type: 'choice',
            choiceKey: DECISION_ESCAPE_OPTION_KEY,
            probabilities: {
              opt_0: 0.38,
              opt_1: 0.2,
              [DECISION_ESCAPE_OPTION_KEY]: 0.42
            },
            confidence: 0.42,
            route: 'abstain',
            source: 'model'
          }
        }
      })
    )
    const c2 = makeCase()
    const stats2 = await arbitrateOrganizeGrayZoneWithDecision(
      [1],
      c2.results,
      c2.matches,
      c2.fileMetaMap,
      { reviewAdoptionGatePassed: true, frozenSnapshot: listwiseSnap }
    )
    expect(stats2.vetoed).toBe(0)
    expect(c2.results[1].isUnclassified).toBe(false)
  })
})
