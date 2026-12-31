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

  it('带 virtualDirectoryId 时，Omni 含 codePaths 的全工作区计数不得泄漏覆盖当前虚拟目录的 0 文件标签', async () => {
    // 复现真实事故：Omni 分类树不感知 virtualDirectoryId，返回全工作区的地理位置标签（fileCount=3/1）及 codePaths；
    // 当前虚拟目录 vd:1 内仅有文档 fp_doc_1，不含任何地理位置图片，必须按当前作用域 pathCountMap 归零，
    // 杜绝侧边栏展示假计数并在导出预览勾选后出现 0 个文件。
    const mockOmniTreeWorkspaceWide = {
      rootNodes: [
        {
          code: 'builtin.file_type',
          name: '文件类型',
          sortOrder: 1,
          children: [
            {
              code: 'builtin.geographical_location',
              name: '地理位置',
              fileCount: 3,
              codePath: '/builtin.file_type/builtin.geographical_location',
              codePaths: ['/builtin.file_type/omw.03234306.n/builtin.geographical_location'],
              sortOrder: 10,
              children: [
                {
                  code: '_ext.wang_ping.f81e9458',
                  name: '王平',
                  fileCount: 1,
                  codePath:
                    '/builtin.file_type/builtin.geographical_location/_ext.wang_ping.f81e9458',
                  codePaths: [
                    '/builtin.file_type/omw.03234306.n/builtin.geographical_location/_ext.wang_ping.f81e9458'
                  ],
                  sortOrder: 1,
                  children: []
                }
              ]
            }
          ]
        },
        {
          code: 'builtin.file_purpose',
          name: '文件用途',
          sortOrder: 2,
          children: [
            {
              code: 'builtin.work_documents',
              name: '工作文档',
              fileCount: 1,
              codePath: '/builtin.file_purpose/builtin.work_documents',
              sortOrder: 1,
              children: []
            }
          ]
        }
      ]
    }
    vi.mocked(omniClient.getTaxonomyTree).mockResolvedValue(mockOmniTreeWorkspaceWide as any)

    // 场景 A：vd:1 仅含工作文档，不含地理位置图片
    const vd1Db = createModelBTagTreeMockDb([
      {
        tagCode: 'builtin.work_documents',
        viaParentCode: 'builtin.file_purpose',
        fileFingerprint: 'fp_doc_1',
        codePath: '/builtin.file_purpose/builtin.work_documents'
      }
    ])
    const vd1Res = await new TagTreeQuery(vd1Db).getDimensionGroups({
      virtualDirectoryId: 1,
      workspaceId: 1,
      language: 'zh-CN',
      removeEmptyTags: false,
      forceRefresh: true
    })

    const vd1FileTypeGroup = vd1Res.groups.find(g => g.code === 'builtin.file_type')
    const vd1GeoTag = vd1FileTypeGroup?.tags.find(t => t.code === 'builtin.geographical_location')
    const vd1WangPingTag = vd1FileTypeGroup?.tags.find(t => t.code === '_ext.wang_ping.f81e9458')
    expect(vd1GeoTag?.fileCount).toBe(0)
    expect(vd1WangPingTag?.fileCount).toBe(0)
    expect(vd1Res.pathCountMap?.['/builtin.file_type/builtin.geographical_location']).toBe(0)
    expect(
      vd1Res.pathCountMap?.[
        '/builtin.file_type/builtin.geographical_location/_ext.wang_ping.f81e9458'
      ]
    ).toBe(0)

    // 场景 B：vd:24（工作资源库）包含 1 张王平照片，应按物理 codePaths 回查作用域计数为 1（而非 Omni 全工作区的 3）
    const vd24Db = createModelBTagTreeMockDb([
      {
        tagCode: '_ext.wang_ping.f81e9458',
        viaParentCode: 'builtin.geographical_location',
        fileFingerprint: 'fp_img_wangping',
        codePath:
          '/builtin.file_type/omw.03234306.n/builtin.geographical_location/_ext.wang_ping.f81e9458'
      }
    ])
    const vd24Res = await new TagTreeQuery(vd24Db).getDimensionGroups({
      virtualDirectoryId: 24,
      workspaceId: 1,
      language: 'zh-CN',
      removeEmptyTags: false,
      forceRefresh: true
    })

    const vd24FileTypeGroup = vd24Res.groups.find(g => g.code === 'builtin.file_type')
    const vd24GeoTag = vd24FileTypeGroup?.tags.find(t => t.code === 'builtin.geographical_location')
    const vd24WangPingTag = vd24FileTypeGroup?.tags.find(t => t.code === '_ext.wang_ping.f81e9458')
    expect(vd24GeoTag?.fileCount).toBe(1)
    expect(vd24WangPingTag?.fileCount).toBe(1)
    expect(vd24Res.pathCountMap?.['/builtin.file_type/builtin.geographical_location']).toBe(1)
    expect(
      vd24Res.pathCountMap?.[
        '/builtin.file_type/builtin.geographical_location/_ext.wang_ping.f81e9458'
      ]
    ).toBe(1)
  })

  it('泛维度聚类必须跳过 fileCount=0 的平铺空标签，不将其送入 clusterDomainTagSubset，但保留在 group.tags 中', async () => {
    const mockDb = createModelBTagTreeMockDb([])
    const query = new TagTreeQuery(mockDb) as any
    const subsetSpy = vi.fn().mockResolvedValue({
      clusters: [
        {
          clusterId: 'c_active',
          folderName: '活跃主题',
          path: ['活跃主题'],
          tags: []
        }
      ],
      unclusteredTags: []
    })
    query.clusterDomainTagSubset = subsetSpy

    const contentGroup: any = {
      id: 28,
      code: 'builtin.content_tags',
      name: '内容标签',
      level: 0,
      tags: [
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '活跃标签A',
          fileCount: 2,
          level: 1,
          code: '_ext.active_a',
          codePath: '/builtin.content_tags/_ext.active_a',
          viaParentCode: 'builtin.content_tags',
          meta: { mediaDomain: 'document' }
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '活跃标签B',
          fileCount: 1,
          level: 1,
          code: '_ext.active_b',
          codePath: '/builtin.content_tags/_ext.active_b',
          viaParentCode: 'builtin.content_tags',
          meta: { mediaDomain: 'document' }
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '空标签C',
          fileCount: 0,
          level: 1,
          code: '_ext.empty_c',
          codePath: '/builtin.content_tags/_ext.empty_c',
          viaParentCode: 'builtin.content_tags',
          meta: { mediaDomain: 'document' }
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '空标签D',
          fileCount: 0,
          level: 1,
          code: '_ext.empty_d',
          codePath: '/builtin.content_tags/_ext.empty_d',
          viaParentCode: 'builtin.content_tags',
          meta: { mediaDomain: 'document' }
        }
      ]
    }
    subsetSpy.mockImplementation(async (_g: any, _domain: any, domainTags: any[]) => ({
      clusters: [
        {
          clusterId: 'c_active',
          folderName: '活跃主题',
          path: ['活跃主题'],
          tags: domainTags
        }
      ],
      unclusteredTags: []
    }))

    await query.clusterPanDimensionTags([contentGroup], {}, undefined, {
      virtualDirectoryId: 1,
      workspaceId: 1
    })

    expect(subsetSpy).toHaveBeenCalledTimes(1)
    const passedTags = subsetSpy.mock.calls[0][2] as Array<{ code: string }>
    expect(passedTags.map(t => t.code)).toEqual(['_ext.active_a', '_ext.active_b'])
    // 0 文件空标签必须仍保留在 group.tags 中（兼容 removeEmptyTags=false 调用方）
    expect(contentGroup.tags.some((t: any) => t.code === '_ext.empty_c')).toBe(true)
    expect(contentGroup.tags.some((t: any) => t.code === '_ext.empty_d')).toBe(true)
  })

  it('虚拟目录默认开启两段式渐进水合：getDimensionGroups 不阻塞等待 clusterPanDimensionTags，立即返回 Stage 1 并在后台异步执行 Stage 2', async () => {
    const mockOmniTree = {
      rootNodes: [
        {
          code: 'builtin.content_tags',
          name: '内容标签',
          sortOrder: 99,
          children: [
            {
              code: '_ext.tag_alpha',
              name: '项目方案A',
              fileCount: 1,
              codePaths: ['/builtin.content_tags/_ext.tag_alpha'],
              children: []
            },
            {
              code: '_ext.tag_beta',
              name: '项目方案B',
              fileCount: 1,
              codePaths: ['/builtin.content_tags/_ext.tag_beta'],
              children: []
            }
          ]
        }
      ]
    }
    vi.mocked(omniClient.getTaxonomyTree).mockResolvedValue(mockOmniTree as any)

    const mockDb = createModelBTagTreeMockDb([
      {
        tagCode: '_ext.tag_alpha',
        viaParentCode: 'builtin.content_tags',
        fileFingerprint: 'fp_1',
        codePath: '/builtin.content_tags/_ext.tag_alpha'
      },
      {
        tagCode: '_ext.tag_beta',
        viaParentCode: 'builtin.content_tags',
        fileFingerprint: 'fp_1',
        codePath: '/builtin.content_tags/_ext.tag_beta'
      }
    ])

    const query = new TagTreeQuery(mockDb) as any
    let resolveBgCluster!: () => void
    let clusterCallCount = 0
    const clusterSpy = vi.fn().mockImplementation(
      () =>
        new Promise<void>(resolve => {
          clusterCallCount += 1
          resolveBgCluster = resolve
        })
    )
    query.clusterPanDimensionTags = clusterSpy

    // 如果仍是同步 await clusterPanDimensionTags，这个 promise 会永久挂起
    const res = await query.getDimensionGroups({
      virtualDirectoryId: 1,
      workspaceId: 1,
      language: 'zh-CN',
      removeEmptyTags: false,
      forceRefresh: true
    })

    // Stage 1 必须已经立即返回，且前台阶段未同步调用 clusterPanDimensionTags
    expect(res.groups.length).toBeGreaterThan(0)
    expect(clusterCallCount).toBe(0)
    expect(res.isRevalidating).toBe(true)

    // 等待 setImmediate 触发 Stage 2 后台单飞聚类
    await new Promise(resolve => setImmediate(resolve))
    expect(clusterSpy).toHaveBeenCalledTimes(1)
    expect(clusterSpy.mock.calls[0][3]?.deferPanClustering).toBe(false)
    resolveBgCluster()
  })
})
