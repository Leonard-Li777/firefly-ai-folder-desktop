import { describe, it, expect, vi, beforeEach } from 'vitest'
import '../../../../../../pro/tests/mocks/electron-mock'
import { TagTreeQuery } from '../TagTreeQuery'
import { omniClient } from '../../../../services/omni-client'
import { createModelBTagTreeMockDb } from './helpers/model-b-tag-tree-mock'
import { CONTROLLED_CODE_TO_CANONICAL_NAME, isControlledConcept } from '@firefly/shared'

vi.mock('../../../../services/omni-client', () => ({
  omniClient: {
    clearTaxonomyTreeCache: vi.fn(),
    getTaxonomyTree: vi.fn()
  }
}))

vi.mock('@runtime/database/database-service', () => ({
  databaseService: {
    resolveTagDisplayNames: vi.fn((codes: string[], locale?: string) => {
      const map: Record<string, string> = {
        'omw.00001740.n': 'MixedAliasLabel'
      }
      const isAr = (locale || '').toLowerCase().startsWith('ar')
      for (const c of codes) {
        if (c === 'builtin.content_tags') map[c] = isAr ? 'وسوم المحتوى' : '内容标签'
        if (c === 'builtin.file_purpose') map[c] = isAr ? 'غرض الملف' : '文件用途'
        if (c === 'builtin.author') map[c] = isAr ? 'المؤلف' : '作者'
        if (c === 'builtin.work_documents') map[c] = isAr ? 'مستندات العمل' : '工作文档'
      }
      return map
    })
  }
}))

describe('TagTreeQuery: includeAllPresetTags 主进程性能与受控码反查回归', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('includeAllPresetTags 为 true 时跳过 clusterPanDimensionTags，为 false 时正常执行', async () => {
    vi.mocked(omniClient.getTaxonomyTree).mockResolvedValue({
      rootNodes: [
        {
          code: 'builtin.content_tags',
          name: '内容标签',
          children: []
        }
      ]
    } as any)

    const mockDb = createModelBTagTreeMockDb([])
    const query = new TagTreeQuery(mockDb)
    const clusterSpy = vi
      .spyOn(query as any, 'clusterPanDimensionTags')
      .mockResolvedValue(undefined)

    await query.getDimensionGroups({
      language: 'zh-CN',
      includeAllPresetTags: true,
      forceRefresh: true
    })
    expect(clusterSpy).not.toHaveBeenCalled()

    await query.getDimensionGroups({
      language: 'zh-CN',
      includeAllPresetTags: false,
      forceRefresh: true
    })
    expect(clusterSpy).toHaveBeenCalledTimes(1)
  })

  it('预置标签回填的 O(1) 反向索引对大小写混合的规范名与别名均可精确命中受控码', async () => {
    // 1. 让 omw.00001740.n 进入 resolveTagDisplayNames 从而落入 aliasMap（'omw.00001740.n' -> 'MixedAliasLabel'）
    vi.mocked(omniClient.getTaxonomyTree).mockResolvedValue({
      rootNodes: [
        {
          code: 'builtin.content_tags',
          name: '内容标签',
          children: [
            {
              code: 'omw.00001740.n',
              name: 'MixedAliasLabel',
              sortOrder: 1,
              children: []
            }
          ]
        }
      ]
    } as any)

    // 2. 挑选明确包含小写字母的受控规范名，构造大小写变换串并验证其不会命中 isControlledConcept 短路
    const entries = Object.entries(CONTROLLED_CODE_TO_CANONICAL_NAME)
    const lowerEntry = entries.find(([, canon]) => /[a-z]/.test(canon))
    expect(lowerEntry).toBeDefined()
    const [expectedCanonicalCode, canonicalName] = lowerEntry!
    const mixedCaseCanonical = canonicalName.toUpperCase()
    expect(mixedCaseCanonical).not.toBe(canonicalName)
    expect(isControlledConcept(mixedCaseCanonical)).toBe(false)

    const mockDb = createModelBTagTreeMockDb(
      [
        {
          tagCode: 'omw.00001740.n',
          viaParentCode: 'builtin.content_tags',
          fileFingerprint: 'fp_alias_seed',
          codePath: '/builtin.content_tags/omw.00001740.n'
        }
      ],
      [
        {
          code: 'omw.00001740.n',
          name: 'MixedAliasLabel',
          depth: 1,
          parent_code: 'builtin.content_tags'
        }
      ]
    )
    const query = new TagTreeQuery(mockDb)

    // 注入最小权威维度夹具，覆盖规范名大小写混合命中与 aliasMap 大小写混合命中
    const mockDim = {
      id: 2,
      code: 'builtin.file_purpose',
      name: '文件用途',
      tags: [mixedCaseCanonical, 'mixedaliaslabel'],
      metadata: { flag: { isPanDimension: false } }
    }
    vi.spyOn(query as any, 'resolveAuthorityDimensions').mockReturnValue({
      byCode: new Map([['builtin.file_purpose', mockDim]]),
      byId: new Map([[2, mockDim]]),
      all: [mockDim]
    })

    const res = await query.getDimensionGroups({
      language: 'zh-CN',
      includeAllPresetTags: true,
      forceRefresh: true
    })

    const purposeGroup = res.groups.find(g => g.code === 'builtin.file_purpose')
    expect(purposeGroup).toBeDefined()

    // 断言 1：canonicalLowerToCode 精确命中受控规范码
    const canonicalTag = purposeGroup?.tags.find(t => t.code === expectedCanonicalCode)
    expect(canonicalTag).toBeDefined()
    expect(canonicalTag?.fileCount).toBe(0)

    // 断言 2：aliasLowerToCode 精确命中 omw.00001740.n 别名受控码
    const aliasTag = purposeGroup?.tags.find(t => t.code === 'omw.00001740.n')
    expect(aliasTag).toBeDefined()
    expect(aliasTag?.fileCount).toBe(0)
  })

  it('非中文 locale（ar-EG）+ includeAllPresetTags 时，权威维度（作者/文件用途）与受控预置标签均从 tag_aliases 取展示名，不回退中文', async () => {
    vi.mocked(omniClient.getTaxonomyTree).mockResolvedValue({
      rootNodes: []
    } as any)

    // 模拟数据库仅有作者下的动态标签，维度根表无 builtin.author / builtin.file_purpose 行
    const mockDb = createModelBTagTreeMockDb(
      [
        {
          tagCode: '_ext.1001km.a1b2c3d4',
          viaParentCode: 'builtin.author',
          fileFingerprint: 'fp_author_1',
          codePath: '/builtin.author/_ext.1001km.a1b2c3d4'
        }
      ],
      [
        {
          code: '_ext.1001km.a1b2c3d4',
          name: '1001km',
          depth: 1,
          parent_code: 'builtin.author'
        }
      ]
    )
    const query = new TagTreeQuery(mockDb)

    const authorDim = {
      id: 4,
      code: 'builtin.author',
      name: '作者',
      tags: [],
      metadata: { flag: { isPanDimension: true } },
      flag: { isPanDimension: true }
    }
    const purposeDim = {
      id: 2,
      code: 'builtin.file_purpose',
      name: '文件用途',
      tags: ['工作文档'],
      metadata: { flag: { isPanDimension: false } },
      flag: { isPanDimension: false }
    }
    vi.spyOn(query as any, 'resolveAuthorityDimensions').mockReturnValue({
      byCode: new Map([
        ['builtin.author', authorDim],
        ['builtin.file_purpose', purposeDim]
      ]),
      byId: new Map([
        [4, authorDim],
        [2, purposeDim]
      ]),
      all: [authorDim, purposeDim]
    })

    const res = await query.getDimensionGroups({
      language: 'ar-EG',
      includeAllPresetTags: true,
      excludeExtensionDimension: true,
      forceRefresh: true
    })

    const authorGroup = res.groups.find(g => g.code === 'builtin.author')
    expect(authorGroup).toBeDefined()
    expect(authorGroup?.name).toBe('المؤلف')

    const purposeGroup = res.groups.find(g => g.code === 'builtin.file_purpose')
    expect(purposeGroup).toBeDefined()
    expect(purposeGroup?.name).toBe('غرض الملف')

    const workDocTag = purposeGroup?.tags.find(t => t.code === 'builtin.work_documents')
    expect(workDocTag).toBeDefined()
    expect(workDocTag?.tagValue).toBe('مستندات العمل')
    expect(workDocTag?.dimensionName).toBe('غرض الملف')
  })
})
