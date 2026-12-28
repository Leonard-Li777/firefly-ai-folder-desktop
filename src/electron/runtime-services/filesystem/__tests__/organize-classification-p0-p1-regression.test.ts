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

import { arbitrateOrganizeGrayZoneWithDecision } from '../organize-vector-match-orchestrator'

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

    const mockedAnswers: Record<string, { choiceKey: string; confidence: number }> = {
      q_0: { choiceKey: 'opt_1', confidence: 0.88 },
      q_1: { choiceKey: 'opt_1', confidence: 0.91 },
      q_2: { choiceKey: 'opt_1', confidence: 0.84 },
      q_3: { choiceKey: DECISION_ESCAPE_OPTION_KEY, confidence: 0.79 }
    }
    mockBatchEvaluate.mockImplementation(
      async (_state: unknown, questions: Array<{ id: string }>) => {
        const answers: Record<string, unknown> = {}
        for (const q of questions) {
          const picked = mockedAnswers[q.id]
          if (picked) {
            answers[q.id] = {
              questionId: q.id,
              type: 'choice',
              choiceKey: picked.choiceKey,
              probabilities: { [picked.choiceKey]: picked.confidence },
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
      fileMetaMap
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
})
