import { describe, it, expect } from 'vitest'
import '../../../../../pro/tests/mocks/electron-mock'

import {
  DECISION_ESCAPE_OPTION_KEY,
  type DecisionBatchResult,
  type DecisionQuestion,
  type DecisionRuntimePort
} from '../decision-runtime-port'
import {
  arbitrateWorkflowRecommendationWithDecision,
  arbitratePerspectiveBlueprintWithDecision
} from '@pro/decision/decision-workflow-arbiter'
import {
  selectBoundaryClusterCandidates,
  arbitrateBoundaryClusterReassignment,
  type BoundaryClusterDescriptor,
  type BoundaryFileInput
} from '../../clustering/decision-clustering-arbiter'

function createMockPort(
  handler: (questions: DecisionQuestion[]) => DecisionBatchResult
): { port: DecisionRuntimePort; calls: DecisionQuestion[][] } {
  const calls: DecisionQuestion[][] = []
  const port: DecisionRuntimePort = {
    async batchEvaluate(_state, questions) {
      calls.push(questions)
      return handler(questions)
    }
  }
  return { port, calls }
}

describe('Decision Model V2.2 — Workflow Wizard, Identity Blueprint & Clustering Boundary Arbiters', () => {
  describe('1. 工作流向导匹配工作流 (arbitrateWorkflowRecommendationWithDecision)', () => {
    it('高置信向量快通道直接跳过决策模型，零推理开销', async () => {
      const { port, calls } = createMockPort(() => {
        throw new Error('should not be invoked on high-confidence fast path')
      })

      const res = await arbitrateWorkflowRecommendationWithDecision(port, {
        dirPath: 'D:\\Projects\\invoices-2026',
        dirSemanticText: '工作目录：invoices-2026。包含的主要文件有：发票、报销单',
        countsByExt: { pdf: 18, xlsx: 4 },
        candidates: [
          {
            workflowId: 'wf_finance',
            name: '财务发票归档',
            summary: '按月份归档发票与报销单',
            rawCosine: 0.86,
            semanticScore: 0.92,
            unlocked: true
          },
          {
            workflowId: 'wf_general',
            name: '通用文档整理',
            summary: '按文档类型整理',
            rawCosine: 0.62,
            semanticScore: 0.64,
            unlocked: false
          }
        ]
      })

      expect(res.applied).toBe(false)
      expect(res.skippedReason).toBe('high_confidence_fast_path')
      expect(calls.length).toBe(0)
    })

    it('灰区 Top-K 经决策模型 auto 翻转，提振胜出工作流分数并解锁', async () => {
      const { port, calls } = createMockPort(questions => {
        const q = questions[0]
        return {
          tier: 'tier2_cpu_onnx',
          degradeChain: [],
          answers: {
            [q.id]: {
              questionId: q.id,
              type: 'choice',
              choiceKey: 'wf_photography',
              probabilities: {
                wf_photography: 0.94,
                wf_design: 0.04,
                [DECISION_ESCAPE_OPTION_KEY]: 0.02
              },
              confidence: 0.94,
              route: 'auto'
            }
          }
        }
      })

      const res = await arbitrateWorkflowRecommendationWithDecision(port, {
        dirPath: 'D:\\Media\\Sony_A7M4_RAW',
        dirSemanticText: '工作目录：Sony_A7M4_RAW。包含的主要文件有：DSC00123、人像外拍',
        countsByExt: { arw: 40, jpg: 35, xmp: 12 },
        candidates: [
          {
            workflowId: 'wf_design',
            name: '平面设计素材库',
            summary: '整理 PSD、AI 与图片素材',
            rawCosine: 0.64,
            semanticScore: 0.78,
            unlocked: true
          },
          {
            workflowId: 'wf_photography',
            name: '摄影师 RAW 选片工作流',
            summary: '按拍摄日期与 RAW/成片分层归档',
            rawCosine: 0.6,
            semanticScore: 0.72,
            unlocked: false
          }
        ]
      })

      expect(calls.length).toBe(1)
      expect(res.applied).toBe(true)
      expect(res.winningWorkflowId).toBe('wf_photography')
      expect(res.action).toBe('auto')
      expect(res.scoreOverrides['wf_photography']).toBeGreaterThan(0.78)
      expect(res.promotedUnlockIds).toEqual(['wf_photography'])
      expect(res.escapeVetoed).toBe(false)
    })

    it('灰区选中 __escape__ 且为 auto 时否决误解锁工作流', async () => {
      const { port } = createMockPort(questions => {
        const q = questions[0]
        return {
          tier: 'tier2_cpu_onnx',
          degradeChain: [],
          answers: {
            [q.id]: {
              questionId: q.id,
              type: 'choice',
              choiceKey: DECISION_ESCAPE_OPTION_KEY,
              probabilities: {
                wf_a: 0.05,
                wf_b: 0.04,
                [DECISION_ESCAPE_OPTION_KEY]: 0.91
              },
              confidence: 0.91,
              route: 'auto'
            }
          }
        }
      })

      const res = await arbitrateWorkflowRecommendationWithDecision(port, {
        dirPath: 'D:\\Temp\\misc_dumps',
        dirSemanticText: '工作目录：misc_dumps',
        countsByExt: { tmp: 10, bak: 8 },
        candidates: [
          {
            workflowId: 'wf_a',
            name: '财务报销',
            summary: '发票归档',
            rawCosine: 0.54,
            semanticScore: 0.76,
            unlocked: true
          },
          {
            workflowId: 'wf_b',
            name: '法务合同',
            summary: '合同归档',
            rawCosine: 0.51,
            semanticScore: 0.7,
            unlocked: false
          }
        ]
      })

      expect(res.applied).toBe(true)
      expect(res.escapeVetoed).toBe(true)
      expect(res.vetoedUnlockIds).toEqual(['wf_a'])
      expect(res.scoreOverrides).toEqual({})
    })

    it('引擎降级为 tier3 时严格 Fail-Closed 保持原向量分', async () => {
      const { port } = createMockPort(() => ({
        tier: 'tier3_deterministic_fallback',
        degradeChain: [{ stage: 'tier2', reason: 'onnx_not_ready' }],
        answers: {}
      }))

      const res = await arbitrateWorkflowRecommendationWithDecision(port, {
        dirPath: 'D:\\Work\\notes',
        dirSemanticText: '工作目录：notes',
        countsByExt: { md: 12 },
        candidates: [
          {
            workflowId: 'wf_notes',
            name: '知识库笔记',
            summary: 'Markdown 笔记整理',
            rawCosine: 0.61,
            semanticScore: 0.74,
            unlocked: true
          },
          {
            workflowId: 'wf_docs',
            name: '办公文档',
            summary: '通用文档',
            rawCosine: 0.58,
            semanticScore: 0.71,
            unlocked: false
          }
        ]
      })

      expect(res.applied).toBe(false)
      expect(res.skippedReason).toBe('degraded_fallback')
      expect(res.scoreOverrides).toEqual({})
    })
  })

  describe('2. 身份蓝图匹配工作流目录 (arbitratePerspectiveBlueprintWithDecision)', () => {
    it('无上下文信号（双盲模式）直接跳过，不破坏中性先验排序', async () => {
      const { port, calls } = createMockPort(() => {
        throw new Error('should not run without signal')
      })

      const res = await arbitratePerspectiveBlueprintWithDecision(port, {
        candidates: [
          {
            templateId: 'tpl_a',
            name: '通用整理',
            templateType: 'classification',
            paths: ['文档', '图片'],
            score: 0.2,
            targetIdentities: ['id.general']
          },
          {
            templateId: 'tpl_b',
            name: '项目归档',
            templateType: 'workflow',
            paths: ['进行中', '已归档'],
            score: 0.18,
            targetIdentities: ['id.pm']
          }
        ]
      })

      expect(res.applied).toBe(false)
      expect(res.skippedReason).toBe('no_signal')
      expect(calls.length).toBe(0)
    })

    it('Top-1 已高置信锁定（如显式身份/强词项命中）走快通道不覆盖', async () => {
      const { port, calls } = createMockPort(() => {
        throw new Error('should not override decisive top1')
      })

      const res = await arbitratePerspectiveBlueprintWithDecision(port, {
        naturalLanguagePrompt: '产品经理 需求文档 PRD',
        selectedIdentityIds: ['id.pm'],
        candidates: [
          {
            templateId: 'tpl_pm',
            name: '产品经理工作流',
            templateType: 'workflow',
            paths: ['01_需求池', '02_PRD文档'],
            score: 0.92,
            targetIdentities: ['id.pm']
          },
          {
            templateId: 'tpl_ui',
            name: 'UI/UX 设计工作流',
            templateType: 'workflow',
            paths: ['01_原型', '02_视觉稿'],
            score: 0.65,
            targetIdentities: ['id.ui']
          }
        ]
      })

      expect(res.applied).toBe(false)
      expect(res.skippedReason).toBe('high_confidence_fast_path')
      expect(calls.length).toBe(0)
    })

    it('灰区蓝图候选经决策模型 auto 胜出后正确提权至首位', async () => {
      const { port } = createMockPort(questions => {
        const q = questions[0]
        return {
          tier: 'tier2_cpu_onnx',
          degradeChain: [],
          answers: {
            [q.id]: {
              questionId: q.id,
              type: 'choice',
              choiceKey: 'tpl_legal_contract',
              probabilities: {
                tpl_legal_contract: 0.93,
                tpl_finance_invoice: 0.05,
                [DECISION_ESCAPE_OPTION_KEY]: 0.02
              },
              confidence: 0.93,
              route: 'auto'
            }
          }
        }
      })

      const res = await arbitratePerspectiveBlueprintWithDecision(port, {
        extensionCounts: { pdf: 15, docx: 10 },
        topFileTags: ['合同', '保密协议', '签章'],
        sampledFileNames: ['2026_采购框架协议_签章版.pdf', 'NDA_保密协议.docx'],
        candidates: [
          {
            templateId: 'tpl_finance_invoice',
            name: '财务凭证与报销',
            templateType: 'workflow',
            paths: ['01_发票', '02_报销单'],
            score: 0.68,
            targetIdentities: ['id.finance']
          },
          {
            templateId: 'tpl_legal_contract',
            name: '法务合同全生命周期',
            templateType: 'workflow',
            paths: ['01_起草中', '02_已签章', '03_归档合同'],
            score: 0.63,
            targetIdentities: ['id.legal']
          }
        ]
      })

      expect(res.applied).toBe(true)
      expect(res.winningTemplateId).toBe('tpl_legal_contract')
      expect(res.scoreOverrides['tpl_legal_contract']).toBeGreaterThan(0.68)
    })
  })

  describe('3. 智能聚类游离边界文件重归属 (selectBoundaryClusterCandidates & arbitrateBoundaryClusterReassignment)', () => {
    const clusters: BoundaryClusterDescriptor[] = [
      {
        clusterId: '0',
        clusterName: '财务报销与发票',
        size: 3,
        topTags: ['发票', '报销', '税票', '对账单']
      },
      {
        clusterId: '1',
        clusterName: '产品需求与原型',
        size: 3,
        topTags: ['prd', '原型', '需求', '交互']
      },
      {
        clusterId: '2',
        clusterName: '单文件孤立簇',
        size: 1,
        topTags: ['杂项']
      }
    ]

    it('仅挑选成员数 >= 2 的灰区边界文件，跳过高内聚内部文件与单文件簇', () => {
      const files: BoundaryFileInput[] = [
        // 内部高内聚文件（不应入选）
        {
          fingerprint: 'fp_interior',
          fileId: 1,
          fileName: '2026_03_增值税发票.pdf',
          tags: ['发票', '报销', '税票'],
          currentClusterId: '0'
        },
        // 错归入财务簇的产品需求文档（应入选）
        {
          fingerprint: 'fp_misplaced',
          fileId: 2,
          fileName: '结算模块_PRD需求文档.docx',
          tags: ['prd', '需求', '原型'],
          currentClusterId: '0'
        },
        // 单文件簇里的文件（不应入选，防止掏空单文件簇）
        {
          fingerprint: 'fp_singleton',
          fileId: 3,
          fileName: '临时需求草稿.md',
          tags: ['需求', '原型'],
          currentClusterId: '2'
        }
      ]

      const candidates = selectBoundaryClusterCandidates(clusters, files)
      expect(candidates.map(c => c.fingerprint)).toEqual(['fp_misplaced'])
      expect(candidates[0].fromClusterId).toBe('0')
      expect(candidates[0].bestAltClusterId).toBe('1')
      expect(candidates[0].candidateClusterIds[0]).toBe('0')
      expect(candidates[0].candidateClusterIds).toContain('1')
    })

    it('决策模型 auto 选中异簇时批准迁移，选中 __escape__ 或原簇时拒绝迁移', async () => {
      const candidates = selectBoundaryClusterCandidates(clusters, [
        {
          fingerprint: 'fp_move',
          fileId: 10,
          fileName: '结算模块_PRD需求文档.docx',
          tags: ['prd', '需求', '原型'],
          currentClusterId: '0'
        },
        {
          fingerprint: 'fp_keep',
          fileId: 11,
          fileName: '模糊边界文件.pdf',
          tags: ['需求', '发票'],
          currentClusterId: '0'
        }
      ])

      const { port } = createMockPort(questions => {
        const answers: DecisionBatchResult['answers'] = {}
        for (const q of questions) {
          if (q.id === 'boundary_0') {
            answers[q.id] = {
              questionId: q.id,
              type: 'choice',
              choiceKey: '1',
              probabilities: { '0': 0.05, '1': 0.92, [DECISION_ESCAPE_OPTION_KEY]: 0.03 },
              confidence: 0.92,
              route: 'auto'
            }
          } else {
            answers[q.id] = {
              questionId: q.id,
              type: 'choice',
              choiceKey: DECISION_ESCAPE_OPTION_KEY,
              probabilities: { '0': 0.25, '1': 0.25, [DECISION_ESCAPE_OPTION_KEY]: 0.5 },
              confidence: 0.5,
              route: 'review'
            }
          }
        }
        return { tier: 'tier2_cpu_onnx', degradeChain: [], answers }
      })

      const arb = await arbitrateBoundaryClusterReassignment(port, clusters, candidates)
      expect(arb.evaluatedCount).toBe(2)
      expect(arb.approvedCount).toBe(1)
      expect(arb.decisions).toHaveLength(1)
      expect(arb.decisions[0]).toMatchObject({
        fingerprint: 'fp_move',
        fromClusterId: '0',
        toClusterId: '1',
        reassignApproved: true,
        route: 'auto'
      })
    })

    it('tier3 降级时零迁移（严格 Fail-Closed）', async () => {
      const candidates = selectBoundaryClusterCandidates(clusters, [
        {
          fingerprint: 'fp_move',
          fileId: 10,
          fileName: '结算模块_PRD需求文档.docx',
          tags: ['prd', '需求', '原型'],
          currentClusterId: '0'
        }
      ])

      const { port } = createMockPort(() => ({
        tier: 'tier3_deterministic_fallback',
        degradeChain: [{ stage: 'tier2', reason: 'engine_unavailable' }],
        answers: {}
      }))

      const arb = await arbitrateBoundaryClusterReassignment(port, clusters, candidates)
      expect(arb.tier).toBe('tier3_deterministic_fallback')
      expect(arb.approvedCount).toBe(0)
      expect(arb.decisions).toEqual([])
    })
  })
})
