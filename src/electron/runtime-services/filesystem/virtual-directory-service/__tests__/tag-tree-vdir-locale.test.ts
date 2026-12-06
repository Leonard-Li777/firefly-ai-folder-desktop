import { describe, it, expect, vi, beforeEach } from 'vitest'
import '../../../../../../pro/tests/mocks/electron-mock'
import { TagTreeQuery } from '../TagTreeQuery'
import { omniClient } from '../../../../services/omni-client'
import { createModelBTagTreeMockDb } from './helpers/model-b-tag-tree-mock'

vi.mock('../../../../services/omni-client', () => ({
  omniClient: {
    clearTaxonomyTreeCache: vi.fn(),
    getTaxonomyTree: vi.fn()
  }
}))

vi.mock('@runtime/database/database-service', () => ({
  databaseService: {
    // 模拟真实运行态：主库 tag_aliases 不含 semantic.pack 的 builtin.*/omw.* 译名，未命中时回落 code
    resolveTagDisplayNames: vi.fn((codes: string[]) => {
      const map: Record<string, string> = {}
      for (const c of codes) {
        map[c] = c
      }
      return map
    })
  }
}))

describe('TagTreeQuery: 虚拟目录维度树多语言保真回归 (virtualDirectoryId + non-zh locale)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('带 virtualDirectoryId 且 language=en-US 时，aliasResolver 不得用中文规范名覆写 Omni 已译好的英文节点名', async () => {
    const mockOmniTreeEn = {
      rootNodes: [
        {
          code: 'builtin.file_purpose',
          name: 'File Purpose',
          sortOrder: 1,
          children: [
            {
              code: 'builtin.work_documents',
              name: 'Work Documents',
              sortOrder: 1,
              children: []
            }
          ]
        },
        {
          code: 'builtin.content_tags',
          name: 'Content Tags',
          sortOrder: 99,
          children: [
            {
              code: 'omw.02378347.s',
              name: 'Synchronization',
              sortOrder: 1,
              children: []
            }
          ]
        }
      ]
    }
    vi.mocked(omniClient.getTaxonomyTree).mockResolvedValue(mockOmniTreeEn as any)

    const mockDb = createModelBTagTreeMockDb([
      {
        tagCode: 'builtin.work_documents',
        viaParentCode: 'builtin.file_purpose',
        fileFingerprint: 'fp_doc_1',
        codePath: '/builtin.file_purpose/builtin.work_documents'
      },
      {
        tagCode: 'omw.02378347.s',
        viaParentCode: 'builtin.content_tags',
        fileFingerprint: 'fp_doc_1',
        codePath: '/builtin.content_tags/omw.02378347.s'
      }
    ])

    const query = new TagTreeQuery(mockDb)
    const res = await query.getDimensionGroups({
      virtualDirectoryId: 1,
      language: 'en-US',
      removeEmptyTags: false,
      forceRefresh: true
    })

    expect(omniClient.getTaxonomyTree).toHaveBeenCalledWith(
      'en-US',
      undefined,
      expect.anything(),
      expect.any(Object)
    )

    const purposeGroup = res.groups.find(g => g.code === 'builtin.file_purpose')
    expect(purposeGroup).toBeDefined()
    expect(purposeGroup?.name).toBe('File Purpose')

    const workDocsTag = purposeGroup?.tags.find(t => t.code === 'builtin.work_documents')
    expect(workDocsTag).toBeDefined()
    expect(workDocsTag?.tagValue).toBe('Work Documents')
    expect(workDocsTag?.dimensionName).toBe('File Purpose')

    const contentGroup = res.groups.find(g => g.code === 'builtin.content_tags')
    expect(contentGroup).toBeDefined()
    expect(contentGroup?.name).toBe('Content Tags')
    const syncTag = contentGroup?.tags.find(t => t.code === 'omw.02378347.s')
    expect(syncTag?.tagValue).toBe('Synchronization')
  })

  it('带 virtualDirectoryId 且 language=zh-CN 时，仍正常展示中文规范名', async () => {
    const mockOmniTreeZh = {
      rootNodes: [
        {
          code: 'builtin.file_purpose',
          name: '文件用途',
          sortOrder: 1,
          children: [
            {
              code: 'builtin.work_documents',
              name: '工作文档',
              sortOrder: 1,
              children: []
            }
          ]
        }
      ]
    }
    vi.mocked(omniClient.getTaxonomyTree).mockResolvedValue(mockOmniTreeZh as any)

    const mockDb = createModelBTagTreeMockDb([
      {
        tagCode: 'builtin.work_documents',
        viaParentCode: 'builtin.file_purpose',
        fileFingerprint: 'fp_doc_1',
        codePath: '/builtin.file_purpose/builtin.work_documents'
      }
    ])

    const query = new TagTreeQuery(mockDb)
    const res = await query.getDimensionGroups({
      virtualDirectoryId: 1,
      language: 'zh-CN',
      removeEmptyTags: false,
      forceRefresh: true
    })

    const purposeGroup = res.groups.find(g => g.code === 'builtin.file_purpose')
    expect(purposeGroup?.name).toBe('文件用途')
    expect(purposeGroup?.tags.find(t => t.code === 'builtin.work_documents')?.tagValue).toBe(
      '工作文档'
    )
  })
})
