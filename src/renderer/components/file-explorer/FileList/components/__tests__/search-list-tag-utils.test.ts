import { describe, it, expect } from 'vitest'
import { concept, getCanonicalConceptName } from '@firefly/shared'
import {
  isPervasiveTag,
  isTagMatchingTokens,
  deterministicShuffle,
  collectActiveSearchTokens,
  resolveTagHighlightTokens,
  getOrganizedSearchTags,
  PERVASIVE_GENERIC_TAGS,
  PERVASIVE_CONCEPT_CODES
} from '../search-list-tag-utils'

describe('search-list-tag-utils', () => {
  describe('PERVASIVE_CONCEPT_CODES 受控单源定义', () => {
    it('包含六大核心受控泛化代码', () => {
      expect(PERVASIVE_CONCEPT_CODES).toContain(concept('全年龄'))
      expect(PERVASIVE_CONCEPT_CODES).toContain(concept('已归档'))
      expect(PERVASIVE_CONCEPT_CODES).toContain(concept('未归档'))
      expect(PERVASIVE_CONCEPT_CODES).toContain(concept('公开'))
      expect(PERVASIVE_CONCEPT_CODES).toContain(concept('无水印'))
      expect(PERVASIVE_CONCEPT_CODES).toContain(concept('无码'))
    })
  })

  describe('isPervasiveTag 泛化标签判定', () => {
    it('应正确识别受控代码与规范展示名', () => {
      // 1. 验证权威受控代码识别
      expect(isPervasiveTag(concept('全年龄'))).toBe(true)
      expect(isPervasiveTag(concept('已归档'))).toBe(true)
      expect(isPervasiveTag(concept('未归档'))).toBe(true)
      expect(isPervasiveTag(concept('公开'))).toBe(true)
      expect(isPervasiveTag(concept('无水印'))).toBe(true)
      expect(isPervasiveTag(concept('无码'))).toBe(true)

      // 2. 验证权威母语规范展示名识别
      expect(isPervasiveTag(getCanonicalConceptName(concept('全年龄'))!)).toBe(true)
      expect(isPervasiveTag(getCanonicalConceptName(concept('已归档'))!)).toBe(true)
      expect(isPervasiveTag(getCanonicalConceptName(concept('未归档'))!)).toBe(true)
      expect(isPervasiveTag(getCanonicalConceptName(concept('公开'))!)).toBe(true)
      expect(isPervasiveTag(getCanonicalConceptName(concept('无水印'))!)).toBe(true)
      expect(isPervasiveTag(getCanonicalConceptName(concept('无码'))!)).toBe(true)
    })

    it('不应误伤业务内容标签', () => {
      expect(isPervasiveTag('海滩')).toBe(false)
      expect(isPervasiveTag('日落')).toBe(false)
      expect(isPervasiveTag('设计稿')).toBe(false)
      expect(isPervasiveTag('财务报表')).toBe(false)
      expect(isPervasiveTag('4K')).toBe(false)
    })
  })

  describe('isTagMatchingTokens 关键词匹配判定', () => {
    it('完全等值匹配', () => {
      expect(isTagMatchingTokens('风景', ['风景'])).toBe(true)
      expect(isTagMatchingTokens('Sunset', ['sunset'])).toBe(true)
    })

    it('标签包含搜索词', () => {
      expect(isTagMatchingTokens('热带海滩', ['海滩'])).toBe(true)
      expect(isTagMatchingTokens('海滩日落', ['日落'])).toBe(true)
    })

    it('搜索词包含标签（长查询词命中短标签）', () => {
      expect(isTagMatchingTokens('风景', ['高清风景大图'])).toBe(true)
    })

    it('无匹配时返回 false', () => {
      expect(isTagMatchingTokens('建筑', ['海滩', '日落'])).toBe(false)
    })
  })

  describe('deterministicShuffle 确定性打散算法', () => {
    const list = ['A', 'B', 'C', 'D', 'E', 'F', 'G']

    it('同一种子多次打散结果必须 100% 恒定（虚拟滚动防重绘抖动）', () => {
      const res1 = deterministicShuffle(list, 'path/to/file1.png')
      const res2 = deterministicShuffle(list, 'path/to/file1.png')
      expect(res1).toEqual(res2)
    })

    it('不同种子打散顺序应呈现伪随机分布', () => {
      const res1 = deterministicShuffle(list, 'path/to/file1.png')
      const res2 = deterministicShuffle(list, 'different/path/another_file.jpg')
      expect(res1).not.toEqual(res2)
    })

    it('原数组内容元素集合完全保持不变', () => {
      const res = deterministicShuffle(list, 'seed-123')
      expect(res.sort()).toEqual([...list].sort())
    })
  })

  describe('getOrganizedSearchTags 完整三级梯队与过滤编排', () => {
    it('默认必须过滤掉“全年龄”、“已归档”、“无水印”等低区分度泛化标签', () => {
      const tags = ['全年龄', '已归档', '无水印', '海滩', '日落']
      const organized = getOrganizedSearchTags({
        tags,
        fusedTags: ['日落'],
        searchKeyword: '海滩'
      })

      const names = organized.map(t => t.name)
      expect(names).not.toContain('全年龄')
      expect(names).not.toContain('已归档')
      expect(names).not.toContain('无水印')
      expect(names).toContain('海滩')
      expect(names).toContain('日落')
    })

    it('当用户主动搜索“已归档”时，破例放行该标签并排在第一梯队', () => {
      const tags = ['全年龄', '已归档', '财务报表']
      const organized = getOrganizedSearchTags({
        tags,
        fusedTags: ['财务报表'],
        searchKeyword: '已归档'
      })

      const names = organized.map(t => t.name)
      expect(names).not.toContain('全年龄')
      expect(names[0]).toBe('已归档')
      expect(organized[0].tier).toBe('keyword')
      expect(organized[0].isKeywordMatch).toBe(true)
    })

    it('必须严格遵守三级排版顺序：关键词匹配优先 ➔ 融合标签次之 ➔ 其它标签随机', () => {
      const tags = ['海滩', '热带海滩', '日落', '4K', '壁纸', '自然']
      const fusedTags = ['日落', '自然'] // 融合标签
      const searchKeyword = '海滩'

      const organized = getOrganizedSearchTags({
        tags,
        fusedTags,
        searchKeyword,
        seed: 'test-seed-1'
      })

      const names = organized.map(t => t.name)

      // 第一梯队：命中关键词 "海滩"（热带海滩、海滩）
      expect(organized[0].tier).toBe('keyword')
      expect(organized[1].tier).toBe('keyword')
      expect(['海滩', '热带海滩']).toContain(names[0])
      expect(['海滩', '热带海滩']).toContain(names[1])

      // 第二梯队：融合标签 "日落"、"自然"（未命中关键词）
      expect(organized[2].tier).toBe('fused')
      expect(organized[3].tier).toBe('fused')
      expect(['日落', '自然']).toContain(names[2])
      expect(['日落', '自然']).toContain(names[3])

      // 第三梯队：剩余其它标签 "4K"、"壁纸"
      expect(organized[4].tier).toBe('other')
      expect(organized[5].tier).toBe('other')
      expect(['4K', '壁纸']).toContain(names[4])
      expect(['4K', '壁纸']).toContain(names[5])
    })

    it('关键词匹配梯队内按匹配度排序：精确匹配在子串匹配之前', () => {
      const tags = ['热带海滩度假村', '海滩']
      const organized = getOrganizedSearchTags({
        tags,
        searchKeyword: '海滩'
      })

      expect(organized[0].name).toBe('海滩')
      expect(organized[1].name).toBe('热带海滩度假村')
    })

    it('同名标签自动去重', () => {
      const tags = ['海滩', '海滩', '日落']
      const organized = getOrganizedSearchTags({
        tags,
        searchKeyword: '海滩'
      })

      const names = organized.map(t => t.name)
      expect(names.filter(n => n === '海滩').length).toBe(1)
    })

    it('支持通过 extraTokens（如拼音展开候选词）识别并置顶命中标签', () => {
      const organized = getOrganizedSearchTags({
        tags: ['高清4K', '自然风景'],
        searchKeyword: 'fengjing',
        extraTokens: ['风景']
      })

      expect(organized[0].name).toBe('自然风景')
      expect(organized[0].isKeywordMatch).toBe(true)
    })
  })

  describe('collectActiveSearchTokens 与 resolveTagHighlightTokens 标签高亮分词', () => {
    it('合并显式分词、关键词拆分词与附加候选词并去重（过滤虚词）', () => {
      const tokens = collectActiveSearchTokens(['海滩', '的'], '热带 的 海滩', ['风景'])
      expect(tokens).toEqual(expect.arrayContaining(['海滩', '热带', '风景']))
      expect(tokens).not.toContain('的')
    })

    it('AC-7: 空 searchKeyword 时正确清洗 searchTokens 中的虚词，且“我的收藏”不被“红色的跑车”误命中', () => {
      expect(collectActiveSearchTokens(['红色', '的'], '')).toEqual(['红色'])
      const active = collectActiveSearchTokens(['红色', '的', '跑车'], '红色的跑车')
      expect(active).not.toContain('的')
      expect(isTagMatchingTokens('我的收藏', active)).toBe(false)
      expect(isTagMatchingTokens('的', active)).toBe(false)
      expect(isTagMatchingTokens('跑车', active)).toBe(true)
    })

    it('标签包含搜索词时保留原分词以仅高亮命中子串', () => {
      const tokens = resolveTagHighlightTokens('热带海滩', ['海滩'], true)
      expect(tokens).toEqual(['海滩'])
    })

    it('长搜索词包含标签整体时补充标签全文以确保完整高亮', () => {
      const tokens = resolveTagHighlightTokens('风景', ['日落风景照片'], true)
      expect(tokens).toEqual(['日落风景照片', '风景'])
    })
  })
})
