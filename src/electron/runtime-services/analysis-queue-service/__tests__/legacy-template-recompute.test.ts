import { describe, expect, it } from 'vitest'
import {
  hasLegacyTemplateSignature,
  shouldLazyRecomputeLegacyMachineResult
} from '../legacy-template-recompute'

describe('Ticket 11: legacy-template-recompute 惰性重算判定与用户命名豁免', () => {
  it('命中历史八股/伪英语/韩语括号模板特征的 machine 记录应触发惰性重算', () => {
    const legacySamples = [
      '围绕项目管理开展规划的动态场景',
      '系统整理了相关主题内容，整体排版清晰',
      'The system processed Document with realistic aesthetics',
      'realistic image presenting portrait (view)',
      '일몰을(를) 담은 풍경'
    ]

    for (const desc of legacySamples) {
      expect(hasLegacyTemplateSignature(desc)).toBe(true)
      expect(
        shouldLazyRecomputeLegacyMachineResult({
          smart_name_source: 'machine',
          smart_name: '测试文件.pdf',
          description: desc
        })
      ).toBe(true)
    }
  })

  it('smart_name_source === user 必须严格豁免，绝不触发惰性重算覆盖用户命名', () => {
    expect(
      shouldLazyRecomputeLegacyMachineResult({
        smart_name_source: 'user',
        smart_name: '系统整理了相关主题内容.pdf',
        description: '围绕项目管理开展规划的动态场景'
      })
    ).toBe(false)
  })

  it('smart_name_source === ai 或 null 不走 machine 惰性重算', () => {
    expect(
      shouldLazyRecomputeLegacyMachineResult({
        smart_name_source: 'ai',
        smart_name: '报告.pdf',
        description: '围绕项目管理开展规划的动态场景'
      })
    ).toBe(false)

    expect(
      shouldLazyRecomputeLegacyMachineResult({
        smart_name_source: null,
        smart_name: '报告.pdf',
        description: '围绕项目管理开展规划的动态场景'
      })
    ).toBe(false)
  })

  it('新版抽取优先自然描述不命中旧模板特征，不触发重复重算', () => {
    expect(
      shouldLazyRecomputeLegacyMachineResult({
        smart_name_source: 'machine',
        smart_name: '2026Q1财务报表.xlsx',
        description: '2026年第一季度营收汇总表：包含营收、成本、毛利率等8列，共120行（含明细表等2个工作表）'
      })
    ).toBe(false)
  })
})
