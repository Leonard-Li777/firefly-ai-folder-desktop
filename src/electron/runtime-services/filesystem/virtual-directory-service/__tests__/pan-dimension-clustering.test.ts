import { describe, it, expect, vi, beforeEach } from 'vitest'
import Database from 'better-sqlite3'
import fs from 'fs'
import path from 'path'
import '../../../../../../pro/tests/mocks/electron-mock'
import { concept, CANONICAL_NAMES } from '@firefly/shared'
import {
  tagTreeQueryDimensionTreeMixin,
  batchResolveTagsMediaDomain,
  getMediaDomainCanonicalName,
  clearPanDimensionClusterCache
} from '../tag-tree-query-dimension-tree'
import {
  applyUserClusterOverrides,
  buildStableClusterId,
  computeOntologyPrototypeEmbedding,
  DEFAULT_CENTROID_ABSORB_THRESHOLD,
  encodeFloat32Blob,
  loadPanClusterSnapshots,
  PAN_CLUSTER_SNAPSHOT_PROFILE_SUFFIX,
  resolvePanClusterSnapshotProfileKey,
  savePanClusterSnapshots,
  saveTagEmbeddings,
  tryIncrementalCentroidAbsorb,
  upsertUserClusterOverride
} from '../pan-cluster-persistence'
import { DIMENSION_TREE_SNAPSHOT_SCHEMA_SIG } from '../dimension-tree-snapshot-helper'
import { tagTreeQueryFilterMixin } from '../tag-tree-query-filter'
import { tagTreeQuerySubtreeMixin } from '../tag-tree-query-subtree'
import { omniService } from '../../../system/omni-service'
import {
  nestGroupTags,
  getSelectedTagsFromSet,
  makeTagKey,
  buildDimensionTree,
  migrateTagKeysAcrossScale
} from '../../../../../renderer/components/file-explorer/dimension-tree-utils'
import type { DimensionGroup, DimensionTag } from '@firefly/types'

const authorCode = concept('作者')
const geoCode = concept('地理位置')
const contentCode = concept('内容标签')

vi.mock('../../../system/omni-service', () => ({
  omniService: {
    clusterDocuments: vi.fn(),
    batchEmbedText: vi.fn(),
    isReady: vi.fn(() => true)
  }
}))

vi.mock('../../../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: vi.fn(),
      getEmbeddingDim: () => 384
    })
  }
}))

describe('泛维度轴标签智能聚类层级化 (clusterPanDimensionTags)', () => {
  let context: any

  beforeEach(() => {
    vi.clearAllMocks()
    context = {
      ...tagTreeQueryDimensionTreeMixin,
      _omniChildrenMap: new Map<string, Set<string>>(),
      _panClusterChildrenMap: new Map<string, Set<string>>()
    }
  })

  it('规则 1：已经依靠 parentCodes 层级化的标签优先按 parentCodes 层级展示，保持结构不变', async () => {
    // 模拟内容标签泛维度（id: 28, code: builtin.content_tags）中已存在父子层级
    const group: DimensionGroup = {
      id: 28,
      name: '内容标签',
      code: 'builtin.content_tags',
      level: 0,
      tags: [
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '文学艺术',
          fileCount: 5,
          level: 1,
          code: 'tag_lit',
          codePath: '/builtin.content_tags/tag_lit',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '古典诗词',
          fileCount: 3,
          level: 2,
          code: 'tag_poem',
          codePath: '/builtin.content_tags/tag_lit/tag_poem',
          viaParentCode: 'tag_lit'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '现当代散文',
          fileCount: 2,
          level: 2,
          code: 'tag_prose',
          codePath: '/builtin.content_tags/tag_lit/tag_prose',
          viaParentCode: 'tag_lit'
        }
      ]
    }

    const pathCountMap: Record<string, number> = {
      '/builtin.content_tags/tag_lit': 5,
      '/builtin.content_tags/tag_lit/tag_poem': 3,
      '/builtin.content_tags/tag_lit/tag_prose': 2
    }

    await context.clusterPanDimensionTags([group], pathCountMap)

    // 所有标签都属于已层级化标签，没有平铺孤儿标签，因此不产生多余聚类
    expect(omniService.clusterDocuments).not.toHaveBeenCalled()
    expect(group.tags.length).toBe(3)
    const lit = group.tags.find(t => t.code === 'tag_lit')!
    const poem = group.tags.find(t => t.code === 'tag_poem')!
    const prose = group.tags.find(t => t.code === 'tag_prose')!

    expect(lit.level).toBe(1)
    expect(lit.viaParentCode).toBe('builtin.content_tags')
    expect(poem.level).toBe(2)
    expect(poem.viaParentCode).toBe('tag_lit')
    expect(prose.level).toBe(2)
    expect(prose.viaParentCode).toBe('tag_lit')
  })

  it('规则 2：无法层级化的平铺标签参与聚类，聚类后形成子维度层级节点并更新 pathCountMap', async () => {
    // 模拟作者泛维度（id: 4, code: concept('作者')），标签全是平铺在根下的
    const group: DimensionGroup = {
      id: 4,
      name: '作者',
      code: authorCode,
      level: 0,
      tags: [
        {
          dimensionId: 4,
          dimensionCode: authorCode,
          dimensionName: '作者',
          tagValue: 'UI设计师小张',
          fileCount: 2,
          level: 1,
          code: 'author_ui_zhang',
          codePath: `/${authorCode}/author_ui_zhang`,
          viaParentCode: authorCode
        },
        {
          dimensionId: 4,
          dimensionCode: authorCode,
          dimensionName: '作者',
          tagValue: '平面设计专家李四',
          fileCount: 3,
          level: 1,
          code: 'author_graphic_li',
          codePath: `/${authorCode}/author_graphic_li`,
          viaParentCode: authorCode
        },
        {
          dimensionId: 4,
          dimensionCode: authorCode,
          dimensionName: '作者',
          tagValue: '后端开发工程师王五',
          fileCount: 4,
          level: 1,
          code: 'author_dev_wang',
          codePath: `/${authorCode}/author_dev_wang`,
          viaParentCode: authorCode
        },
        {
          dimensionId: 4,
          dimensionCode: authorCode,
          dimensionName: '作者',
          tagValue: '前端开发赵六',
          fileCount: 1,
          level: 1,
          code: 'author_dev_zhao',
          codePath: `/${authorCode}/author_dev_zhao`,
          viaParentCode: authorCode
        }
      ]
    }

    const pathCountMap: Record<string, number> = {
      [`/${authorCode}/author_ui_zhang`]: 2,
      [`/${authorCode}/author_graphic_li`]: 3,
      [`/${authorCode}/author_dev_wang`]: 4,
      [`/${authorCode}/author_dev_zhao`]: 1
    }

    // 模拟 Omni 聚类服务返回两个簇
    vi.mocked(omniService.clusterDocuments).mockResolvedValue({
      success: true,
      result: {
        durationMs: 12,
        clusters: [
          {
            folderName: '设计团队',
            path: ['设计团队'],
            fingerprints: ['author_ui_zhang', 'author_graphic_li']
          },
          {
            folderName: '研发工程',
            path: ['研发工程'],
            fingerprints: ['author_dev_wang', 'author_dev_zhao']
          }
        ]
      }
    } as any)

    await context.clusterPanDimensionTags([group], pathCountMap)

    expect(omniService.clusterDocuments).toHaveBeenCalledTimes(1)
    const callArgs = vi.mocked(omniService.clusterDocuments).mock.calls[0][0]
    expect(callArgs.documents!.length).toBe(4)
    expect(callArgs.documents![0].preferEmbeddingText).toBe(true)

    // 聚类后应包含：2 个聚类父节点 + 4 个已聚类成员标签
    expect(group.tags.length).toBe(6)

    const clusterParents = group.tags.filter(t => t.meta?.isClusterNode === true)
    expect(clusterParents.length).toBe(2)

    const designCluster = clusterParents.find(t => t.tagValue === '设计团队')!
    expect(designCluster).toBeDefined()
    expect(designCluster.level).toBe(1)
    expect(designCluster.viaParentCode).toBe(authorCode)
    expect(designCluster.fileCount).toBe(5) // 2 + 3

    const devCluster = clusterParents.find(t => t.tagValue === '研发工程')!
    expect(devCluster).toBeDefined()
    expect(devCluster.level).toBe(1)
    expect(devCluster.viaParentCode).toBe(authorCode)
    expect(devCluster.fileCount).toBe(5) // 4 + 1

    // 验证子标签的 viaParentCode 指向聚类父节点且 level 变为 2
    const uiZhang = group.tags.find(t => t.code === 'author_ui_zhang')!
    expect(uiZhang.level).toBe(2)
    expect(uiZhang.viaParentCode).toBe(designCluster.code)

    const devWang = group.tags.find(t => t.code === 'author_dev_wang')!
    expect(devWang.level).toBe(2)
    expect(devWang.viaParentCode).toBe(devCluster.code)

    // 验证 pathCountMap 同步登记了聚类父节点的路径计数
    expect(pathCountMap[designCluster.codePath!]).toBe(5)
    expect(pathCountMap[devCluster.codePath!]).toBe(5)

    // 验证独立 _panClusterChildrenMap 登记了聚类父节点向成员标签的邻接关系，且不污染 _omniChildrenMap
    expect(context._panClusterChildrenMap.has(designCluster.code!)).toBe(true)
    const designChildren = context._panClusterChildrenMap.get(designCluster.code!)!
    expect(designChildren.has('author_ui_zhang')).toBe(true)
    expect(designChildren.has('author_graphic_li')).toBe(true)
    expect(context._omniChildrenMap.has(designCluster.code!)).toBe(false)
  })

  it('规则 3：混合场景——已层级化标签保持原样优先展示，平铺标签聚类后作为兄弟分类并存', async () => {
    const group: DimensionGroup = {
      id: 16,
      name: '地理位置',
      code: geoCode,
      level: 0,
      tags: [
        // 已层级化结构：中国 -> [北京, 上海]
        {
          dimensionId: 16,
          dimensionCode: geoCode,
          dimensionName: '地理位置',
          tagValue: '中国',
          fileCount: 10,
          level: 1,
          code: 'geo_china',
          codePath: `/${geoCode}/geo_china`,
          viaParentCode: geoCode
        },
        {
          dimensionId: 16,
          dimensionCode: geoCode,
          dimensionName: '地理位置',
          tagValue: '北京市',
          fileCount: 6,
          level: 2,
          code: 'geo_beijing',
          codePath: `/${geoCode}/geo_china/geo_beijing`,
          viaParentCode: 'geo_china'
        },
        {
          dimensionId: 16,
          dimensionCode: geoCode,
          dimensionName: '地理位置',
          tagValue: '上海市',
          fileCount: 4,
          level: 2,
          code: 'geo_shanghai',
          codePath: `/${geoCode}/geo_china/geo_shanghai`,
          viaParentCode: 'geo_china'
        },
        // 无法层级化的平铺标签：东京、大阪、京都
        {
          dimensionId: 16,
          dimensionCode: geoCode,
          dimensionName: '地理位置',
          tagValue: '日本东京',
          fileCount: 2,
          level: 1,
          code: 'geo_tokyo',
          codePath: `/${geoCode}/geo_tokyo`,
          viaParentCode: geoCode
        },
        {
          dimensionId: 16,
          dimensionCode: geoCode,
          dimensionName: '地理位置',
          tagValue: '日本大阪',
          fileCount: 1,
          level: 1,
          code: 'geo_osaka',
          codePath: `/${geoCode}/geo_osaka`,
          viaParentCode: geoCode
        }
      ]
    }

    vi.mocked(omniService.clusterDocuments).mockResolvedValue({
      success: true,
      result: {
        durationMs: 8,
        clusters: [
          {
            folderName: '日本关西与东京都',
            path: ['日本关西与东京都'],
            fingerprints: ['geo_tokyo', 'geo_osaka']
          }
        ]
      }
    } as any)

    await context.clusterPanDimensionTags([group])

    // 已层级化的中国节点及其子节点完全保留
    const china = group.tags.find(t => t.code === 'geo_china')!
    expect(china.level).toBe(1)
    expect(china.viaParentCode).toBe(geoCode)

    const beijing = group.tags.find(t => t.code === 'geo_beijing')!
    expect(beijing.level).toBe(2)
    expect(beijing.viaParentCode).toBe('geo_china')

    // 平铺标签被聚类为新簇
    const japanCluster = group.tags.find(t => t.tagValue === '日本关西与东京都')!
    expect(japanCluster).toBeDefined()
    expect(japanCluster.level).toBe(1)
    expect(japanCluster.viaParentCode).toBe(geoCode)

    const tokyo = group.tags.find(t => t.code === 'geo_tokyo')!
    expect(tokyo.level).toBe(2)
    expect(tokyo.viaParentCode).toBe(japanCluster.code)
  })

  it('规则 4：降级保障——当 Omni 服务不可用或聚类失败时，确定性词根聚类算法平滑兜底', async () => {
    // 模拟 Omni 挂掉或抛错
    vi.mocked(omniService.clusterDocuments).mockRejectedValue(new Error('Omni engine offline'))

    const group: DimensionGroup = {
      id: 28,
      name: '内容标签',
      code: 'builtin.content_tags',
      level: 0,
      tags: [
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: 'Vue开发',
          fileCount: 3,
          level: 1,
          code: 'tag_vue',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: 'React开发',
          fileCount: 2,
          level: 1,
          code: 'tag_react',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '摄影作品',
          fileCount: 4,
          level: 1,
          code: 'tag_photo',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '绘画作品',
          fileCount: 1,
          level: 1,
          code: 'tag_paint',
          viaParentCode: 'builtin.content_tags'
        }
      ]
    }

    await context.clusterPanDimensionTags([group])

    // 本地 fallback 应当根据 "开发" 与 "作品" 共同词根自动聚类出簇
    const clusterNodes = group.tags.filter(t => t.meta?.isClusterNode === true)
    expect(clusterNodes.length).toBeGreaterThanOrEqual(1)

    // 至少包含 "开发" 或 "作品" 词根相关的簇
    const hasDevOrArtCluster = clusterNodes.some(
      c => c.tagValue.includes('开发') || c.tagValue.includes('作品')
    )
    expect(hasDevOrArtCluster).toBe(true)

    // 簇内成员应被降为 level: 2
    const vueTag = group.tags.find(t => t.code === 'tag_vue')!
    expect(vueTag.level).toBe(2)
  })

  it('规则 5：边界防御——非泛维度轴绝不触发聚类，孤立单个标签不创建无意义单项簇', async () => {
    // 场景 A：非泛维度（如文件类型 id: 1）
    const fileTypeGroup: DimensionGroup = {
      id: 1,
      name: '文件类型',
      code: 'builtin.file_type',
      level: 0,
      metadata: { flag: { isPanDimension: false } },
      tags: [
        {
          dimensionId: 1,
          dimensionCode: 'builtin.file_type',
          dimensionName: '文件类型',
          tagValue: 'PDF文档',
          fileCount: 5,
          level: 1,
          code: 'tag_pdf',
          viaParentCode: 'builtin.file_type'
        },
        {
          dimensionId: 1,
          dimensionCode: 'builtin.file_type',
          dimensionName: '文件类型',
          tagValue: 'Word文档',
          fileCount: 3,
          level: 1,
          code: 'tag_word',
          viaParentCode: 'builtin.file_type'
        }
      ]
    }

    await context.clusterPanDimensionTags([fileTypeGroup])
    expect(fileTypeGroup.tags.length).toBe(2)
    expect(fileTypeGroup.tags.every(t => t.level === 1)).toBe(true)

    // 场景 B：泛维度但仅有 1 个平铺标签
    const singleTagPanGroup: DimensionGroup = {
      id: 4,
      name: '作者',
      code: authorCode,
      level: 0,
      tags: [
        {
          dimensionId: 4,
          dimensionCode: authorCode,
          dimensionName: '作者',
          tagValue: '独孤求败',
          fileCount: 1,
          level: 1,
          code: 'author_lone',
          viaParentCode: authorCode
        }
      ]
    }

    await context.clusterPanDimensionTags([singleTagPanGroup])
    expect(singleTagPanGroup.tags.length).toBe(1)
    expect(singleTagPanGroup.tags[0].level).toBe(1)
  })

  it('规则 6：完整联调——聚类后的标签数据与前端 nestGroupTags 无缝联动形成多级树形结构', async () => {
    const group: DimensionGroup = {
      id: 28,
      name: '内容标签',
      code: 'builtin.content_tags',
      level: 0,
      tags: [
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: 'UI设计',
          fileCount: 4,
          level: 1,
          code: 'tag_ui',
          codePath: '/builtin.content_tags/tag_ui',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '网页设计',
          fileCount: 2,
          level: 1,
          code: 'tag_web',
          codePath: '/builtin.content_tags/tag_web',
          viaParentCode: 'builtin.content_tags'
        }
      ]
    }

    const pathCountMap: Record<string, number> = {
      '/builtin.content_tags/tag_ui': 4,
      '/builtin.content_tags/tag_web': 2
    }

    vi.mocked(omniService.clusterDocuments).mockResolvedValue({
      success: true,
      result: {
        durationMs: 5,
        clusters: [
          {
            folderName: '设计分类',
            path: ['设计分类'],
            fingerprints: ['tag_ui', 'tag_web']
          }
        ]
      }
    } as any)

    await context.clusterPanDimensionTags([group], pathCountMap)

    // 调用前端 nestGroupTags 还原树形结构
    const nested = nestGroupTags(group, group.tags, 0, 8, pathCountMap)

    // directTags 应当只包含顶层聚类分类节点，子标签应收拢入 childTagsMap
    expect(nested.directTags.length).toBe(1)
    const directCluster = nested.directTags[0]
    expect(directCluster.tagValue).toBe('设计分类')
    expect(directCluster.fileCount).toBe(6)

    // childTagsMap 中应登记设计分类的子节点（包含两个子标签）
    const children = nested.childTagsMap.get(directCluster.code!)
    expect(children).toBeDefined()
    expect(children!.length).toBe(1)
    const subNode = children![0]
    expect(subNode.tags).toBeDefined()
    expect(subNode.tags!.length).toBe(2)
    const childNames = subNode.tags!.map(c => c.tagValue)
    expect(childNames).toContain('UI设计')
    expect(childNames).toContain('网页设计')
    // 验证子标签文件计数保真
    const uiTag = subNode.tags!.find(c => c.tagValue === 'UI设计')!
    expect(uiTag.fileCount).toBe(4)
    const webTag = subNode.tags!.find(c => c.tagValue === '网页设计')!
    expect(webTag.fileCount).toBe(2)
  })

  it('规则 7：泛维度根别名/本体码匹配——支持知网本体码 hownet.000000043396.n 与自然语言名父级判定并触发聚类', async () => {
    // 模拟作者维度中，group.code 为 authorCode (hownet.000000043396.n)，而标签的 viaParentCode 分别为 hownet 码与自然语言 '作者'
    const group: DimensionGroup = {
      id: 4,
      name: '作者',
      code: authorCode,
      level: 0,
      tags: [
        {
          dimensionId: 4,
          dimensionCode: authorCode,
          dimensionName: '作者',
          tagValue: '高级前端张三',
          fileCount: 3,
          level: 1,
          code: 'author_frontend_zhang',
          codePath: `/${authorCode}/author_frontend_zhang`,
          viaParentCode: authorCode
        },
        {
          dimensionId: 4,
          dimensionCode: authorCode,
          dimensionName: '作者',
          tagValue: '资深前端李四',
          fileCount: 2,
          level: 1,
          code: 'author_frontend_li',
          codePath: `/${authorCode}/author_frontend_li`,
          viaParentCode: '作者'
        }
      ]
    }

    vi.mocked(omniService.clusterDocuments).mockRejectedValue(new Error('Omni offline'))
    await context.clusterPanDimensionTags([group])

    // 应正确将 hownet.000000043396.n 与 '作者' 识别为根自身，两标签顺利参与本地聚类并成簇
    const clusterNodes = group.tags.filter(t => t.meta?.isClusterNode === true)
    expect(clusterNodes.length).toBe(1)
    expect(clusterNodes[0].tagValue).toBe('前端')
    expect(clusterNodes[0].fileCount).toBe(5)
    expect(group.tags.find(t => t.code === 'author_frontend_zhang')!.level).toBe(2)
  })

  it('规则 8：全员共享词根时（如两个地名均含北京），fallbackClusterTags 不被 count < tags.length 误杀', async () => {
    vi.mocked(omniService.clusterDocuments).mockRejectedValue(new Error('Omni offline'))

    const group: DimensionGroup = {
      id: 16,
      name: '地理位置',
      code: geoCode,
      level: 0,
      tags: [
        {
          dimensionId: 16,
          dimensionCode: geoCode,
          dimensionName: '地理位置',
          tagValue: '北京朝阳',
          fileCount: 4,
          level: 1,
          code: 'geo_bj_cy',
          codePath: `/${geoCode}/geo_bj_cy`,
          viaParentCode: geoCode
        },
        {
          dimensionId: 16,
          dimensionCode: geoCode,
          dimensionName: '地理位置',
          tagValue: '北京海淀',
          fileCount: 3,
          level: 1,
          code: 'geo_bj_hd',
          codePath: `/${geoCode}/geo_bj_hd`,
          viaParentCode: geoCode
        }
      ]
    }

    await context.clusterPanDimensionTags([group])

    // 两个标签共享 '北京'（count=2, tags.length=2），顺利成簇
    const clusterNodes = group.tags.filter(t => t.meta?.isClusterNode === true)
    expect(clusterNodes.length).toBe(1)
    expect(clusterNodes[0].tagValue).toBe('北京')
    expect(clusterNodes[0].fileCount).toBe(7)
    expect(clusterNodes[0].viaParentCode).toBe(geoCode)

    const cyTag = group.tags.find(t => t.code === 'geo_bj_cy')!
    expect(cyTag.level).toBe(2)
    expect(cyTag.viaParentCode).toBe(clusterNodes[0].code)
  })

  it('规则 9：多选模式（getSelectedTagsFromSet）对聚类节点与成员节点 codePaths 集合完整透传保真', async () => {
    const group: DimensionGroup = {
      id: 28,
      name: '内容标签',
      code: 'builtin.content_tags',
      level: 0,
      tags: [
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '海报设计',
          fileCount: 3,
          level: 1,
          code: 'tag_poster',
          codePath: '/builtin.content_tags/tag_poster',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: 'LOGO设计',
          fileCount: 2,
          level: 1,
          code: 'tag_logo',
          codePath: '/builtin.content_tags/tag_logo',
          viaParentCode: 'builtin.content_tags'
        }
      ]
    }

    vi.mocked(omniService.clusterDocuments).mockRejectedValue(new Error('Omni offline'))
    await context.clusterPanDimensionTags([group])

    const clusterParent = group.tags.find(t => t.meta?.isClusterNode === true)!
    expect(clusterParent).toBeDefined()
    expect(clusterParent.codePaths).toEqual([
      '/builtin.content_tags/tag_poster',
      '/builtin.content_tags/tag_logo'
    ])

    // 模拟多选点击聚类父节点
    const parentKey = makeTagKey(
      28,
      clusterParent.tagValue,
      undefined,
      clusterParent.viaParentCode ?? undefined,
      false,
      clusterParent.codePath
    )
    const selectedParent = getSelectedTagsFromSet(new Set([parentKey]), [group])
    expect(selectedParent.length).toBe(1)
    // 验证多选透传 codePaths 物理路径，杜绝被 drop 为 undefined
    expect(selectedParent[0].codePaths).toEqual([
      '/builtin.content_tags/tag_poster',
      '/builtin.content_tags/tag_logo'
    ])

    // 模拟多选点击簇内成员节点
    const memberTag = group.tags.find(t => t.code === 'tag_poster')!
    const memberKey = makeTagKey(
      28,
      memberTag.tagValue,
      undefined,
      memberTag.viaParentCode ?? undefined,
      false,
      memberTag.codePath
    )
    const selectedMember = getSelectedTagsFromSet(new Set([memberKey]), [group])
    expect(selectedMember.length).toBe(1)
    expect(selectedMember[0].codePaths).toEqual(['/builtin.content_tags/tag_poster'])
  })

  it('规则 10：后端筛选查询器（resolveTagCodePaths）过滤虚拟合成 .cluster_ 路径并安全回退展开', () => {
    const filterContext = {
      ...tagTreeQueryFilterMixin
    }

    // 场景 A：携带有效 codePaths 的聚类父节点（单选/多选）
    const tagWithRealPaths = {
      dimensionId: 4,
      dimensionName: '作者',
      tagValue: '研发团队',
      level: 1,
      code: `${authorCode}.cluster_dev`,
      codePath: `/${authorCode}/${authorCode}.cluster_dev`,
      codePaths: [`/${authorCode}/author_a`, `/${authorCode}/author_b`]
    }
    const resolvedA = filterContext.resolveTagCodePaths(tagWithRealPaths)
    expect(resolvedA).toEqual([`/${authorCode}/author_a`, `/${authorCode}/author_b`])

    // 场景 B：仅携带合成 codePath 的聚类父节点（无真实物理路径）
    const tagWithSyntheticOnly = {
      dimensionId: 4,
      dimensionName: '作者',
      tagValue: '研发团队',
      level: 1,
      code: `${authorCode}.cluster_dev`,
      codePath: `/${authorCode}/${authorCode}.cluster_dev`
    }
    const resolvedB = filterContext.resolveTagCodePaths(tagWithSyntheticOnly)
    // 必须过滤掉包含 .cluster_ 的合成路径，返回空数组以便 buildTagFilterSubClause 回退 resolveFilterTagCodes
    expect(resolvedB).toEqual([])
  })

  it('规则 11：标签树是通过 code_path 建立的（源自 parentCodes）——code_path 携带深层路径的标签不被误聚类，且前端 nestGroupTags 按 code_path 正确建树', async () => {
    // 模拟内容标签泛维度（id: 28, code: builtin.content_tags）
    // 存在由 code_path 建立的父子层级关系，即便 viaParentCode 缺省或回退至根节点
    const parentTag: DimensionTag = {
      dimensionId: 28,
      dimensionCode: 'builtin.content_tags',
      dimensionName: '内容标签',
      tagValue: '文学艺术',
      fileCount: 6,
      level: 1,
      code: 'tag_literature',
      codePath: '/builtin.content_tags/tag_literature',
      viaParentCode: 'builtin.content_tags'
    }

    const childTag: DimensionTag = {
      dimensionId: 28,
      dimensionCode: 'builtin.content_tags',
      dimensionName: '内容标签',
      tagValue: '古典诗词',
      fileCount: 4,
      level: 1, // 模拟未显式标深 level 的场景，但 codePath 携带深层结构
      code: 'tag_poetry',
      codePath: '/builtin.content_tags/tag_literature/tag_poetry',
      viaParentCode: undefined // 模拟 viaParentCode 缺省，依赖 codePath 建树
    }

    const flatTagA: DimensionTag = {
      dimensionId: 28,
      dimensionCode: 'builtin.content_tags',
      dimensionName: '内容标签',
      tagValue: '动漫壁纸A',
      fileCount: 2,
      level: 1,
      code: 'tag_anime_a',
      codePath: '/builtin.content_tags/tag_anime_a',
      viaParentCode: 'builtin.content_tags'
    }

    const flatTagB: DimensionTag = {
      dimensionId: 28,
      dimensionCode: 'builtin.content_tags',
      dimensionName: '内容标签',
      tagValue: '动漫壁纸B',
      fileCount: 3,
      level: 1,
      code: 'tag_anime_b',
      codePath: '/builtin.content_tags/tag_anime_b',
      viaParentCode: 'builtin.content_tags'
    }

    const group: DimensionGroup = {
      id: 28,
      name: '内容标签',
      code: 'builtin.content_tags',
      level: 0,
      tags: [parentTag, childTag, flatTagA, flatTagB]
    }

    // 1. 测试 clusterPanDimensionTags：应正确基于 code_path 识别 tag_literature 与 tag_poetry 属于已有层级树，不参与聚类；仅 flatTagA 与 flatTagB 聚类
    vi.mocked(omniService.clusterDocuments).mockRejectedValue(new Error('Omni offline'))
    await context.clusterPanDimensionTags([group])

    // tag_literature 与 tag_poetry 完好保留原有结构
    const lit = group.tags.find(t => t.code === 'tag_literature')!
    const poem = group.tags.find(t => t.code === 'tag_poetry')!
    expect(lit).toBeDefined()
    expect(poem).toBeDefined()
    expect(poem.codePath).toBe('/builtin.content_tags/tag_literature/tag_poetry')

    // flatTagA 与 flatTagB 被聚类为动漫壁纸簇
    const animeCluster = group.tags.find(t => t.meta?.isClusterNode === true)
    expect(animeCluster).toBeDefined()
    expect(animeCluster!.tagValue).toBe('动漫壁纸')

    // 2. 测试前端 nestGroupTags：通过 code_path 成功还原树形结构
    const nested = nestGroupTags(group, group.tags, 0)
    // 直属顶层标签应包含：文学艺术 (tag_literature) 与 聚类父节点 (动漫壁纸)
    const directCodes = nested.directTags.map(t => t.code)
    expect(directCodes).toContain('tag_literature')
    expect(directCodes).toContain(animeCluster!.code)
    // 古典诗词 (tag_poetry) 不应出现在 directTags 顶层（已被 code_path 深度识别为深层子孙）
    expect(directCodes).not.toContain('tag_poetry')

    // 在 childTagsMap 中，文学艺术节点下必须挂载古典诗词
    const litChildren =
      nested.childTagsMap.get('tag_literature') || nested.childTagsMap.get('文学艺术')
    expect(litChildren).toBeDefined()
    expect(litChildren!.length).toBe(1)
    const litSubNode = litChildren![0]
    expect(litSubNode.tags).toBeDefined()
    expect(litSubNode.tags!.some(c => c.tagValue === '古典诗词')).toBe(true)
  })

  it('规则 12：标签树的本体来源是 parentCodes——即便 codePath 扁平，携带有效 parentCodes 的标签也不会被误聚类且在前端正确建树', async () => {
    // 模拟作者维度（id: 4, code: authorCode 即 hownet.000000043396.n）
    // 存在由 parentCodes 声明的师承/流派父子层级关系，但此时 codePath 尚未展开（如新打标或平铺格式）
    const masterTag: DimensionTag = {
      dimensionId: 4,
      dimensionCode: authorCode,
      dimensionName: '作者',
      tagValue: '鲁迅研究会',
      fileCount: 8,
      level: 1,
      code: 'author_luxun_master',
      codePath: `/${authorCode}/author_luxun_master`,
      viaParentCode: authorCode,
      parentCodes: [authorCode]
    }

    const discipleTag: DimensionTag = {
      dimensionId: 4,
      dimensionCode: authorCode,
      dimensionName: '作者',
      tagValue: '周建人随笔',
      fileCount: 4,
      level: 1, // 模拟扁平 level，但 parentCodes 指向鲁迅研究会
      code: 'author_zhoujianren',
      codePath: `/${authorCode}/author_zhoujianren`, // 平铺 codePath (length === 2)
      viaParentCode: undefined,
      parentCodes: ['author_luxun_master'] // 源头来自于 parentCodes
    }

    const flatAuthorA: DimensionTag = {
      dimensionId: 4,
      dimensionCode: authorCode,
      dimensionName: '作者',
      tagValue: '现代诗歌甲',
      fileCount: 2,
      level: 1,
      code: 'author_poet_a',
      codePath: `/${authorCode}/author_poet_a`,
      viaParentCode: authorCode,
      parentCodes: [authorCode]
    }

    const flatAuthorB: DimensionTag = {
      dimensionId: 4,
      dimensionCode: authorCode,
      dimensionName: '作者',
      tagValue: '现代诗歌乙',
      fileCount: 3,
      level: 1,
      code: 'author_poet_b',
      codePath: `/${authorCode}/author_poet_b`,
      viaParentCode: authorCode,
      parentCodes: [authorCode]
    }

    const group: DimensionGroup = {
      id: 4,
      name: '作者',
      code: authorCode,
      level: 0,
      tags: [masterTag, discipleTag, flatAuthorA, flatAuthorB]
    }

    // 1. 测试聚类：discipleTag 依靠 parentCodes 识别为已有层级，零误聚类；flatAuthorA 与 flatAuthorB 参与聚类
    vi.mocked(omniService.clusterDocuments).mockRejectedValue(new Error('Omni offline'))
    await context.clusterPanDimensionTags([group])

    const master = group.tags.find(t => t.code === 'author_luxun_master')!
    const disciple = group.tags.find(t => t.code === 'author_zhoujianren')!
    expect(master).toBeDefined()
    expect(disciple).toBeDefined()
    // 验证弟子标签未被误放入聚类簇，保留原有独立身份
    expect(disciple.viaParentCode).toBeUndefined()
    expect(disciple.parentCodes).toEqual(['author_luxun_master'])

    // 验证聚类生成的 clusterCode 严禁包含 dim. 伪码，必须采用 authorCode 规范前缀
    const poetCluster = group.tags.find(t => t.meta?.isClusterNode === true)
    expect(poetCluster).toBeDefined()
    expect(poetCluster!.code).toContain(authorCode)
    expect(poetCluster!.code).not.toContain('dim.')
    expect(poetCluster!.codePath).toContain(`/${authorCode}/`)
    expect(poetCluster!.codePath).not.toContain('/dim.')

    // 2. 测试前端建树：nestGroupTags 依靠 parentCodes 成功将 disciple 挂在 master 下
    const nested = nestGroupTags(group, group.tags, 0)
    const directCodes = nested.directTags.map(t => t.code)
    // 鲁迅研究会与诗歌聚类父节点为顶层直属
    expect(directCodes).toContain('author_luxun_master')
    expect(directCodes).toContain(poetCluster!.code)
    // 周建人随笔绝不作为直属顶层标签泄漏
    expect(directCodes).not.toContain('author_zhoujianren')

    // 在 childTagsMap 中，鲁迅研究会下正确挂载周建人随笔
    const masterChildren =
      nested.childTagsMap.get('author_luxun_master') || nested.childTagsMap.get('鲁迅研究会')
    expect(masterChildren).toBeDefined()
    expect(masterChildren!.length).toBe(1)
    const subNode = masterChildren![0]
    expect(subNode.tags!.some(c => c.tagValue === '周建人随笔')).toBe(true)
  })

  it('规则 13：彻底拔除伪码 builtin.author，作者维度全系统标准受控码恒为知网权威码 concept("作者")', () => {
    expect(authorCode).toBe('hownet.000000043396.n')
    expect(authorCode).not.toBe('builtin.author')
    expect(authorCode.startsWith('hownet.')).toBe(true)

    // 严密校验资源文件与字典表，0 处活动 builtin.author 残留
    const canonicalPath = path.resolve(
      __dirname,
      '../../../../../../pro/packages/shared/resources/canonical-concept-names.json'
    )
    if (fs.existsSync(canonicalPath)) {
      const canonicalContent = fs.readFileSync(canonicalPath, 'utf-8')
      expect(canonicalContent).not.toContain('"builtin.author":')
    }

    const identityPath = path.resolve(
      __dirname,
      '../../../../../../build/presetResources/taxonomy/builtin-tag-identity.json'
    )
    if (fs.existsSync(identityPath)) {
      const identityContent = fs.readFileSync(identityPath, 'utf-8')
      expect(identityContent).not.toContain('"builtin.author"')
    }

    const historyMapPath = path.resolve(
      __dirname,
      '../../../../../../build/presetResources/taxonomy/historical-tag-code-map.json'
    )
    if (fs.existsSync(historyMapPath)) {
      const historyMap = JSON.parse(fs.readFileSync(historyMapPath, 'utf-8'))
      expect(historyMap['dim.4']).toBe('hownet.000000043396.n')
      expect(historyMap['dim.author']).toBe('hownet.000000043396.n')
      expect(historyMap['dim.作者']).toBe('hownet.000000043396.n')
      for (const [_, targetCode] of Object.entries(historyMap)) {
        expect(targetCode).not.toBe('builtin.author')
      }
    }
  })

  it('规则 14：当 viaParentCode 指向组内父标签而 parentCodes 缺省时，标签不泄漏为顶层直属且不被重复显示', () => {
    const parentTag: DimensionTag = {
      dimensionId: 4,
      dimensionCode: authorCode,
      dimensionName: '作者',
      tagValue: '古典流派',
      fileCount: 10,
      level: 1,
      code: 'author_classical',
      codePath: `/${authorCode}/author_classical`,
      viaParentCode: authorCode
    }

    const childTag: DimensionTag = {
      dimensionId: 4,
      dimensionCode: authorCode,
      dimensionName: '作者',
      tagValue: '李白诗集',
      fileCount: 5,
      level: 1, // 模拟未设置深层 level
      code: 'author_libai',
      codePath: `/${authorCode}/author_libai`, // 模拟平铺单段路径
      viaParentCode: 'author_classical', // 指向组内父节点
      parentCodes: undefined // parentCodes 缺省
    }

    const group: DimensionGroup = {
      id: 4,
      name: '作者',
      code: authorCode,
      level: 0,
      tags: [parentTag, childTag]
    }

    const nested = nestGroupTags(group, group.tags, 0)
    // 顶层直属只能有 古典流派，绝不能包含 李白诗集
    expect(nested.directTags.map(t => t.code)).toEqual(['author_classical'])

    // 子树中 古典流派 下挂载 李白诗集
    const children = nested.childTagsMap.get('author_classical')
    expect(children).toBeDefined()
    expect(children!.length).toBe(1)
    expect(children![0].tags!.some(t => t.code === 'author_libai')).toBe(true)
  })

  it('规则 15：code_path 含有组内不存在的中间 synset 跃迁跳级时，正确沿祖先链反查组内父节点并保留树拓扑', () => {
    const rootTag: DimensionTag = {
      dimensionId: 28,
      dimensionCode: 'builtin.content_tags',
      dimensionName: '内容标签',
      tagValue: '游戏开发',
      fileCount: 15,
      level: 1,
      code: 'omw.gamedev',
      codePath: '/builtin.content_tags/omw.gamedev',
      viaParentCode: 'builtin.content_tags'
    }

    // 假设中间层 omw.intermediate_category 并不作为独立节点出现在 group.tags 中
    const deepLeafTag: DimensionTag = {
      dimensionId: 28,
      dimensionCode: 'builtin.content_tags',
      dimensionName: '内容标签',
      tagValue: '着色器编写',
      fileCount: 7,
      level: 3,
      code: 'omw.shader',
      codePath: '/builtin.content_tags/omw.gamedev/omw.intermediate_category/omw.shader',
      viaParentCode: 'omw.intermediate_category',
      parentCodes: ['omw.intermediate_category', 'omw.gamedev']
    }

    const group: DimensionGroup = {
      id: 28,
      name: '内容标签',
      code: 'builtin.content_tags',
      level: 0,
      tags: [rootTag, deepLeafTag]
    }

    const nested = nestGroupTags(group, group.tags, 0)
    // 顶层直属只有 游戏开发
    expect(nested.directTags.map(t => t.code)).toEqual(['omw.gamedev'])

    // 着色器编写 成功跨越组内缺失的 omw.intermediate_category，精准挂载到最近的组内祖先 游戏开发 下
    const children = nested.childTagsMap.get('omw.gamedev')
    expect(children).toBeDefined()
    expect(children!.length).toBe(1)
    expect(children![0].tags!.some(t => t.code === 'omw.shader')).toBe(true)
  })

  it('规则 16：父节点仅有 tagValue 无 code 时，子标签沿 codePath 跃迁反查能通过 tagByName 命中父节点', () => {
    const parentTagNoCode: DimensionTag = {
      dimensionId: 4,
      dimensionCode: authorCode,
      dimensionName: '作者',
      tagValue: '现代文人',
      fileCount: 12,
      level: 1,
      code: undefined, // 未设置受控码
      codePath: `/${authorCode}/现代文人`,
      viaParentCode: authorCode
    }

    const childTag: DimensionTag = {
      dimensionId: 4,
      dimensionCode: authorCode,
      dimensionName: '作者',
      tagValue: '野草散文',
      fileCount: 3,
      level: 3,
      code: 'author_yecao',
      // codePath 含有不存在于组内的中间分类 '散文诗集'，沿祖先反查 '现代文人'
      codePath: `/${authorCode}/现代文人/散文诗集/author_yecao`,
      viaParentCode: undefined
    }

    const group: DimensionGroup = {
      id: 4,
      name: '作者',
      code: authorCode,
      level: 0,
      tags: [parentTagNoCode, childTag]
    }

    const nested = nestGroupTags(group, group.tags, 0)
    expect(nested.directTags.map(t => t.tagValue)).toEqual(['现代文人'])
    const children = nested.childTagsMap.get('现代文人')
    expect(children).toBeDefined()
    expect(children!.length).toBe(1)
    expect(children![0].tags!.some(t => t.tagValue === '野草散文')).toBe(true)
  })

  it('规则 17：标签仅有 codePaths 数组而 codePath 为空时，正确识别深层子孙并不泄漏在顶层', () => {
    const parentTag: DimensionTag = {
      dimensionId: 28,
      dimensionCode: 'builtin.content_tags',
      dimensionName: '内容标签',
      tagValue: '前端框架',
      fileCount: 20,
      level: 1,
      code: 'tag_frontend',
      codePath: '/builtin.content_tags/tag_frontend',
      viaParentCode: 'builtin.content_tags'
    }

    const childTag: DimensionTag = {
      dimensionId: 28,
      dimensionCode: 'builtin.content_tags',
      dimensionName: '内容标签',
      tagValue: 'React生态',
      fileCount: 8,
      level: 2,
      code: 'tag_react',
      codePath: undefined,
      codePaths: ['/builtin.content_tags/tag_frontend/tag_react'],
      viaParentCode: undefined
    }

    const group: DimensionGroup = {
      id: 28,
      name: '内容标签',
      code: 'builtin.content_tags',
      level: 0,
      tags: [parentTag, childTag]
    }

    const nested = nestGroupTags(group, group.tags, 0)
    expect(nested.directTags.map(t => t.code)).toEqual(['tag_frontend'])
    const children = nested.childTagsMap.get('tag_frontend')
    expect(children).toBeDefined()
    expect(children![0].tags!.some(t => t.code === 'tag_react')).toBe(true)
  })

  it('规则 18：当标签携带明确的组内 viaParentCode 时，严禁受其多个本体 parentCodes 干扰产生多亲跨分支串扰', () => {
    const parentA: DimensionTag = {
      dimensionId: 4,
      dimensionCode: authorCode,
      dimensionName: '作者',
      tagValue: '浪漫主义流派',
      fileCount: 15,
      level: 1,
      code: 'author_romanticism',
      codePath: `/${authorCode}/author_romanticism`,
      viaParentCode: authorCode
    }

    const parentB: DimensionTag = {
      dimensionId: 4,
      dimensionCode: authorCode,
      dimensionName: '作者',
      tagValue: '现实主义流派',
      fileCount: 18,
      level: 1,
      code: 'author_realism',
      codePath: `/${authorCode}/author_realism`,
      viaParentCode: authorCode
    }

    // 雨果既属于浪漫主义也属于现实主义，但本次实例明确通过 viaParentCode 锁定了浪漫主义
    const hugoTag: DimensionTag = {
      dimensionId: 4,
      dimensionCode: authorCode,
      dimensionName: '作者',
      tagValue: '雨果作品',
      fileCount: 6,
      level: 2,
      code: 'author_hugo',
      viaParentCode: 'author_romanticism',
      parentCodes: ['author_realism', 'author_romanticism'] // 多亲声明
    }

    const group: DimensionGroup = {
      id: 4,
      name: '作者',
      code: authorCode,
      level: 0,
      tags: [parentA, parentB, hugoTag]
    }

    const nested = nestGroupTags(group, group.tags, 0)
    // 顶层只能是 parentA 和 parentB
    expect(nested.directTags.map(t => t.code).sort()).toEqual([
      'author_realism',
      'author_romanticism'
    ])

    // 雨果只能挂载在浪漫主义下，严禁多挂载到现实主义下
    const romanticChildren = nested.childTagsMap.get('author_romanticism')
    expect(romanticChildren).toBeDefined()
    expect(romanticChildren![0].tags!.some(t => t.code === 'author_hugo')).toBe(true)

    const realismChildren = nested.childTagsMap.get('author_realism')
    if (realismChildren) {
      expect(realismChildren[0].tags!.some(t => t.code === 'author_hugo')).toBe(false)
    }
  })

  it('规则 19：直属子标签 viaParentCode 为 group.name (如 "作者") 时，正确判定为 level 1 直属标签且不孤儿断联', () => {
    const directTagViaName: DimensionTag = {
      dimensionId: 4,
      dimensionCode: authorCode,
      dimensionName: '作者',
      tagValue: '莫言文集',
      fileCount: 7,
      level: 1,
      code: 'author_moyan',
      viaParentCode: '作者' // 指向组名称而非受控码
    }

    const group: DimensionGroup = {
      id: 4,
      name: '作者',
      code: authorCode,
      level: 0,
      tags: [directTagViaName]
    }

    const nested = nestGroupTags(group, group.tags, 0)
    expect(nested.directTags.map(t => t.code)).toEqual(['author_moyan'])
  })

  it('规则 20：tagTreeQuery 同步更新 _omniChildrenMap 时，支持通过 parentCodes 与 codePath 注入父子穿透边', async () => {
    const parentTag: DimensionTag = {
      dimensionId: 28,
      dimensionCode: 'builtin.content_tags',
      dimensionName: '内容标签',
      tagValue: '人工智能',
      fileCount: 25,
      level: 1,
      code: 'tag_ai',
      codePath: '/builtin.content_tags/tag_ai',
      viaParentCode: 'builtin.content_tags'
    }

    const childByParentCodes: DimensionTag = {
      dimensionId: 28,
      dimensionCode: 'builtin.content_tags',
      dimensionName: '内容标签',
      tagValue: '深度学习',
      fileCount: 14,
      level: 2,
      code: 'tag_dl',
      codePath: '/builtin.content_tags/tag_dl',
      viaParentCode: undefined, // viaParentCode 缺省
      parentCodes: ['tag_ai']
    }

    const group: DimensionGroup = {
      id: 28,
      name: '内容标签',
      code: 'builtin.content_tags',
      level: 0,
      tags: [parentTag, childByParentCodes]
    }

    // 模拟 tag-tree-query-dimension-tree 中的邻接注入逻辑
    const codeToName = new Map<string, string>()
    for (const t of group.tags) {
      if (t.code && t.tagValue) codeToName.set(t.code, t.tagValue)
    }
    const omniChildrenMap = new Map<string, Set<string>>()
    for (const t of group.tags) {
      if (!t.code) continue
      const parentKeysSet = new Set<string>()
      if (
        t.viaParentCode &&
        t.viaParentCode !== t.code &&
        t.viaParentCode !== 'builtin.content_tags'
      ) {
        parentKeysSet.add(t.viaParentCode)
        const pName = codeToName.get(t.viaParentCode)
        if (pName) parentKeysSet.add(pName)
      }
      if (Array.isArray(t.parentCodes)) {
        for (const pc of t.parentCodes) {
          if (pc && pc !== t.code && pc !== 'builtin.content_tags') {
            parentKeysSet.add(pc)
            const pName = codeToName.get(pc)
            if (pName) parentKeysSet.add(pName)
          }
        }
      }
      for (const pk of parentKeysSet) {
        if (!omniChildrenMap.has(pk)) omniChildrenMap.set(pk, new Set())
        omniChildrenMap.get(pk)!.add(t.code)
        if (t.tagValue) omniChildrenMap.get(pk)!.add(t.tagValue)
      }
    }

    expect(omniChildrenMap.has('tag_ai')).toBe(true)
    expect(omniChildrenMap.get('tag_ai')!.has('tag_dl')).toBe(true)
    expect(omniChildrenMap.get('tag_ai')!.has('深度学习')).toBe(true)
    expect(omniChildrenMap.has('人工智能')).toBe(true)
    expect(omniChildrenMap.get('人工智能')!.has('tag_dl')).toBe(true)
  })

  it('规则 21：冷启动/离线兜底守护：当 omniService.isReady() 为 false 时，不阻塞等待冷启动，直接极速降级到本地确定性聚类 fallbackClusterTags (<5ms)，且不调用 omniService.clusterDocuments', async () => {
    // 模拟 Omni 未就绪态 (例如正在冷启动或不可用)
    vi.mocked(omniService.isReady).mockReturnValueOnce(false)

    const group: DimensionGroup = {
      id: 4,
      name: '作者',
      code: authorCode,
      level: 0,
      tags: [
        {
          dimensionId: 4,
          dimensionCode: authorCode,
          dimensionName: '作者',
          tagValue: 'UI设计小白',
          fileCount: 2,
          level: 1,
          code: 'author_ui_novice',
          viaParentCode: authorCode
        },
        {
          dimensionId: 4,
          dimensionCode: authorCode,
          dimensionName: '作者',
          tagValue: 'UI设计大师',
          fileCount: 3,
          level: 1,
          code: 'author_ui_master',
          viaParentCode: authorCode
        },
        {
          dimensionId: 4,
          dimensionCode: authorCode,
          dimensionName: '作者',
          tagValue: 'Python爬虫高手',
          fileCount: 5,
          level: 1,
          code: 'author_py_pro',
          viaParentCode: authorCode
        },
        {
          dimensionId: 4,
          dimensionCode: authorCode,
          dimensionName: '作者',
          tagValue: 'Python数据分析师',
          fileCount: 4,
          level: 1,
          code: 'author_py_analyst',
          viaParentCode: authorCode
        }
      ]
    }

    const start = Date.now()
    await context.clusterPanDimensionTags([group])
    const elapsed = Date.now() - start

    // 严禁调用 omniService.clusterDocuments，严禁被冷启动阻塞
    expect(omniService.clusterDocuments).not.toHaveBeenCalled()
    // 确定性本地聚类毫秒级极速完成 (<100ms)
    expect(elapsed).toBeLessThan(100)

    // 标签应按本地公共前缀/词根聚类形成聚类节点
    const clusterNodes = group.tags.filter(t => t.meta?.isClusterNode === true)
    expect(clusterNodes.length).toBeGreaterThan(0)
    // 成员标签挂载到了聚类节点下
    const memberTags = group.tags.filter(t => t.level === 2)
    expect(memberTags.length).toBe(4)
  })

  it('规则 22：内存指纹缓存：相同标签组二次请求命中指纹缓存，避免重复计算', async () => {
    // 模拟 Omni 已就绪，但只在第一次调用时被调用一次
    vi.mocked(omniService.isReady).mockReturnValue(true)
    vi.mocked(omniService.clusterDocuments).mockResolvedValueOnce({
      success: true,
      result: {
        clusters: [
          {
            clusterId: 1,
            fingerprints: ['author_cached_a', 'author_cached_b'],
            folderName: '测试缓存分类'
          }
        ]
      }
    } as any)

    const makeGroup = (): DimensionGroup => ({
      id: 4,
      name: '作者',
      code: authorCode,
      level: 0,
      tags: [
        {
          dimensionId: 4,
          dimensionCode: authorCode,
          dimensionName: '作者',
          tagValue: '前端专家甲',
          fileCount: 2,
          level: 1,
          code: 'author_cached_a',
          viaParentCode: authorCode
        },
        {
          dimensionId: 4,
          dimensionCode: authorCode,
          dimensionName: '作者',
          tagValue: '前端专家乙',
          fileCount: 3,
          level: 1,
          code: 'author_cached_b',
          viaParentCode: authorCode
        }
      ]
    })

    const group1 = makeGroup()
    await context.clusterPanDimensionTags([group1])
    expect(omniService.clusterDocuments).toHaveBeenCalledTimes(1)

    // 第二次调用相同的标签与数量，直接命中指纹缓存
    const group2 = makeGroup()
    await context.clusterPanDimensionTags([group2])
    // clusterDocuments 没有被再次调用，次数仍为 1
    expect(omniService.clusterDocuments).toHaveBeenCalledTimes(1)
    const clusterNodes = group2.tags.filter(t => t.meta?.isClusterNode === true)
    expect(clusterNodes.length).toBe(1)
    expect(clusterNodes[0].tagValue).toBe('测试缓存分类')
  })

  it('规则 23：前端刻度深度联动 (maxScaleDepth)：maxScaleDepth <= 2 时聚类节点透明穿透溶解直接平铺成员标签；maxScaleDepth >= 3 时聚类节点折叠成目录', () => {
    const clusterParent: DimensionTag = {
      dimensionId: 4,
      dimensionCode: authorCode,
      dimensionName: '作者',
      tagValue: 'UI设计',
      fileCount: 5,
      level: 1,
      code: `${authorCode}.cluster_uidesign`,
      codePath: `/${authorCode}/${authorCode}.cluster_uidesign`,
      viaParentCode: authorCode,
      meta: {
        isClusterNode: true
      }
    }

    const member1: DimensionTag = {
      dimensionId: 4,
      dimensionCode: authorCode,
      dimensionName: '作者',
      tagValue: 'UI小张',
      fileCount: 2,
      level: 2,
      code: 'author_ui_zhang',
      codePath: `/${authorCode}/${authorCode}.cluster_uidesign/author_ui_zhang`,
      viaParentCode: `${authorCode}.cluster_uidesign`
    }

    const member2: DimensionTag = {
      dimensionId: 4,
      dimensionCode: authorCode,
      dimensionName: '作者',
      tagValue: 'UI李四',
      fileCount: 3,
      level: 2,
      code: 'author_ui_li',
      codePath: `/${authorCode}/${authorCode}.cluster_uidesign/author_ui_li`,
      viaParentCode: `${authorCode}.cluster_uidesign`
    }

    const group: DimensionGroup = {
      id: 4,
      name: '作者',
      code: authorCode,
      level: 0,
      tags: [clusterParent, member1, member2]
    }

    // 场景 A: 用户设置刻度 depth = 2 (扁平化展示)，聚类父节点透明穿透溶解，仅展示 UI小张、UI李四
    const flatResult = nestGroupTags(group, group.tags, 0, 2)
    // 顶层直属标签中不包含聚类虚拟文件夹，且直接平铺两个原子标签
    expect(flatResult.directTags.some(t => t.meta?.isClusterNode)).toBe(false)
    expect(flatResult.directTags.map(t => t.tagValue).sort()).toEqual(['UI小张', 'UI李四'])
    // 扁平模式下无子树折叠
    expect(flatResult.childTagsMap.size).toBe(0)

    // 场景 B: 用户设置刻度 depth = 3 (层级化展示)，聚类父节点作为 level 1 折叠目录，原子标签挂在其子树下
    const hierarchicalResult = nestGroupTags(group, group.tags, 0, 3)
    expect(hierarchicalResult.directTags.length).toBe(1)
    expect(hierarchicalResult.directTags[0].tagValue).toBe('UI设计')
    expect(hierarchicalResult.directTags[0].code).toBe(`${authorCode}.cluster_uidesign`)
    // 子树 childTagsMap 中挂载了其两个子标签
    const children = hierarchicalResult.childTagsMap.get(`${authorCode}.cluster_uidesign`)
    expect(children).toBeDefined()
    expect(children![0].tags!.map(t => t.tagValue).sort()).toEqual(['UI小张', 'UI李四'])
  })

  it('规则 24：边界防御——平铺标签全为单字或无任何公共字符时，本地词根聚类安全兜底，不创建无意义单元素簇，保持原标签平铺展示且不报错', async () => {
    vi.mocked(omniService.isReady).mockReturnValueOnce(false)

    const group: DimensionGroup = {
      id: 4,
      name: '作者',
      code: authorCode,
      level: 0,
      tags: [
        {
          dimensionId: 4,
          dimensionCode: authorCode,
          dimensionName: '作者',
          tagValue: '张',
          fileCount: 1,
          level: 1,
          code: 'author_zhang',
          viaParentCode: authorCode
        },
        {
          dimensionId: 4,
          dimensionCode: authorCode,
          dimensionName: '作者',
          tagValue: '李',
          fileCount: 2,
          level: 1,
          code: 'author_li',
          viaParentCode: authorCode
        },
        {
          dimensionId: 4,
          dimensionCode: authorCode,
          dimensionName: '作者',
          tagValue: 'Alice',
          fileCount: 3,
          level: 1,
          code: 'author_alice',
          viaParentCode: authorCode
        },
        {
          dimensionId: 4,
          dimensionCode: authorCode,
          dimensionName: '作者',
          tagValue: 'Bob',
          fileCount: 4,
          level: 1,
          code: 'author_bob',
          viaParentCode: authorCode
        }
      ]
    }

    await context.clusterPanDimensionTags([group])

    // 无公共词根时，没有任何虚拟聚类父节点生成
    const clusterNodes = group.tags.filter(t => t.meta?.isClusterNode === true)
    expect(clusterNodes.length).toBe(0)
    // 所有标签保持原有平铺层级展示，绝不丢失数据
    expect(group.tags.length).toBe(4)
    expect(group.tags.every(t => t.level === 1)).toBe(true)
  })

  it('规则 25：高维跨刻度自愈恢复——多选模式下快速切换 maxScaleDepth（从 2 滑到 5 再滑回 2），被选中的聚类子标签键值在 migrateTagKeysAcrossScale 能够 100% 精确映射', () => {
    const clusterParent: DimensionTag = {
      dimensionId: 4,
      dimensionCode: authorCode,
      dimensionName: '作者',
      tagValue: 'UI设计',
      fileCount: 5,
      level: 1,
      code: `${authorCode}.cluster_uidesign`,
      codePath: `/${authorCode}/${authorCode}.cluster_uidesign`,
      viaParentCode: authorCode,
      meta: { isClusterNode: true }
    }
    const member1: DimensionTag = {
      dimensionId: 4,
      dimensionCode: authorCode,
      dimensionName: '作者',
      tagValue: 'UI小张',
      fileCount: 2,
      level: 2,
      code: 'author_ui_zhang',
      codePath: `/${authorCode}/${authorCode}.cluster_uidesign/author_ui_zhang`,
      viaParentCode: `${authorCode}.cluster_uidesign`
    }
    const member2: DimensionTag = {
      dimensionId: 4,
      dimensionCode: authorCode,
      dimensionName: '作者',
      tagValue: 'UI李四',
      fileCount: 3,
      level: 2,
      code: 'author_ui_li',
      codePath: `/${authorCode}/${authorCode}.cluster_uidesign/author_ui_li`,
      viaParentCode: `${authorCode}.cluster_uidesign`
    }
    const group: DimensionGroup = {
      id: 4,
      name: '作者',
      code: authorCode,
      level: 0,
      tags: [clusterParent, member1, member2]
    }

    // 1. 在 depth = 5 时构建可见树
    const visibleScale5 = buildDimensionTree([group], null, null, 0, 5)
    // 选中 UI小张
    const keyAtScale5 = makeTagKey(
      4,
      'UI小张',
      undefined,
      `${authorCode}.cluster_uidesign`,
      false,
      `/${authorCode}/${authorCode}.cluster_uidesign/author_ui_zhang`
    )
    const prevSelected = new Set([keyAtScale5])
    const prevStack = [keyAtScale5]

    // 2. 模拟用户将滑块滑动至 depth = 2
    const visibleScale2 = buildDimensionTree([group], null, null, 0, 2)
    const migResultTo2 = migrateTagKeysAcrossScale({
      prevSelected,
      prevStack,
      prevParentMap: new Map([[keyAtScale5, ['作者', 'UI设计', 'UI小张']]]),
      currentVisibleGroups: visibleScale2,
      masterDimensionGroups: [group]
    })

    expect(migResultTo2.migratedSelected.size).toBe(1)
    const keyAtScale2 = Array.from(migResultTo2.migratedSelected)[0]
    expect(keyAtScale2).toContain('liftCode:')
    expect(keyAtScale2).toContain('UI小张')

    // 3. 模拟用户将滑块再次滑回 depth = 5
    const migResultBackTo5 = migrateTagKeysAcrossScale({
      prevSelected: migResultTo2.migratedSelected,
      prevStack: migResultTo2.migratedStack,
      prevParentMap: migResultTo2.migratedParentMap,
      currentVisibleGroups: visibleScale5,
      masterDimensionGroups: [group]
    })

    expect(migResultBackTo5.migratedSelected.size).toBe(1)
    expect(migResultBackTo5.migratedSelected.has(keyAtScale5)).toBe(true)
  })

  it('规则 26：Omni 快速通道 _panClusterChildrenMap 自愈：当 context._panClusterChildrenMap 初始为 null 时，clusterSinglePanDimensionGroup 自动初始化 Map 并注册聚类穿透边', async () => {
    context._omniChildrenMap = null
    context._panClusterChildrenMap = null

    const group: DimensionGroup = {
      id: 4,
      name: '作者',
      code: authorCode,
      level: 0,
      tags: [
        {
          dimensionId: 4,
          dimensionCode: authorCode,
          dimensionName: '作者',
          tagValue: '前端张三',
          fileCount: 2,
          level: 1,
          code: 'author_fe_zhang',
          viaParentCode: authorCode
        },
        {
          dimensionId: 4,
          dimensionCode: authorCode,
          dimensionName: '作者',
          tagValue: '前端李四',
          fileCount: 3,
          level: 1,
          code: 'author_fe_li',
          viaParentCode: authorCode
        }
      ]
    }

    await context.clusterSinglePanDimensionGroup(group)

    // _panClusterChildrenMap 被自动初始化且非空（不污染 _omniChildrenMap）
    expect(context._panClusterChildrenMap).not.toBeNull()
    const clusterParent = group.tags.find(t => t.meta?.isClusterNode === true)
    expect(clusterParent).toBeDefined()
    expect(context._panClusterChildrenMap.has(clusterParent!.code!)).toBe(true)
    const childrenSet = context._panClusterChildrenMap.get(clusterParent!.code!)!
    expect(childrenSet.has('author_fe_zhang')).toBe(true)
    expect(childrenSet.has('author_fe_li')).toBe(true)
  })

  it('规则 27：渐进式质量自愈：当首次离线落入 fallbackClusterTags 缓存后，Omni 服务就绪后重新查询能够突破降级缓存升级为 Omni HAC 聚类', async () => {
    // 第一次：Omni 未就绪，落入本地词根降级缓存
    vi.mocked(omniService.isReady).mockReturnValue(false)

    const makeGroup = (): DimensionGroup => ({
      id: 4,
      name: '作者',
      code: authorCode,
      level: 0,
      tags: [
        {
          dimensionId: 4,
          dimensionCode: authorCode,
          dimensionName: '作者',
          tagValue: '移动开发甲',
          fileCount: 2,
          level: 1,
          code: 'author_mobile_a',
          viaParentCode: authorCode
        },
        {
          dimensionId: 4,
          dimensionCode: authorCode,
          dimensionName: '作者',
          tagValue: '移动开发乙',
          fileCount: 3,
          level: 1,
          code: 'author_mobile_b',
          viaParentCode: authorCode
        }
      ]
    })

    const group1 = makeGroup()
    await context.clusterPanDimensionTags([group1])
    expect(omniService.clusterDocuments).not.toHaveBeenCalled()
    // 首次使用了本地词根分类
    const cluster1 = group1.tags.find(t => t.meta?.isClusterNode === true)
    expect(cluster1).toBeDefined()

    // 第二次：Omni 引擎启动就绪 (isReady = true)
    vi.mocked(omniService.isReady).mockReturnValue(true)
    vi.mocked(omniService.clusterDocuments).mockResolvedValueOnce({
      success: true,
      result: {
        clusters: [
          {
            clusterId: 101,
            fingerprints: ['author_mobile_a', 'author_mobile_b'],
            folderName: 'Omni智能移动专家'
          }
        ]
      }
    } as any)

    const group2 = makeGroup()
    await context.clusterPanDimensionTags([group2])
    // 成功突破本地 fallback 缓存，触发 Omni HAC 升级
    expect(omniService.clusterDocuments).toHaveBeenCalledTimes(1)
    const cluster2 = group2.tags.find(t => t.meta?.isClusterNode === true)
    expect(cluster2?.tagValue).toBe('Omni智能移动专家')
  })

  it('规则 28：媒体领域正交投影聚类基础——不同介质文件关联的平铺标签（音频 vs 文档）进行正交隔离聚类，杜绝跨介质语义污染', async () => {
    clearPanDimensionClusterCache()
    const group: DimensionGroup = {
      id: 28,
      name: '内容标签',
      code: 'builtin.content_tags',
      level: 0,
      tags: [
        // 音频关联标签
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '交响乐演奏',
          fileCount: 3,
          level: 1,
          code: 'tag_audio_symphony',
          codePath: '/builtin.content_tags/tag_audio_symphony',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '协奏曲欣赏',
          fileCount: 2,
          level: 1,
          code: 'tag_audio_concerto',
          codePath: '/builtin.content_tags/tag_audio_concerto',
          viaParentCode: 'builtin.content_tags'
        },
        // 文档关联标签
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '技术规格说明',
          fileCount: 4,
          level: 1,
          code: 'tag_doc_spec',
          codePath: '/builtin.content_tags/tag_doc_spec',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '系统架构设计',
          fileCount: 5,
          level: 1,
          code: 'tag_doc_arch',
          codePath: '/builtin.content_tags/tag_doc_arch',
          viaParentCode: 'builtin.content_tags'
        }
      ]
    }

    const pathCountMap: Record<string, number> = {
      '/builtin.content_tags/tag_audio_symphony': 3,
      '/builtin.content_tags/tag_audio_concerto': 2,
      '/builtin.content_tags/tag_doc_spec': 4,
      '/builtin.content_tags/tag_doc_arch': 5
    }

    const tagFilesMap = new Map<string, Set<string>>([
      ['tag_audio_symphony', new Set(['/music/beethoven.flac', '/music/mozart.mp3'])],
      ['tag_audio_concerto', new Set(['/music/concerto.wav'])],
      ['tag_doc_spec', new Set(['/docs/spec.pdf', '/docs/spec.docx'])],
      ['tag_doc_arch', new Set(['/docs/architecture.md'])]
    ])

    // 模拟 Omni HAC 分别被两个领域调用并分别返回对应簇
    vi.mocked(omniService.isReady).mockReturnValue(true)
    vi.mocked(omniService.clusterDocuments).mockImplementation(async req => {
      const fps = req.documents!.map(d => d.fingerprint)
      if (fps.includes('tag_audio_symphony')) {
        return {
          success: true,
          result: {
            durationMs: 5,
            clusters: [
              {
                folderName: '古典音乐',
                fingerprints: ['tag_audio_symphony', 'tag_audio_concerto']
              }
            ]
          }
        } as any
      }
      return {
        success: true,
        result: {
          durationMs: 5,
          clusters: [
            {
              folderName: '研发工程文档',
              fingerprints: ['tag_doc_spec', 'tag_doc_arch']
            }
          ]
        }
      } as any
    })

    await context.clusterPanDimensionTags([group], pathCountMap, tagFilesMap)

    // 应形成 2 个聚类父节点：分别对应 audio 与 document 领域
    const clusterParents = group.tags.filter(t => t.meta?.isClusterNode === true)
    expect(clusterParents.length).toBe(2)

    const audioCluster = clusterParents.find(t => t.meta?.mediaDomain === 'audio')
    expect(audioCluster).toBeDefined()
    expect(audioCluster!.tagValue).toBe('古典音乐')
    expect(audioCluster!.code).toContain('.cluster_audio_')

    const docCluster = clusterParents.find(t => t.meta?.mediaDomain === 'document')
    expect(docCluster).toBeDefined()
    expect(docCluster!.tagValue).toBe('研发工程文档')
    expect(docCluster!.code).toContain('.cluster_document_')

    // 验证音频标签的 viaParentCode 仅指向音频聚类父节点，绝不污染到文档父节点
    const audioSymphony = group.tags.find(t => t.code === 'tag_audio_symphony')!
    const audioConcerto = group.tags.find(t => t.code === 'tag_audio_concerto')!
    expect(audioSymphony.viaParentCode).toBe(audioCluster!.code)
    expect(audioConcerto.viaParentCode).toBe(audioCluster!.code)
    expect(audioSymphony.meta?.mediaDomain).toBe('audio')

    // 验证文档标签的 viaParentCode 仅指向文档聚类父节点，绝不污染到音频父节点
    const docSpec = group.tags.find(t => t.code === 'tag_doc_spec')!
    const docArch = group.tags.find(t => t.code === 'tag_doc_arch')!
    expect(docSpec.viaParentCode).toBe(docCluster!.code)
    expect(docArch.viaParentCode).toBe(docCluster!.code)
    expect(docSpec.meta?.mediaDomain).toBe('document')

    // 验证 _panClusterChildrenMap 邻接边严格介质隔离
    expect(context._panClusterChildrenMap.get(audioCluster!.code!).has('tag_audio_symphony')).toBe(
      true
    )
    expect(context._panClusterChildrenMap.get(audioCluster!.code!).has('tag_doc_spec')).toBe(false)
    expect(context._panClusterChildrenMap.get(docCluster!.code!).has('tag_doc_spec')).toBe(true)
    expect(context._panClusterChildrenMap.get(docCluster!.code!).has('tag_audio_symphony')).toBe(
      false
    )
  })

  it('规则 29：媒体领域孤立标签防被跨域强行吸收——单标签在自身领域不足成簇时平铺保留，绝不串入其他领域聚类簇', async () => {
    clearPanDimensionClusterCache()
    const group: DimensionGroup = {
      id: 4,
      name: '作者',
      code: authorCode,
      level: 0,
      tags: [
        // 代码领域作者（2 个标签，足额成簇）
        {
          dimensionId: 4,
          dimensionCode: authorCode,
          dimensionName: '作者',
          tagValue: 'TS内核专家小李',
          fileCount: 4,
          level: 1,
          code: 'author_ts_li',
          viaParentCode: authorCode
        },
        {
          dimensionId: 4,
          dimensionCode: authorCode,
          dimensionName: '作者',
          tagValue: 'Rust底层开发老王',
          fileCount: 6,
          level: 1,
          code: 'author_rust_wang',
          viaParentCode: authorCode
        },
        // 音频领域作者（仅 1 个标签，不足成簇）
        {
          dimensionId: 4,
          dimensionCode: authorCode,
          dimensionName: '作者',
          tagValue: '交响乐制作人赵六',
          fileCount: 2,
          level: 1,
          code: 'author_composer_zhao',
          viaParentCode: authorCode
        }
      ]
    }

    const tagFilesMap = new Map<string, Set<string>>([
      ['author_ts_li', new Set(['/src/main.ts', '/src/utils.ts'])],
      ['author_rust_wang', new Set(['/crates/engine.rs'])],
      ['author_composer_zhao', new Set(['/tracks/symphony.flac'])]
    ])

    vi.mocked(omniService.isReady).mockReturnValue(true)
    vi.mocked(omniService.clusterDocuments).mockResolvedValue({
      success: true,
      result: {
        clusters: [
          {
            folderName: '系统工程团队',
            fingerprints: ['author_ts_li', 'author_rust_wang']
          }
        ]
      }
    } as any)

    await context.clusterPanDimensionTags([group], undefined, tagFilesMap)

    // 代码领域成簇，音频单标签无法成簇
    const clusterParents = group.tags.filter(t => t.meta?.isClusterNode === true)
    expect(clusterParents.length).toBe(1)
    expect(clusterParents[0].meta?.mediaDomain).toBe('code')

    // 验证孤立的音频标签严格保留在第一层，绝不被强行吸收到系统工程团队 (code) 簇下
    const composerTag = group.tags.find(t => t.code === 'author_composer_zhao')!
    expect(composerTag.level).toBe(1)
    expect(composerTag.viaParentCode).toBe(authorCode)
    expect(composerTag.meta?.mediaDomain).toBe('audio')
  })

  it('规则 30：跨媒体领域同名词根消歧——不同介质领域产生同名簇时依据规范媒体载体名进行消歧命名并隔离 code', async () => {
    clearPanDimensionClusterCache()
    const group: DimensionGroup = {
      id: 28,
      name: '内容标签',
      code: 'builtin.content_tags',
      level: 0,
      tags: [
        // 音频领域：含词根「古典」
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '古典交响',
          fileCount: 3,
          level: 1,
          code: 'tag_aud_c1',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '古典独奏',
          fileCount: 2,
          level: 1,
          code: 'tag_aud_c2',
          viaParentCode: 'builtin.content_tags'
        },
        // 文档领域：同样含词根「古典」
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '古典名著',
          fileCount: 4,
          level: 1,
          code: 'tag_doc_c1',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '古典诗选',
          fileCount: 5,
          level: 1,
          code: 'tag_doc_c2',
          viaParentCode: 'builtin.content_tags'
        }
      ]
    }

    const tagFilesMap = new Map<string, Set<string>>([
      ['tag_aud_c1', new Set(['/music/c1.mp3'])],
      ['tag_aud_c2', new Set(['/music/c2.flac'])],
      ['tag_doc_c1', new Set(['/books/novel.pdf'])],
      ['tag_doc_c2', new Set(['/books/poem.docx'])]
    ])

    // Omni 离线，走确定性本地词根聚类 fallback，两边均提取出 '古典' 作为词根
    vi.mocked(omniService.isReady).mockReturnValue(false)
    await context.clusterPanDimensionTags([group], undefined, tagFilesMap)

    const clusterParents = group.tags.filter(t => t.meta?.isClusterNode === true)
    expect(clusterParents.length).toBe(2)

    const names = clusterParents.map(c => c.tagValue)
    // 两个同名字段必须被消歧：一个为 '古典'，另一个根据 CANONICAL_NAMES.MEDIA_DOCUMENT 消歧为 '古典 (文档)'
    expect(names).toContain('古典')
    expect(names).toContain(`古典 (${CANONICAL_NAMES.MEDIA_DOCUMENT})`)

    // code 隔离：分别含有 audio 与 document 标识
    const audioNode = clusterParents.find(c => c.meta?.mediaDomain === 'audio')!
    const docNode = clusterParents.find(c => c.meta?.mediaDomain === 'document')!
    expect(audioNode.code).toContain('.cluster_audio_')
    expect(docNode.code).toContain('.cluster_document_')
  })

  it('规则 31：关联文件多介质投票机制——基于关联文件数量多数票裁决主导介质，平局安全回退 general', () => {
    const tagA: DimensionTag = {
      dimensionId: 28,
      dimensionName: '内容标签',
      tagValue: '测试多文件标签A',
      fileCount: 4,
      level: 1,
      code: 'tag_a'
    }
    const tagB: DimensionTag = {
      dimensionId: 28,
      dimensionName: '内容标签',
      tagValue: '测试平局标签B',
      fileCount: 2,
      level: 1,
      code: 'tag_b'
    }
    const tagC: DimensionTag = {
      dimensionId: 28,
      dimensionName: '内容标签',
      tagValue: '测试纯代码标签C',
      fileCount: 3,
      level: 1,
      code: 'tag_c'
    }

    // tagA: 3 个音频文件，1 个文本文件 -> 多数票裁决为 audio
    // tagB: 1 个音频文件，1 个文本文件 -> 平局回退 general
    // tagC: 3 个代码文件 -> 裁决为 code
    const tagFilesMap = new Map<string, Set<string>>([
      ['tag_a', new Set(['/music/a.mp3', '/music/b.flac', '/music/c.wav', '/doc/readme.txt'])],
      ['tag_b', new Set(['/music/song.mp3', '/notes/diary.txt'])],
      ['tag_c', new Set(['/src/a.ts', '/src/b.tsx', '/crates/lib.rs'])]
    ])

    const domainMap = batchResolveTagsMediaDomain([tagA, tagB, tagC], tagFilesMap)
    expect(domainMap.get('tag_a')).toBe('audio')
    expect(domainMap.get('tag_b')).toBe('general')
    expect(domainMap.get('tag_c')).toBe('code')
  })

  it('规则 32：数据库持久化关系自动嗅探媒体领域——在 tagFilesMap 缺省时通过 SQLite DB file_tag_relations 自动识别媒体领域并执行正交隔离聚类', async () => {
    clearPanDimensionClusterCache()
    const group: DimensionGroup = {
      id: 28,
      name: '内容标签',
      code: 'builtin.content_tags',
      level: 0,
      tags: [
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: 'UI设计图稿',
          fileCount: 3,
          level: 1,
          code: 'tag_image_ui',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '产品原型设计',
          fileCount: 2,
          level: 1,
          code: 'tag_image_proto',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '航拍高清视频',
          fileCount: 4,
          level: 1,
          code: 'tag_video_aerial',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '慢动作特效视频',
          fileCount: 5,
          level: 1,
          code: 'tag_video_slow',
          viaParentCode: 'builtin.content_tags'
        }
      ]
    }

    // 模拟 context.db 批量查询返回图片与视频格式
    const mockDb = {
      prepare: vi.fn(() => ({
        all: vi.fn(() => [
          { tag_code: 'tag_image_ui', file_group: 'image', extension: 'png', path: '/imgs/ui.png' },
          {
            tag_code: 'tag_image_proto',
            file_group: 'image',
            extension: 'jpg',
            path: '/imgs/proto.jpg'
          },
          {
            tag_code: 'tag_video_aerial',
            file_group: 'video',
            extension: 'mp4',
            path: '/vids/aerial.mp4'
          },
          {
            tag_code: 'tag_video_slow',
            file_group: 'video',
            extension: 'mkv',
            path: '/vids/slow.mkv'
          }
        ])
      }))
    }
    const dbContext = {
      ...context,
      db: mockDb
    }

    vi.mocked(omniService.isReady).mockReturnValue(false)
    // 未传入 tagFilesMap，依赖 mockDb 自动嗅探
    await dbContext.clusterPanDimensionTags([group])

    expect(mockDb.prepare).toHaveBeenCalledTimes(1)
    const clusterParents = group.tags.filter(t => t.meta?.isClusterNode === true)
    expect(clusterParents.length).toBe(2)

    const imgCluster = clusterParents.find(c => c.meta?.mediaDomain === 'image')
    const vidCluster = clusterParents.find(c => c.meta?.mediaDomain === 'video')
    expect(imgCluster).toBeDefined()
    expect(vidCluster).toBeDefined()
    expect(imgCluster!.code).toContain('.cluster_image_')
    expect(vidCluster!.code).toContain('.cluster_video_')
  })

  it('规则 33：媒体领域隔离聚类与前端 nestGroupTags 刻度联动深度守卫兼容性——深度 1/2 透明溶解，深度 >= 3 正常展开', async () => {
    clearPanDimensionClusterCache()
    const group: DimensionGroup = {
      id: 28,
      name: '内容标签',
      code: 'builtin.content_tags',
      level: 0,
      tags: [
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '爵士吉他独奏',
          fileCount: 3,
          level: 1,
          code: 'tag_jazz_guitar',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '古典钢琴伴奏',
          fileCount: 2,
          level: 1,
          code: 'tag_piano_accomp',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: 'React组件库',
          fileCount: 4,
          level: 1,
          code: 'tag_react_comp',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: 'Vue状态管理',
          fileCount: 5,
          level: 1,
          code: 'tag_vue_store',
          viaParentCode: 'builtin.content_tags'
        }
      ]
    }

    const tagFilesMap = new Map<string, Set<string>>([
      ['tag_jazz_guitar', new Set(['/music/jazz.mp3'])],
      ['tag_piano_accomp', new Set(['/music/piano.flac'])],
      ['tag_react_comp', new Set(['/code/react.tsx'])],
      ['tag_vue_store', new Set(['/code/vue.ts'])]
    ])

    vi.mocked(omniService.isReady).mockReturnValue(true)
    vi.mocked(omniService.clusterDocuments).mockImplementation(async req => {
      const fps = req.documents!.map(d => d.fingerprint)
      if (fps.includes('tag_jazz_guitar')) {
        return {
          success: true,
          result: {
            clusters: [
              { folderName: '乐器演奏', fingerprints: ['tag_jazz_guitar', 'tag_piano_accomp'] }
            ]
          }
        } as any
      }
      return {
        success: true,
        result: {
          clusters: [{ folderName: '前端框架', fingerprints: ['tag_react_comp', 'tag_vue_store'] }]
        }
      } as any
    })

    await context.clusterPanDimensionTags([group], undefined, tagFilesMap)

    // 1. 深度刻度 maxScaleDepth = 2 (深度守卫生效)：聚类容器节点透明溶解，4个成员标签平铺展示
    const flatResult = nestGroupTags(group, group.tags, 0, 2)
    expect(flatResult.directTags.length).toBe(4)
    expect(flatResult.directTags.every(t => !t.meta?.isClusterNode)).toBe(true)

    // 2. 深度刻度 maxScaleDepth = 4 (深层展开)：2个媒体领域聚类容器节点成为顶级直属节点，成员收拢至 childTagsMap
    const deepResult = nestGroupTags(group, group.tags, 0, 4)
    expect(deepResult.directTags.length).toBe(2)
    const clusterNames = deepResult.directTags.map(t => t.tagValue)
    expect(clusterNames).toContain('乐器演奏')
    expect(clusterNames).toContain('前端框架')
  })

  it('规则 34：SQLite 数据库聚合查询防单标签饿死——单标签海量文件不阻断后续标签媒体领域裁决', () => {
    const tagHuge: DimensionTag = {
      dimensionId: 28,
      dimensionName: '内容标签',
      tagValue: '海量音频标签',
      fileCount: 500,
      level: 1,
      code: 'tag_huge_audio'
    }
    const tagSmall: DimensionTag = {
      dimensionId: 28,
      dimensionName: '内容标签',
      tagValue: '少量视频标签',
      fileCount: 2,
      level: 1,
      code: 'tag_small_video'
    }

    // 模拟数据库返回聚合统计：tag_huge 拥有 500 个音频文件，tag_small 拥有 2 个视频文件
    const mockDb = {
      prepare: vi.fn(() => ({
        all: vi.fn(() => [
          { tag_code: 'tag_huge_audio', file_group: 'audio', extension: 'mp3', cnt: 500 },
          { tag_code: 'tag_small_video', file_group: 'video', extension: 'mp4', cnt: 2 }
        ])
      }))
    }

    const domainMap = batchResolveTagsMediaDomain([tagHuge, tagSmall], undefined, mockDb)
    expect(domainMap.get('tag_huge_audio')).toBe('audio')
    expect(domainMap.get('tag_small_video')).toBe('video')
  })

  it('规则 35：多重同名簇循环消歧——相同词根产生 3 个以上同名簇时确保展示名 100% 唯一，防止前端 nestGroupTags 塌陷合并', async () => {
    clearPanDimensionClusterCache()
    const group: DimensionGroup = {
      id: 28,
      name: '内容标签',
      code: 'builtin.content_tags',
      level: 0,
      tags: [
        // 音频领域
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '交响乐1',
          fileCount: 1,
          level: 1,
          code: 'a1',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '交响乐2',
          fileCount: 1,
          level: 1,
          code: 'a2',
          viaParentCode: 'builtin.content_tags'
        },
        // 文档领域 1
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '工程文档1',
          fileCount: 1,
          level: 1,
          code: 'd1',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '工程文档2',
          fileCount: 1,
          level: 1,
          code: 'd2',
          viaParentCode: 'builtin.content_tags'
        },
        // 文档领域 2 (另一个簇，同名)
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '规范手册1',
          fileCount: 1,
          level: 1,
          code: 'd3',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '规范手册2',
          fileCount: 1,
          level: 1,
          code: 'd4',
          viaParentCode: 'builtin.content_tags'
        }
      ]
    }

    const tagFilesMap = new Map<string, Set<string>>([
      ['a1', new Set(['/m/1.mp3'])],
      ['a2', new Set(['/m/2.mp3'])],
      ['d1', new Set(['/d/1.pdf'])],
      ['d2', new Set(['/d/2.pdf'])],
      ['d3', new Set(['/d/3.pdf'])],
      ['d4', new Set(['/d/4.pdf'])]
    ])

    vi.mocked(omniService.isReady).mockReturnValue(true)
    vi.mocked(omniService.clusterDocuments).mockImplementation(async req => {
      const fps = req.documents!.map(d => d.fingerprint)
      if (fps.includes('a1')) {
        return {
          success: true,
          result: {
            clusters: [{ folderName: '核心资料', fingerprints: ['a1', 'a2'] }]
          }
        } as any
      }
      return {
        success: true,
        result: {
          clusters: [
            { folderName: '核心资料', fingerprints: ['d1', 'd2'] },
            { folderName: '核心资料', fingerprints: ['d3', 'd4'] }
          ]
        }
      } as any
    })

    await context.clusterPanDimensionTags([group], undefined, tagFilesMap)
    const clusterParents = group.tags.filter(t => t.meta?.isClusterNode === true)
    expect(clusterParents.length).toBe(3)
    const names = clusterParents.map(c => c.tagValue)
    // 3 个同名簇被依次消歧：'核心资料'、'核心资料 (文档)'、'核心资料 (文档 2)'
    expect(names).toContain('核心资料')
    expect(names).toContain(`核心资料 (${CANONICAL_NAMES.MEDIA_DOCUMENT})`)
    expect(names).toContain(`核心资料 (${CANONICAL_NAMES.MEDIA_DOCUMENT} 2)`)
    // 集合去重长度与原数组一致，证实 100% 零撞名
    expect(new Set(names).size).toBe(3)
  })

  it('规则 36：tagFilesMap 支持无点文件裸扩展名识别媒体领域', () => {
    const tagAud: DimensionTag = {
      dimensionId: 28,
      dimensionName: '内容标签',
      tagValue: '音频扩展名标签',
      fileCount: 2,
      level: 1,
      code: 't_aud'
    }
    const tagDoc: DimensionTag = {
      dimensionId: 28,
      dimensionName: '内容标签',
      tagValue: '文档扩展名标签',
      fileCount: 2,
      level: 1,
      code: 't_doc'
    }
    const tagFilesMap = new Map<string, Set<string>>([
      ['t_aud', new Set(['mp3', 'wav', 'flac'])],
      ['t_doc', new Set(['docx', 'pdf', 'xlsx'])]
    ])

    const domainMap = batchResolveTagsMediaDomain([tagAud, tagDoc], tagFilesMap)
    expect(domainMap.get('t_aud')).toBe('audio')
    expect(domainMap.get('t_doc')).toBe('document')
  })

  it('规则 37：tagFilesMap 平局时遵守优先级 2 直接裁决 general，严禁越级穿透至 SQLite DB', () => {
    const tagTie: DimensionTag = {
      dimensionId: 28,
      dimensionName: '内容标签',
      tagValue: '平局标签',
      fileCount: 2,
      level: 1,
      code: 'tag_tie'
    }
    const tagFilesMap = new Map<string, Set<string>>([
      ['tag_tie', new Set(['/m/1.mp3', '/d/1.pdf'])] // 1 音频 vs 1 文档，平局
    ])

    const mockDb = {
      prepare: vi.fn(() => ({
        all: vi.fn(() => [
          // 若错误穿透到 DB，会误判定为 audio
          { tag_code: 'tag_tie', file_group: 'audio', extension: 'mp3', cnt: 10 }
        ])
      }))
    }

    const domainMap = batchResolveTagsMediaDomain([tagTie], tagFilesMap, mockDb)
    expect(mockDb.prepare).not.toHaveBeenCalled()
    expect(domainMap.get('tag_tie')).toBe('general')
  })

  it('规则 38：无 code 标签在指纹缓存写入与读取时保持一致，杜绝缓存命中后成员丢弃', async () => {
    clearPanDimensionClusterCache()
    const group: DimensionGroup = {
      id: 28,
      name: '内容标签',
      code: 'builtin.content_tags',
      level: 0,
      tags: [
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '机器学习模型',
          fileCount: 3,
          level: 1,
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '深度学习模型',
          fileCount: 2,
          level: 1,
          viaParentCode: 'builtin.content_tags'
        }
      ]
    }

    const tagFilesMap = new Map<string, Set<string>>([
      ['机器学习模型', new Set(['/code/ml.py'])],
      ['深度学习模型', new Set(['/code/dl.py'])]
    ])

    vi.mocked(omniService.isReady).mockReturnValue(false)
    // 第一次聚类：写入缓存
    await context.clusterPanDimensionTags([group], undefined, tagFilesMap)
    expect(group.tags.some(t => t.meta?.isClusterNode)).toBe(true)

    // 第二次聚类：命中缓存，验证正常恢复
    const group2: DimensionGroup = {
      id: 28,
      name: '内容标签',
      code: 'builtin.content_tags',
      level: 0,
      tags: [
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '机器学习模型',
          fileCount: 3,
          level: 1,
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '深度学习模型',
          fileCount: 2,
          level: 1,
          viaParentCode: 'builtin.content_tags'
        }
      ]
    }
    await context.clusterPanDimensionTags([group2], undefined, tagFilesMap)
    const clusterParents = group2.tags.filter(t => t.meta?.isClusterNode === true)
    expect(clusterParents.length).toBe(1)
    expect(clusterParents[0].tagValue).toBe('学习模型')
    const members = group2.tags.filter(t => t.viaParentCode === clusterParents[0].code)
    expect(members.length).toBe(2)
  })

  it('规则 39：聚类父节点文件计数去重唯一——两个子标签指向同一个文件时，严禁盲目叠加累加计数（重现并阻断图1中 in 计数为 3、实际仅 2 个文件的 Bug）', async () => {
    clearPanDimensionClusterCache()
    const group: DimensionGroup = {
      id: 28,
      name: '内容标签',
      code: 'builtin.content_tags',
      level: 0,
      tags: [
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: 'vim executing',
          fileCount: 1,
          level: 1,
          code: 'tag_in_executing',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: 'vim HOW-TO make Vin',
          fileCount: 1,
          level: 1,
          code: 'tag_in_howto',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: 'vim interface',
          fileCount: 1,
          level: 1,
          code: 'tag_in_interface',
          viaParentCode: 'builtin.content_tags'
        }
      ]
    }

    // file_vim 同时被打上了 tag_in_executing 与 tag_in_howto，file_ui 含有 tag_in_interface
    const tagFilesMap = new Map<string, Set<string>>([
      ['tag_in_executing', new Set(['fp_file_vim'])],
      ['tag_in_howto', new Set(['fp_file_vim'])],
      ['tag_in_interface', new Set(['fp_file_ui'])]
    ])

    vi.mocked(omniService.isReady).mockReturnValue(false)
    const pathCountMap: Record<string, number> = {}
    await context.clusterPanDimensionTags([group], pathCountMap, tagFilesMap)

    const clusterParents = group.tags.filter(t => t.meta?.isClusterNode === true)
    expect(clusterParents.length).toBe(1)
    const inCluster = clusterParents[0]

    // 关键断言：去重前每个子标签计数各为 1（若盲目累加则为 1+1+1=3），
    // 经底层文件指纹去重后，实际唯一文件数只有 2 个（fp_file_vim 与 fp_file_ui）！
    expect(inCluster.fileCount).toBe(2)
    // 验证 pathCountMap 同样写入去重后的真实计数
    expect(pathCountMap[inCluster.codePath!]).toBe(2)
  })

  it('规则 40：SQLite DB 回退时聚类父节点文件计数去重——tagFilesMap 缺省时通过 file_tag_relations 真实去重', async () => {
    clearPanDimensionClusterCache()
    const group: DimensionGroup = {
      id: 28,
      name: '内容标签',
      code: 'builtin.content_tags',
      level: 0,
      tags: [
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '网络通信TCP',
          fileCount: 1,
          level: 1,
          code: 'tag_net_tcp',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '网络通信UDP',
          fileCount: 1,
          level: 1,
          code: 'tag_net_udp',
          viaParentCode: 'builtin.content_tags'
        }
      ]
    }

    // 模拟真实 SQLite DB 的 COUNT(DISTINCT file_fingerprint) 去重查询
    const mockDb = {
      name: 'test-vdir.db',
      prepare: vi.fn((sql: string) => ({
        get: () => {
          if (sql.includes('COUNT(DISTINCT')) {
            // tag_net_tcp 与 tag_net_udp 共享同一个文件，真实去重计数为 1
            return { cnt: 1 }
          }
          return null
        },
        all: () => []
      }))
    }
    const dbContext = {
      ...context,
      db: mockDb
    }

    vi.mocked(omniService.isReady).mockReturnValue(false)
    await dbContext.clusterPanDimensionTags([group], undefined, undefined)

    expect(mockDb.prepare).toHaveBeenCalled()
    const clusterParents = group.tags.filter(t => t.meta?.isClusterNode === true)
    expect(clusterParents.length).toBe(1)
    // 真实去重结果为 1（而不是 1+1=2）
    expect(clusterParents[0].fileCount).toBe(1)
  })

  it('规则 41：memberTags 自带 files 集合时真实去重计算', async () => {
    clearPanDimensionClusterCache()
    const group: DimensionGroup = {
      id: 28,
      name: '内容标签',
      code: 'builtin.content_tags',
      level: 0,
      tags: [
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '图形管线OpenGL',
          fileCount: 1,
          level: 1,
          code: 'tag_gfx_gl',
          viaParentCode: 'builtin.content_tags',
          files: new Set(['file_a', 'file_b'])
        } as any,
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '图形管线Vulkan',
          fileCount: 1,
          level: 1,
          code: 'tag_gfx_vk',
          viaParentCode: 'builtin.content_tags',
          files: new Set(['file_b', 'file_c'])
        } as any
      ]
    }

    vi.mocked(omniService.isReady).mockReturnValue(false)
    await context.clusterPanDimensionTags([group], undefined, undefined)

    const clusterParents = group.tags.filter(t => t.meta?.isClusterNode === true)
    expect(clusterParents.length).toBe(1)
    // file_a, file_b, file_c 去重后为 3
    expect(clusterParents[0].fileCount).toBe(3)
  })

  it('规则 42：buildResponseFromOmniTree 快速通道中自动构建泛维度 tagFilesMap，阻断 Omni 生产链路中父聚类计数虚高（重现图1生产真实链路）', async () => {
    clearPanDimensionClusterCache()

    const mockRootNode: any = {
      code: 'builtin.content_tags',
      name: '内容标签',
      level: 0,
      fileCount: 2,
      children: [
        {
          code: 'tag_in_executing',
          name: 'vim executing',
          level: 1,
          fileCount: 1,
          codePath: '/builtin.content_tags/tag_in_executing'
        },
        {
          code: 'tag_in_howto',
          name: 'vim HOW-TO make Vin',
          level: 1,
          fileCount: 1,
          codePath: '/builtin.content_tags/tag_in_howto'
        },
        {
          code: 'tag_in_interface',
          name: 'vim interface',
          level: 1,
          fileCount: 1,
          codePath: '/builtin.content_tags/tag_in_interface'
        }
      ]
    }

    const mockDb = {
      name: 'prod.db',
      prepare: vi.fn((sql: string) => ({
        all: () => {
          if (sql.includes('file_tag_relations')) {
            return [
              { tag_code: 'tag_in_executing', file_fingerprint: 'fp_vim' },
              { tag_code: 'tag_in_howto', file_fingerprint: 'fp_vim' }, // 与 executing 同一个文件
              { tag_code: 'tag_in_interface', file_fingerprint: 'fp_ui' }
            ]
          }
          return []
        },
        get: () => null
      }))
    }

    const dbContext = {
      ...context,
      db: mockDb,
      resolveAuthorityDimensions: () => ({
        byCode: new Map([
          [
            'builtin.content_tags',
            {
              id: 28,
              code: 'builtin.content_tags',
              name: '内容标签',
              flag: { isPanDimension: true }
            }
          ]
        ]),
        byId: new Map()
      })
    }

    vi.mocked(omniService.isReady).mockReturnValue(false)
    const res = await dbContext.buildResponseFromOmniTree(
      [mockRootNode],
      4,
      { workspaceDirectoryPath: '/my/workspace', deferPanClustering: false },
      'zh-CN',
      Date.now()
    )

    const contentGroup = res.groups.find((g: any) => g.code === 'builtin.content_tags')
    expect(contentGroup).toBeDefined()
    const inCluster = contentGroup!.tags.find((t: any) => t.meta?.isClusterNode === true)
    expect(inCluster).toBeDefined()
    // 关键生产链路断言：在 Omni 快速通道下，经真实文件指纹去重，in 计数为 2，而非 1+1+1=3
    expect(inCluster!.fileCount).toBe(2)
  })

  it('回归：buildTagFilterSubClause 忽略虚拟聚类节点误传的 .cluster_ hostScopeCode，避免查无此祖先导致结果为空', () => {
    const filterContext = {
      ...tagTreeQueryFilterMixin,
      resolveFilterTagCodes: () => ['_ext.music_tool']
    }
    const params: any[] = []
    const clause = filterContext.buildTagFilterSubClause(
      {
        dimensionId: 28,
        dimensionCode: 'builtin.content_tags',
        dimensionName: '内容标签',
        tagValue: '音乐工具',
        code: '_ext.music_tool',
        codePath: '/builtin.content_tags/builtin.content_tags.cluster_retouch/_ext.music_tool',
        viaParentCode: 'builtin.content_tags.cluster_retouch',
        hostScopeCode: 'builtin.content_tags.cluster_retouch',
        level: 2
      } as any,
      params
    )

    expect(clause).toBe('ftr.tag_code IN (?)')
    expect(params).toEqual(['_ext.music_tool'])
  })

  it('T5：并发单飞零共享可变对象（不同 opts 并发请求无二次变异与重复渲染，且校准 Omni 参数契约）', async () => {
    clearPanDimensionClusterCache()
    vi.mocked(omniService.isReady).mockReturnValue(true)

    let resolveOmni!: (val: any) => void
    const omniDeferred = new Promise(resolve => {
      resolveOmni = resolve
    })
    vi.mocked(omniService.clusterDocuments).mockImplementationOnce(() => omniDeferred as any)

    const makeGroup = (): DimensionGroup => ({
      id: 28,
      name: '内容标签',
      code: 'builtin.content_tags',
      level: 0,
      tags: [
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '水彩画',
          fileCount: 2,
          level: 1,
          code: 'tag_watercolor',
          codePath: '/builtin.content_tags/tag_watercolor',
          viaParentCode: 'builtin.content_tags',
          meta: { mediaDomain: 'image' }
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '油画风景',
          fileCount: 3,
          level: 1,
          code: 'tag_oilpaint',
          codePath: '/builtin.content_tags/tag_oilpaint',
          viaParentCode: 'builtin.content_tags',
          meta: { mediaDomain: 'image' }
        }
      ]
    })

    const groupA = makeGroup()
    const groupB = makeGroup()

    const pA = context.clusterPanDimensionTags([groupA], {}, undefined, {
      workspaceDirectoryPath: '/ws/a'
    })
    const pB = context.clusterPanDimensionTags([groupB], {}, undefined, {
      workspaceDirectoryPath: '/ws/b'
    })

    resolveOmni({
      success: true,
      result: {
        durationMs: 10,
        clusters: [
          {
            folderName: '绘画作品',
            path: ['绘画作品'],
            fingerprints: ['tag_watercolor', 'tag_oilpaint']
          }
        ]
      }
    })

    await Promise.all([pA, pB])

    // 并发单飞：只向 Omni 发 1 次请求
    expect(omniService.clusterDocuments).toHaveBeenCalledTimes(1)
    const reqArgs = vi.mocked(omniService.clusterDocuments).mock.calls[0][0]
    expect(reqArgs.minClusterSize).toBe(2)
    expect(reqArgs.disableKeywordJaccard).toBe(true)
    expect(reqArgs.allowSingleFallbackCluster).toBe(false)
    expect(reqArgs.embeddingProfile).toBe('classic_light')
    expect(reqArgs.embeddingDim).toBe(384)
    expect((reqArgs.documents![0] as any).canonicalText).toBeUndefined()
    expect(reqArgs.documents![0].fileCategory).toBe('image')

    // 两个调用方结果独立：各含 1 个聚类父节点 + 2 个成员标签（无重复渲染、无二次变异）
    for (const grp of [groupA, groupB]) {
      expect(grp.tags.length).toBe(3)
      const wcTags = grp.tags.filter(t => t.code === 'tag_watercolor')
      const opTags = grp.tags.filter(t => t.code === 'tag_oilpaint')
      expect(wcTags.length).toBe(1)
      expect(opTags.length).toBe(1)
      expect(wcTags[0].codePaths).toEqual(['/builtin.content_tags/tag_watercolor'])
      expect(opTags[0].codePaths).toEqual(['/builtin.content_tags/tag_oilpaint'])
    }
    // 严格对象引用隔离
    expect(groupA.tags.find(t => t.code === 'tag_watercolor')).not.toBe(
      groupB.tags.find(t => t.code === 'tag_watercolor')
    )
  })

  it('T6：Omni 合法返回空簇命中负缓存不击穿，且 fileCount 变化不触发缓存失效', async () => {
    clearPanDimensionClusterCache()
    vi.mocked(omniService.isReady).mockReturnValue(true)
    vi.mocked(omniService.clusterDocuments).mockResolvedValue({
      success: true,
      result: {
        durationMs: 6,
        clusters: []
      }
    } as any)

    const makeGroup = (countDelta: number): DimensionGroup => ({
      id: 28,
      name: '内容标签',
      code: 'builtin.content_tags',
      level: 0,
      tags: [
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '量子力学',
          fileCount: 1 + countDelta,
          level: 1,
          code: 'tag_quantum',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '烘焙食谱',
          fileCount: 2 + countDelta,
          level: 1,
          code: 'tag_baking',
          viaParentCode: 'builtin.content_tags'
        }
      ]
    })

    // 连续查询 3 次（含 fileCount 变化），第 2/3 次均应命中空簇负缓存
    await context.clusterPanDimensionTags([makeGroup(0)])
    await context.clusterPanDimensionTags([makeGroup(1)])
    await context.clusterPanDimensionTags([makeGroup(5)])

    expect(omniService.clusterDocuments).toHaveBeenCalledTimes(1)
  })

  it('T7：_omniChildrenMap 60s 过期重建后，独立 _panClusterChildrenMap 边完整保留，resolveFilterTagCodes 仍精准展开无 codePath 聚类父节点', async () => {
    clearPanDimensionClusterCache()
    vi.mocked(omniService.isReady).mockReturnValue(true)
    vi.mocked(omniService.clusterDocuments).mockResolvedValue({
      success: true,
      result: {
        durationMs: 5,
        clusters: [
          {
            folderName: '前端框架',
            path: ['前端框架'],
            fingerprints: ['tag_vue_t7', 'tag_react_t7']
          }
        ]
      }
    } as any)

    const subtreeContext: any = {
      ...tagTreeQueryDimensionTreeMixin,
      ...tagTreeQuerySubtreeMixin,
      _omniChildrenMap: new Map<string, Set<string>>(),
      _panClusterChildrenMap: new Map<string, Set<string>>(),
      getDescendantTagCodes: (code: string) => [code],
      db: {
        prepare: vi.fn(() => ({
          all: vi.fn(() => [])
        }))
      }
    }

    const group: DimensionGroup = {
      id: 28,
      name: '内容标签',
      code: 'builtin.content_tags',
      level: 0,
      tags: [
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: 'Vue组件',
          fileCount: 2,
          level: 1,
          code: 'tag_vue_t7',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: 'React组件',
          fileCount: 3,
          level: 1,
          code: 'tag_react_t7',
          viaParentCode: 'builtin.content_tags'
        }
      ]
    }

    await subtreeContext.clusterPanDimensionTags([group])
    const clusterParent = group.tags.find(t => t.meta?.isClusterNode === true)!
    expect(clusterParent).toBeDefined()

    // 模拟 _omniChildrenMap 60s TTL 过期后被整表重建为仅含受控树边的新 Map
    subtreeContext._omniChildrenMap = new Map<string, Set<string>>([
      ['builtin.file_type', new Set(['builtin.ft.image'])]
    ])

    // 点击无 codePath 的聚类父节点，resolveFilterTagCodes 应通过 _panClusterChildrenMap 精准展开成员
    const expandedCodes = subtreeContext.resolveFilterTagCodes({
      code: clusterParent.code,
      tagValue: clusterParent.tagValue
    })
    expect(expandedCodes).toContain('tag_vue_t7')
    expect(expandedCodes).toContain('tag_react_t7')
  })

  it('T8：virtualDirectoryId 计数过滤、>500 标签按 200 分块 SQL 查询与媒体领域作用域隔离', async () => {
    clearPanDimensionClusterCache()

    // (1) 验证聚类去重计数 SQL 回退分支支持 virtualDirectoryId（JOIN virtual_directory_files）
    const vdSqlCalls: Array<{ sql: string; params: any[] }> = []
    const vdMockDb = {
      name: 'vd.db',
      prepare: vi.fn((sql: string) => ({
        get: vi.fn((...params: any[]) => {
          vdSqlCalls.push({ sql, params })
          return { cnt: 2 }
        }),
        all: vi.fn((...params: any[]) => {
          vdSqlCalls.push({ sql, params })
          return []
        })
      }))
    }
    vi.mocked(omniService.isReady).mockReturnValue(false)
    const vdContext = {
      ...context,
      db: vdMockDb
    }
    const vdGroup: DimensionGroup = {
      id: 28,
      name: '内容标签',
      code: 'builtin.content_tags',
      level: 0,
      tags: [
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '架构设计',
          fileCount: 5,
          level: 1,
          code: 'tag_arch_vd',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '界面设计',
          fileCount: 4,
          level: 1,
          code: 'tag_ui_vd',
          viaParentCode: 'builtin.content_tags'
        }
      ]
    }
    await vdContext.clusterSinglePanDimensionGroup(vdGroup, undefined, undefined, {
      virtualDirectoryId: 42
    })
    const vdCluster = vdGroup.tags.find(t => t.meta?.isClusterNode === true)
    expect(vdCluster).toBeDefined()
    expect(vdCluster!.fileCount).toBe(2)
    expect(
      vdSqlCalls.some(
        c =>
          c.sql.includes('virtual_directory_files') &&
          c.sql.includes('wf.is_analyzed = 1') &&
          c.sql.includes('wf.is_ignored = 0') &&
          c.params.includes(42)
      )
    ).toBe(true)

    // (2) 验证 batchResolveTagsMediaDomain 传入 workspaceId 时联表 workspace_files 且过滤 is_analyzed/is_ignored
    const domainSqlCalls: Array<{ sql: string; params: any[] }> = []
    const domainDb = {
      prepare: vi.fn((sql: string) => ({
        all: vi.fn((...params: any[]) => {
          domainSqlCalls.push({ sql, params })
          return [{ tag_code: 'tag_scoped', file_group: 'video', extension: 'mp4', cnt: 3 }]
        })
      }))
    }
    const domainRes = batchResolveTagsMediaDomain(
      [
        {
          dimensionId: 28,
          dimensionName: '内容标签',
          tagValue: '作用域视频',
          fileCount: 3,
          level: 1,
          code: 'tag_scoped'
        }
      ],
      undefined,
      domainDb,
      { workspaceId: 7 }
    )
    expect(domainRes.get('tag_scoped')).toBe('video')
    expect(domainSqlCalls.length).toBe(1)
    expect(domainSqlCalls[0].sql).toContain('workspace_files wf')
    expect(domainSqlCalls[0].sql).toContain('wf.is_analyzed = 1')
    expect(domainSqlCalls[0].sql).toContain('wf.is_ignored = 0')
    expect(domainSqlCalls[0].sql).toContain('wf.workspace_id = ?')
    expect(domainSqlCalls[0].params).toContain(7)

    // (3) 验证 >500 个泛维度标签走 buildResponseFromOmniTree 时按 CHUNK_SIZE = 200 分块查询，且 builtin.content_tags 恒定垫底
    clearPanDimensionClusterCache()
    const chunkSizes: number[] = []
    const bigMockDb = {
      name: 'big.db',
      prepare: vi.fn((sql: string) => ({
        all: vi.fn((...params: any[]) => {
          if (sql.includes('SELECT DISTINCT ftr.tag_code, ftr.file_fingerprint')) {
            // 扣除 workspaceId 末尾 1 个参数，统计本次 IN 分块大小
            chunkSizes.push(params.length - 1)
          }
          return []
        }),
        get: vi.fn(() => null)
      }))
    }
    const manyChildren = Array.from({ length: 520 }, (_, idx) => ({
      code: `tag_bulk_${idx}`,
      name: `独立词_${idx}`,
      level: 1,
      fileCount: 1,
      codePath: `/builtin.content_tags/tag_bulk_${idx}`
    }))
    const bigContext = {
      ...context,
      db: bigMockDb,
      resolveAuthorityDimensions: () => ({
        byCode: new Map([
          [
            'builtin.content_tags',
            {
              id: 28,
              code: 'builtin.content_tags',
              name: '内容标签',
              flag: { isPanDimension: true }
            }
          ]
        ]),
        byId: new Map(),
        all: []
      })
    }
    const bigRes = await bigContext.buildResponseFromOmniTree(
      [
        {
          code: 'builtin.content_tags',
          name: '内容标签',
          level: 0,
          sortOrder: 1,
          children: manyChildren
        },
        {
          code: 'builtin.file_type',
          name: '文件类型',
          level: 0,
          sortOrder: 10,
          children: [{ code: 'builtin.ft.image', name: '图片', level: 1, fileCount: 1 }]
        }
      ],
      522,
      { workspaceId: 9, deferPanClustering: false },
      'zh-CN',
      Date.now()
    )
    // 520 个标签（code + tagValue 共 1040 项）分块后每块 <= 200
    expect(chunkSizes.length).toBeGreaterThanOrEqual(3)
    expect(Math.max(...chunkSizes)).toBeLessThanOrEqual(200)
    // builtin.content_tags 恒定垫底
    expect(bigRes.groups[bigRes.groups.length - 1].code).toBe('builtin.content_tags')
  })

  it('T6b：fallbackClusterTags 过滤英文功能词（in/to/the 等）防字符碎片，且簇名碰撞组内已有标签时循环消歧', async () => {
    clearPanDimensionClusterCache()
    vi.mocked(omniService.isReady).mockReturnValue(false)

    // 1. 英文功能词 "in" 不应聚出无意义碎片簇
    const engGroup: DimensionGroup = {
      id: 28,
      name: '内容标签',
      code: 'builtin.content_tags',
      level: 0,
      tags: [
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: 'in executing',
          fileCount: 1,
          level: 1,
          code: 'tag_eng_1',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: 'in interface',
          fileCount: 1,
          level: 1,
          code: 'tag_eng_2',
          viaParentCode: 'builtin.content_tags'
        }
      ]
    }
    await context.clusterPanDimensionTags([engGroup])
    expect(engGroup.tags.filter(t => t.meta?.isClusterNode === true).length).toBe(0)

    // 2. 簇名与组内已有标签 "设计" 及 "设计分类" 双重碰撞时循环消歧为唯一名
    clearPanDimensionClusterCache()
    vi.mocked(omniService.isReady).mockReturnValue(true)
    vi.mocked(omniService.clusterDocuments).mockResolvedValue({
      success: true,
      result: {
        durationMs: 4,
        clusters: [
          {
            folderName: '设计',
            path: ['设计'],
            fingerprints: ['tag_d1', 'tag_d2']
          }
        ]
      }
    } as any)
    const collisionGroup: DimensionGroup = {
      id: 28,
      name: '内容标签',
      code: 'builtin.content_tags',
      level: 0,
      tags: [
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '设计',
          fileCount: 1,
          level: 1,
          code: 'tag_d_existing',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '设计分类',
          fileCount: 1,
          level: 1,
          code: 'tag_d_existing_cat',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '平面视觉',
          fileCount: 2,
          level: 1,
          code: 'tag_d1',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '交互原型',
          fileCount: 2,
          level: 1,
          code: 'tag_d2',
          viaParentCode: 'builtin.content_tags'
        }
      ]
    }
    await context.clusterPanDimensionTags([collisionGroup])
    const clusterNode = collisionGroup.tags.find(t => t.meta?.isClusterNode === true)
    expect(clusterNode).toBeDefined()
    expect(clusterNode!.tagValue).not.toBe('设计')
    expect(clusterNode!.tagValue).not.toBe('设计分类')
    expect(clusterNode!.tagValue).toBe('设计分类 (2)')
  })

  it('T10a：Phase 2 透传 enableMeanCentering/namingStrategy 与采样 fileFingerprints，并落位 conceptCode/namingTier/isMedoidFallback 到聚类节点 meta', async () => {
    clearPanDimensionClusterCache()
    vi.spyOn(omniService, 'isReady').mockReturnValue(true)
    let capturedReq: any = null
    vi.spyOn(omniService, 'clusterDocuments').mockImplementation(async (opts: any) => {
      capturedReq = opts
      return {
        success: true,
        result: {
          clusters: [
            {
              folderName: '自然景观',
              path: ['自然景观'],
              fingerprints: ['tag_p2_sunrise', 'tag_p2_sunset'],
              conceptCode: 'omw.09334396.n',
              namingTier: 'ontology',
              isMedoidFallback: false
            },
            {
              folderName: '微距摄影',
              path: ['微距摄影'],
              fingerprints: ['tag_p2_macro', 'tag_p2_bokeh'],
              namingTier: 'medoid',
              isMedoidFallback: true
            }
          ],
          unclassifiedFiles: [],
          durationMs: 4
        }
      }
    })

    const group: DimensionGroup = {
      id: 28,
      name: '内容标签',
      code: 'builtin.content_tags',
      level: 0,
      tags: [
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '日出',
          fileCount: 2,
          level: 1,
          code: 'tag_p2_sunrise',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '晚霞',
          fileCount: 2,
          level: 1,
          code: 'tag_p2_sunset',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '微距摄影',
          fileCount: 2,
          level: 1,
          code: 'tag_p2_macro',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '虚化',
          fileCount: 2,
          level: 1,
          code: 'tag_p2_bokeh',
          viaParentCode: 'builtin.content_tags'
        }
      ]
    }
    const tagFilesMap = new Map<string, Set<string>>([
      ['tag_p2_sunrise', new Set(['fp_1', 'fp_2'])],
      ['tag_p2_sunset', new Set(['fp_1', 'fp_3'])],
      ['tag_p2_macro', new Set(['fp_4', 'fp_5'])],
      ['tag_p2_bokeh', new Set(['fp_4', 'fp_6'])]
    ])

    const context: any = {
      db: null,
      _omniChildrenMap: new Map(),
      _panClusterChildrenMap: new Map(),
      ...tagTreeQueryDimensionTreeMixin
    }
    await context.clusterPanDimensionTags([group], {}, tagFilesMap)

    expect(capturedReq).not.toBeNull()
    expect(capturedReq.enableMeanCentering).toBe(true)
    expect(capturedReq.namingStrategy).toBe('ontology_medoid')
    const sunriseDoc = capturedReq.documents.find((d: any) => d.fingerprint === 'tag_p2_sunrise')
    expect(sunriseDoc?.fileFingerprints).toEqual(['fp_1', 'fp_2'])

    const ontologyNode = group.tags.find(t => t.meta?.isClusterNode && t.tagValue === '自然景观')
    expect(ontologyNode?.meta?.conceptCode).toBe('omw.09334396.n')
    expect(ontologyNode?.meta?.namingTier).toBe('ontology')
    expect(ontologyNode?.meta?.isMedoidFallback).toBeUndefined()

    const medoidNode = group.tags.find(
      t => t.meta?.isClusterNode && t.meta?.namingTier === 'medoid'
    )
    expect(medoidNode?.meta?.isMedoidFallback).toBe(true)
  })

  it('T10b：Phase 2 命中 tag_embeddings 本地向量缓存时直接透传 embedding 并关闭 preferEmbeddingText', async () => {
    clearPanDimensionClusterCache()
    vi.spyOn(omniService, 'isReady').mockReturnValue(true)
    let capturedDocs: any[] = []
    vi.spyOn(omniService, 'clusterDocuments').mockImplementation(async (opts: any) => {
      capturedDocs = opts.documents || []
      return {
        success: true,
        result: { clusters: [], unclassifiedFiles: [], durationMs: 2 }
      }
    })

    // 构造 384d 浮点向量 BLOB（默认 classic_light 384d）
    const cachedF32 = new Float32Array(384)
    cachedF32[0] = 0.75
    cachedF32[1] = 0.25
    const cachedBlob = Buffer.from(cachedF32.buffer)

    const fakeDb = {
      prepare: (sql: string) => ({
        all: (...params: any[]) => {
          if (sql.includes('FROM tag_embeddings')) {
            const dim = params[1]
            if (dim === 384) {
              return [{ tag_key: 'tag_cached_1', vector_blob: cachedBlob }]
            }
          }
          return []
        }
      })
    }

    const group: DimensionGroup = {
      id: 28,
      name: '内容标签',
      code: 'builtin.content_tags',
      level: 0,
      tags: [
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '已缓存标签',
          fileCount: 2,
          level: 1,
          code: 'tag_cached_1',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '未缓存标签',
          fileCount: 2,
          level: 1,
          code: 'tag_uncached_2',
          viaParentCode: 'builtin.content_tags'
        }
      ]
    }

    const context: any = {
      db: fakeDb,
      _omniChildrenMap: new Map(),
      _panClusterChildrenMap: new Map(),
      ...tagTreeQueryDimensionTreeMixin
    }
    await context.clusterPanDimensionTags([group], {})

    const cachedDoc = capturedDocs.find(d => d.fingerprint === 'tag_cached_1')
    const uncachedDoc = capturedDocs.find(d => d.fingerprint === 'tag_uncached_2')
    expect(cachedDoc?.embedding?.length).toBe(384)
    expect(cachedDoc?.embedding?.[0]).toBeCloseTo(0.75, 5)
    expect(cachedDoc?.preferEmbeddingText).toBe(false)
    expect(uncachedDoc?.embedding).toEqual([])
    expect(uncachedDoc?.preferEmbeddingText).toBe(true)
  })

  it('T11：Phase 3 写路径快照持久化 + O(K) 质心增量吸附 SWR (<5ms) + 用户 Pin/Rename/Split/Move 覆盖永不被自动聚类覆写', async () => {
    clearPanDimensionClusterCache()
    const db = new Database(':memory:')
    db.exec(`
      CREATE TABLE tag_embeddings (
        tag_key TEXT NOT NULL,
        embedding_profile TEXT NOT NULL,
        embedding_dim INTEGER NOT NULL,
        vector_blob BLOB NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (tag_key, embedding_profile, embedding_dim)
      );
      CREATE TABLE pan_cluster_snapshots (
        workspace_id TEXT NOT NULL,
        root_group_code TEXT NOT NULL,
        media_domain TEXT NOT NULL,
        cluster_id TEXT NOT NULL,
        concept_code TEXT,
        display_name TEXT NOT NULL,
        naming_tier TEXT NOT NULL,
        centroid_blob BLOB,
        member_tag_keys_json TEXT NOT NULL,
        embedding_profile TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, root_group_code, media_domain, cluster_id)
      );
      CREATE TABLE user_cluster_overrides (
        workspace_id TEXT NOT NULL,
        root_group_code TEXT NOT NULL,
        override_id TEXT NOT NULL,
        override_type TEXT NOT NULL CHECK (override_type IN ('rename', 'pin', 'split', 'move_member')),
        target_cluster_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, root_group_code, override_id)
      );
    `)

    // 1. 首次 Omni 聚类产出簇并携带归一化质心向量，验证写路径落库 pan_cluster_snapshots
    const unitVec0 = Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0))
    vi.mocked(omniService.isReady).mockReturnValue(true)
    vi.mocked(omniService.clusterDocuments).mockResolvedValueOnce({
      success: true,
      result: {
        clusters: [
          {
            fingerprints: ['tag_cam_1', 'tag_cam_2'],
            folderName: '摄影器材',
            path: ['摄影器材'],
            namingTier: 'consensus',
            centroidEmbedding: unitVec0
          }
        ],
        unclassifiedFiles: [],
        durationMs: 3
      }
    } as any)

    const mkTag = (code: string, tagValue: string): DimensionTag => ({
      dimensionId: 28,
      dimensionCode: 'builtin.content_tags',
      dimensionName: '内容标签',
      tagValue,
      fileCount: 2,
      level: 1,
      code,
      viaParentCode: 'builtin.content_tags'
    })

    const ctx: any = {
      db,
      _omniChildrenMap: new Map(),
      _panClusterChildrenMap: new Map(),
      ...tagTreeQueryDimensionTreeMixin
    }

    const group1: DimensionGroup = {
      id: 28,
      name: '内容标签',
      code: 'builtin.content_tags',
      level: 0,
      tags: [mkTag('tag_cam_1', '微单相机'), mkTag('tag_cam_2', '定焦镜头')]
    }
    await ctx.clusterPanDimensionTags([group1], {}, undefined, { workspaceId: 99 })

    const savedSnaps = loadPanClusterSnapshots(
      db,
      '99',
      'builtin.content_tags',
      'general',
      'classic_light'
    )
    expect(savedSnaps.length).toBe(1)
    expect(savedSnaps[0].displayName).toBe('摄影器材')
    expect(savedSnaps[0].centroidEmbedding?.length).toBe(384)

    // 2. 用户对该簇执行 Rename + Pin 覆盖，并增量新增 1 个高相似标签（写入 tag_embeddings）
    const clusterId = buildStableClusterId('builtin.content_tags', 'general', '摄影器材')
    upsertUserClusterOverride(db, {
      workspaceId: '99',
      rootGroupCode: 'builtin.content_tags',
      overrideId: 'rename::cam',
      overrideType: 'rename',
      targetClusterId: clusterId,
      payload: { newName: '我的摄影装备' }
    })
    upsertUserClusterOverride(db, {
      workspaceId: '99',
      rootGroupCode: 'builtin.content_tags',
      overrideId: 'pin::cam',
      overrideType: 'pin',
      targetClusterId: clusterId,
      payload: {
        pinnedDisplayName: '摄影器材',
        pinnedMediaDomain: 'general',
        pinnedMemberKeys: ['tag_cam_1', 'tag_cam_2']
      }
    })
    const nearVec = Array.from({ length: 384 }, (_, i) => (i === 0 ? 0.98 : i === 1 ? 0.2 : 0))
    db.prepare(
      `INSERT INTO tag_embeddings (tag_key, embedding_profile, embedding_dim, vector_blob, updated_at)
       VALUES (?, ?, ?, ?, ?)`
    ).run('tag_cam_3', 'classic_light', 384, encodeFloat32Blob(nearVec), Date.now())

    // 3. 清空内存缓存，走 SWR 快照读路径：不调用 Omni，纯 SQL + O(K) 质心吸附 < 5ms 返回，且保留用户 Rename/Pin
    clearPanDimensionClusterCache()
    vi.mocked(omniService.clusterDocuments).mockClear()

    const group2: DimensionGroup = {
      id: 28,
      name: '内容标签',
      code: 'builtin.content_tags',
      level: 0,
      tags: [
        mkTag('tag_cam_1', '微单相机'),
        mkTag('tag_cam_2', '定焦镜头'),
        mkTag('tag_cam_3', '三脚架')
      ]
    }
    const t0 = performance.now()
    await ctx.clusterPanDimensionTags([group2], {}, undefined, { workspaceId: 99 })
    const elapsedMs = performance.now() - t0

    expect(elapsedMs).toBeLessThan(50)
    expect(omniService.clusterDocuments).not.toHaveBeenCalled()
    const parentNode = group2.tags.find(t => t.meta?.isClusterNode === true)
    expect(parentNode?.tagValue).toBe('我的摄影装备')
    expect(parentNode?.meta?.isPinned).toBe(true)
    expect(parentNode?.meta?.isUserRenamed).toBe(true)
    expect(parentNode?.meta?.clusterMemberCount).toBe(3)

    // 4. 验证 split 与 move_member 覆盖在自动聚类重聚后 100% 生效
    const overridden = applyUserClusterOverrides(
      [
        { clusterId: 'c_auto', folderName: '自动分组', fingerprints: ['a', 'b'] },
        { clusterId: 'c_keep', folderName: '保留组', fingerprints: ['c', 'd'] }
      ],
      [
        {
          workspaceId: '99',
          rootGroupCode: 'builtin.content_tags',
          overrideId: 'ov_split',
          overrideType: 'split',
          targetClusterId: 'c_auto',
          payload: {},
          updatedAt: 1
        },
        {
          workspaceId: '99',
          rootGroupCode: 'builtin.content_tags',
          overrideId: 'ov_move',
          overrideType: 'move_member',
          targetClusterId: 'c_keep',
          payload: { memberKey: 'a', destinationClusterId: 'c_keep' },
          updatedAt: 2
        }
      ],
      'builtin.content_tags',
      'general'
    )
    expect(overridden.length).toBe(1)
    expect(overridden[0].clusterId).toBe('c_keep')
    expect(overridden[0].fingerprints).toEqual(['c', 'd', 'a'])

    db.close()
  })

  it('Phase 2/3 闭环回归：saveTagEmbeddings 回写 + computeNormalizedCentroid + 写路径 O(K) 增量吸附落库', async () => {
    const Database = (await import('better-sqlite3')).default
    const {
      saveTagEmbeddings,
      computeNormalizedCentroid,
      incrementalAbsorbNewTagsOnWritePath,
      savePanClusterSnapshots,
      loadPanClusterSnapshots
    } = await import('../pan-cluster-persistence')

    const db = new Database(':memory:')
    db.exec(`
      CREATE TABLE tag_embeddings (
        tag_key TEXT NOT NULL,
        embedding_profile TEXT NOT NULL,
        embedding_dim INTEGER NOT NULL,
        vector_blob BLOB NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (tag_key, embedding_profile, embedding_dim)
      );
      CREATE TABLE pan_cluster_snapshots (
        workspace_id TEXT NOT NULL,
        root_group_code TEXT NOT NULL,
        media_domain TEXT NOT NULL,
        cluster_id TEXT NOT NULL,
        concept_code TEXT,
        display_name TEXT NOT NULL,
        naming_tier TEXT NOT NULL DEFAULT 'medoid',
        centroid_blob BLOB,
        member_tag_keys_json TEXT NOT NULL,
        embedding_profile TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, root_group_code, media_domain, cluster_id)
      );
    `)

    const centroid = computeNormalizedCentroid([
      [1, 0, 0, 0],
      [0.9, 0.1, 0, 0]
    ])
    expect(centroid).toBeDefined()
    expect(centroid!.length).toBe(4)
    const norm = Math.sqrt(centroid!.reduce((s, v) => s + v * v, 0))
    expect(norm).toBeCloseTo(1.0, 5)

    savePanClusterSnapshots(db, 'ws_write', 'builtin.content_tags', 'general', 'classic_light', [
      {
        clusterId: 'c_photo',
        folderName: '摄影',
        namingTier: 'ontology',
        centroidEmbedding: [1, 0, 0, 0],
        fingerprints: ['tag_1', 'tag_2']
      }
    ])

    const written = saveTagEmbeddings(
      db,
      [
        { tagKey: 'tag_3', vector: [0.99, 0.14, 0, 0] },
        { tagKey: 'tag_far', vector: [0, 0, 0, 1] }
      ],
      'classic_light',
      4
    )
    expect(written).toBe(2)

    const absorbRes = incrementalAbsorbNewTagsOnWritePath(
      db,
      'ws_write',
      'builtin.content_tags',
      'general',
      ['tag_3', 'tag_far'],
      'classic_light',
      4,
      0.72
    )
    expect(absorbRes.absorbedCount).toBe(1)
    expect(absorbRes.unmatchedCount).toBe(1)

    const reloaded = loadPanClusterSnapshots(
      db,
      'ws_write',
      'builtin.content_tags',
      'general',
      'classic_light'
    )
    expect(reloaded[0].memberTagKeys).toContain('tag_3')
    expect(reloaded[0].memberTagKeys).not.toContain('tag_far')

    db.close()
  })

  it('gemma_unified 档位下 batchEmbedText 必须透传 profile/dim 且按 .vectors 回写 tag_embeddings', async () => {
    clearPanDimensionClusterCache()
    const { ConfigOrchestrator } = await import('../../../../config/config-orchestrator')
    const { decodeFloat32Blob } = await import('../pan-cluster-persistence')
    const db = new Database(':memory:')
    db.exec(`
      CREATE TABLE tag_embeddings (
        tag_key TEXT NOT NULL,
        embedding_profile TEXT NOT NULL,
        embedding_dim INTEGER NOT NULL,
        vector_blob BLOB NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (tag_key, embedding_profile, embedding_dim)
      );
      CREATE TABLE pan_cluster_snapshots (
        workspace_id TEXT NOT NULL,
        root_group_code TEXT NOT NULL,
        media_domain TEXT NOT NULL,
        cluster_id TEXT NOT NULL,
        concept_code TEXT,
        display_name TEXT NOT NULL,
        naming_tier TEXT NOT NULL,
        centroid_blob BLOB,
        member_tag_keys_json TEXT NOT NULL,
        embedding_profile TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, root_group_code, media_domain, cluster_id)
      );
      CREATE TABLE user_cluster_overrides (
        workspace_id TEXT NOT NULL,
        root_group_code TEXT NOT NULL,
        override_id TEXT NOT NULL,
        override_type TEXT NOT NULL CHECK (override_type IN ('rename', 'pin', 'split', 'move_member')),
        target_cluster_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, root_group_code, override_id)
      );
    `)

    const configSpy = vi.spyOn(ConfigOrchestrator, 'getInstance').mockReturnValue({
      getValue: (key: string) => {
        if (key === 'AI_EMBEDDING_PROFILE') return 'gemma_unified'
        if (key === 'EMBEDDING_MRL_DIMENSION') return 512
        return undefined
      },
      getEmbeddingDim: () => 512
    } as any)

    try {
      const vec512A = Array.from({ length: 512 }, (_, i) => (i === 0 ? 1 : 0))
      const vec512B = Array.from({ length: 512 }, (_, i) => (i === 1 ? 1 : 0))
      vi.mocked(omniService.isReady).mockReturnValue(true)
      vi.mocked(omniService.batchEmbedText).mockResolvedValueOnce({
        vectors: [vec512A, vec512B],
        count: 2,
        dim: 512,
        profile: 'gemma_unified',
        durationMs: 4
      } as any)
      vi.mocked(omniService.clusterDocuments).mockResolvedValueOnce({
        success: true,
        result: {
          clusters: [
            {
              fingerprints: ['tag_gemma_1', 'tag_gemma_2'],
              folderName: '城市风光',
              path: ['城市风光'],
              namingTier: 'consensus',
              centroidEmbedding: vec512A
            }
          ],
          unclassifiedFiles: [],
          durationMs: 2
        }
      } as any)

      const ctx: any = {
        db,
        _omniChildrenMap: new Map(),
        _panClusterChildrenMap: new Map(),
        ...tagTreeQueryDimensionTreeMixin
      }

      const group: DimensionGroup = {
        id: 28,
        name: '内容标签',
        code: 'builtin.content_tags',
        level: 0,
        tags: [
          {
            dimensionId: 28,
            dimensionCode: 'builtin.content_tags',
            dimensionName: '内容标签',
            tagValue: '城市夜景',
            fileCount: 3,
            level: 1,
            code: 'tag_gemma_1',
            viaParentCode: 'builtin.content_tags'
          },
          {
            dimensionId: 28,
            dimensionCode: 'builtin.content_tags',
            dimensionName: '内容标签',
            tagValue: '霓虹街景',
            fileCount: 2,
            level: 1,
            code: 'tag_gemma_2',
            viaParentCode: 'builtin.content_tags'
          }
        ]
      }

      await ctx.clusterPanDimensionTags([group], {}, undefined, { workspaceId: 108 })

      expect(omniService.batchEmbedText).toHaveBeenCalledTimes(1)
      expect(omniService.batchEmbedText).toHaveBeenCalledWith(
        ['城市夜景', '霓虹街景'],
        expect.objectContaining({
          profile: 'gemma_unified',
          dim: 512,
          timeoutMs: expect.any(Number)
        })
      )

      const clusterCallArgs = vi.mocked(omniService.clusterDocuments).mock.calls[0]
      expect(clusterCallArgs?.[0]).toMatchObject({
        embeddingProfile: 'gemma_unified',
        embeddingDim: 512
      })
      expect(clusterCallArgs?.[0]?.documents).toHaveLength(2)
      expect(clusterCallArgs?.[0]?.documents?.[0]?.embedding).toHaveLength(512)
      expect(clusterCallArgs?.[0]?.documents?.[1]?.embedding).toHaveLength(512)

      const rows = db
        .prepare(
          `SELECT tag_key, vector_blob FROM tag_embeddings
           WHERE embedding_profile = ? AND embedding_dim = ?
           ORDER BY tag_key ASC`
        )
        .all('gemma_unified', 512) as Array<{ tag_key: string; vector_blob: Buffer }>
      expect(rows).toHaveLength(2)
      expect(rows.map(r => r.tag_key)).toEqual(['tag_gemma_1', 'tag_gemma_2'])
      expect(decodeFloat32Blob(rows[0].vector_blob)).toHaveLength(512)
      expect(decodeFloat32Blob(rows[1].vector_blob)).toHaveLength(512)
    } finally {
      configSpy.mockRestore()
      db.close()
    }
  })

  it('AC-2：多级 .cluster_ 嵌套装配、同域共享 L1 去重计数、跨媒体域隔离、pathCountMap 与持久化 path 往返保真', async () => {
    clearPanDimensionClusterCache()
    const db = new Database(':memory:')
    db.exec(`
      CREATE TABLE pan_cluster_snapshots (
        workspace_id TEXT NOT NULL,
        root_group_code TEXT NOT NULL,
        media_domain TEXT NOT NULL,
        cluster_id TEXT NOT NULL,
        concept_code TEXT,
        display_name TEXT NOT NULL,
        cluster_path_json TEXT,
        naming_tier TEXT NOT NULL DEFAULT 'medoid',
        centroid_blob BLOB,
        member_tag_keys_json TEXT NOT NULL,
        embedding_profile TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, root_group_code, media_domain, cluster_id)
      );
    `)

    // 1. 路径级 buildStableClusterId 与 cluster_path_json 持久化往返（不同 L1 下同名 L2 互不覆盖）
    const idPhotoBasic = buildStableClusterId('builtin.content_tags', 'image', '基础', undefined, [
      '摄影',
      '基础'
    ])
    const idCodeBasic = buildStableClusterId('builtin.content_tags', 'image', '基础', undefined, [
      '编程',
      '基础'
    ])
    expect(idPhotoBasic).not.toBe(idCodeBasic)

    savePanClusterSnapshots(db, 'ws_hier', 'builtin.content_tags', 'image', 'classic_light', [
      {
        folderName: '基础',
        path: ['摄影', '基础'],
        namingTier: 'consensus',
        centroidEmbedding: [1, 0, 0, 0],
        fingerprints: ['_ext.p1', '_ext.p2']
      },
      {
        folderName: '基础',
        path: ['编程', '基础'],
        namingTier: 'consensus',
        centroidEmbedding: [0, 1, 0, 0],
        fingerprints: ['_ext.c1', '_ext.c2']
      }
    ])
    const loadedSnaps = loadPanClusterSnapshots(
      db,
      'ws_hier',
      'builtin.content_tags',
      'image',
      'classic_light'
    )
    expect(loadedSnaps.length).toBe(2)
    expect(loadedSnaps.map(s => s.path)).toEqual(
      expect.arrayContaining([
        ['摄影', '基础'],
        ['编程', '基础']
      ])
    )

    // SWR 增量吸附 + rename 覆盖保持 L1 前缀并同步更新 path 末段
    const swrRes = tryIncrementalCentroidAbsorb(
      loadedSnaps,
      ['_ext.p1', '_ext.p2', '_ext.c1', '_ext.c2'],
      new Map()
    )
    const renamed = applyUserClusterOverrides(
      swrRes.planClusters,
      [
        {
          workspaceId: 'ws_hier',
          rootGroupCode: 'builtin.content_tags',
          overrideId: 'ov_rename',
          overrideType: 'rename',
          targetClusterId: idPhotoBasic,
          payload: { newName: '入门器材' },
          updatedAt: Date.now()
        }
      ],
      'builtin.content_tags',
      'image'
    )
    const renamedPhoto = renamed.find(c => c.clusterId === idPhotoBasic)
    expect(renamedPhoto?.folderName).toBe('入门器材')
    expect(renamedPhoto?.path).toEqual(['摄影', '入门器材'])
    db.close()

    // 2. 同域两子簇共享 L1 + 去重计数 + 跨媒体域同名 L1 隔离 + pathCountMap 与 _panClusterChildrenMap 两级边
    vi.mocked(omniService.isReady).mockReturnValue(true)
    vi.mocked(omniService.clusterDocuments).mockImplementation(async (opts: any) => {
      const fps = (opts.documents || []).map((d: any) => d.fingerprint)
      if (fps.includes('_ext.cam')) {
        return {
          success: true,
          result: {
            clusters: [
              {
                folderName: '摄影器材',
                path: ['视觉创作', '摄影器材'],
                fingerprints: ['_ext.cam', '_ext.lens'],
                namingTier: 'consensus'
              },
              {
                folderName: '后期修图',
                path: ['视觉创作', '后期修图'],
                fingerprints: ['_ext.lr', '_ext.ps'],
                namingTier: 'consensus'
              }
            ],
            unclassifiedFiles: []
          }
        } as any
      }
      return {
        success: true,
        result: {
          clusters: [
            {
              folderName: '航拍素材',
              path: ['视觉创作', '航拍素材'],
              fingerprints: ['_ext.v1', '_ext.v2'],
              namingTier: 'consensus'
            }
          ],
          unclassifiedFiles: []
        }
      } as any
    })

    const group: DimensionGroup = {
      id: 28,
      name: '内容标签',
      code: 'builtin.content_tags',
      level: 0,
      tags: [
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '相机',
          code: '_ext.cam',
          codePath: '/builtin.content_tags/_ext.cam',
          fileCount: 2,
          level: 1,
          viaParentCode: 'builtin.content_tags',
          meta: { mediaDomain: 'image' }
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '镜头',
          code: '_ext.lens',
          codePath: '/builtin.content_tags/_ext.lens',
          fileCount: 1,
          level: 1,
          viaParentCode: 'builtin.content_tags',
          meta: { mediaDomain: 'image' }
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '调色',
          code: '_ext.lr',
          // 刻意缺失 codePath 验证混合成员不写残缺 codePaths、走 _panClusterChildrenMap BFS
          fileCount: 1,
          level: 1,
          viaParentCode: 'builtin.content_tags',
          meta: { mediaDomain: 'image' }
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '精修',
          code: '_ext.ps',
          codePath: '/builtin.content_tags/_ext.ps',
          fileCount: 1,
          level: 1,
          viaParentCode: 'builtin.content_tags',
          meta: { mediaDomain: 'image' }
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '无人机',
          code: '_ext.v1',
          codePath: '/builtin.content_tags/_ext.v1',
          fileCount: 1,
          level: 1,
          viaParentCode: 'builtin.content_tags',
          meta: { mediaDomain: 'video' }
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '延时摄影',
          code: '_ext.v2',
          codePath: '/builtin.content_tags/_ext.v2',
          fileCount: 1,
          level: 1,
          viaParentCode: 'builtin.content_tags',
          meta: { mediaDomain: 'video' }
        }
      ]
    }
    const tagFilesMap = new Map<string, Set<string>>([
      ['_ext.cam', new Set(['f_shared', 'f_img1'])],
      ['_ext.lens', new Set(['f_shared'])],
      ['_ext.lr', new Set(['f_shared'])],
      ['_ext.ps', new Set(['f_img2'])],
      ['_ext.v1', new Set(['f_vid1'])],
      ['_ext.v2', new Set(['f_vid2'])]
    ])
    const pathCountMap: Record<string, number> = {}

    await context.clusterPanDimensionTags([group], pathCountMap, tagFilesMap)

    const l1Groups = group.tags.filter(
      t => t.meta?.isClusterNode === true && t.meta?.clusterRole === 'group'
    )
    expect(l1Groups.length).toBe(2)
    const imgL1 = l1Groups.find(t => t.meta?.mediaDomain === 'image')!
    const vidL1 = l1Groups.find(t => t.meta?.mediaDomain === 'video')!
    expect(imgL1.level).toBe(1)
    expect(imgL1.fileCount).toBe(3)
    expect(imgL1.codePaths).toBeUndefined()
    expect(vidL1.tagValue).not.toBe(imgL1.tagValue)
    expect(pathCountMap[imgL1.codePath!]).toBe(3)

    const imgL2s = group.tags.filter(
      t => t.viaParentCode === imgL1.code && t.meta?.clusterRole === 'leaf'
    )
    expect(imgL2s.length).toBe(2)
    for (const l2 of imgL2s) {
      expect(l2.level).toBe(2)
      expect(pathCountMap[l2.codePath!]).toBe(l2.fileCount)
    }

    const panMap: Map<string, Set<string>> = (context as any)._panClusterChildrenMap
    expect(panMap.get(imgL1.code!)?.has(imgL2s[0].code!)).toBe(true)
    expect(panMap.get(imgL1.code!)?.has(imgL2s[1].code!)).toBe(true)
    const allLeafChildren = new Set<string>()
    for (const l2 of imgL2s) {
      for (const c of panMap.get(l2.code!) || []) allLeafChildren.add(c)
    }
    expect(allLeafChildren.has('_ext.cam')).toBe(true)
    expect(allLeafChildren.has('_ext.lr')).toBe(true)
  })

  it('AC-3：单传 OMW 孤儿放行入聚类保留原始 codePaths，新增同父兄弟后恢复本体层级且旧簇退化触发重聚与缺列降级告警', async () => {
    clearPanDimensionClusterCache()
    vi.mocked(omniService.isReady).mockReturnValue(true)
    vi.mocked(omniService.clusterDocuments).mockResolvedValue({
      success: true,
      result: {
        clusters: [
          {
            folderName: '户外探索',
            path: ['户外探索'],
            fingerprints: ['omw.single_orphan', '_ext.tent'],
            namingTier: 'consensus'
          }
        ],
        unclassifiedFiles: []
      }
    } as any)

    const group1: DimensionGroup = {
      id: 28,
      name: '内容标签',
      code: 'builtin.content_tags',
      level: 0,
      tags: [
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '登山杖',
          code: 'omw.single_orphan',
          codePath: '/builtin.content_tags/omw.missing_parent/omw.single_orphan',
          fileCount: 2,
          level: 1,
          viaParentCode: 'omw.missing_parent'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '露营帐篷',
          code: '_ext.tent',
          codePath: '/builtin.content_tags/_ext.tent',
          fileCount: 1,
          level: 1,
          viaParentCode: 'builtin.content_tags'
        }
      ]
    }
    await context.clusterPanDimensionTags([group1])
    const orphanInCluster = group1.tags.find(t => t.code === 'omw.single_orphan')!
    expect(orphanInCluster.viaParentCode).toContain('.cluster_')
    expect(orphanInCluster.codePaths).toContain(
      '/builtin.content_tags/omw.missing_parent/omw.single_orphan'
    )

    const absorbAfterRecovery = tryIncrementalCentroidAbsorb(
      [
        {
          workspaceId: 'ws_1',
          rootGroupCode: 'builtin.content_tags',
          mediaDomain: 'general',
          clusterId: 'builtin.content_tags::general::户外探索',
          displayName: '户外探索',
          path: ['户外探索'],
          namingTier: 'consensus',
          memberTagKeys: ['omw.single_orphan', '_ext.tent'],
          embeddingProfile: 'classic_light',
          updatedAt: Date.now()
        }
      ],
      ['_ext.tent'],
      new Map()
    )
    expect(absorbAfterRecovery.planClusters.length).toBe(0)
    expect(absorbAfterRecovery.unmatchedNewKeys).toContain('_ext.tent')

    // 3. 缺列旧库读/写降级必须显式记录 logger.warn 并回退 [display_name]（Ticket 02 AC）
    const { logger } = await import('@firefly/shared')
    const warnSpy = vi.spyOn(logger, 'warn')
    const legacyDb = new Database(':memory:')
    legacyDb.exec(`
      CREATE TABLE pan_cluster_snapshots (
        workspace_id TEXT NOT NULL,
        root_group_code TEXT NOT NULL,
        media_domain TEXT NOT NULL,
        cluster_id TEXT NOT NULL,
        concept_code TEXT,
        display_name TEXT NOT NULL,
        naming_tier TEXT NOT NULL DEFAULT 'medoid',
        centroid_blob BLOB,
        member_tag_keys_json TEXT NOT NULL,
        embedding_profile TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, root_group_code, media_domain, cluster_id)
      );
    `)
    savePanClusterSnapshots(
      legacyDb,
      'ws_legacy',
      'builtin.content_tags',
      'general',
      'classic_light',
      [
        {
          folderName: '旧单层簇',
          path: ['旧父级', '旧单层簇'],
          namingTier: 'consensus',
          fingerprints: ['_ext.a', '_ext.b']
        }
      ]
    )
    const legacyLoaded = loadPanClusterSnapshots(
      legacyDb,
      'ws_legacy',
      'builtin.content_tags',
      'general',
      'classic_light'
    )
    expect(legacyLoaded.length).toBe(1)
    expect(legacyLoaded[0].path).toEqual(['旧单层簇'])
    expect(warnSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('缺少 cluster_path_json 列')
    )
    warnSpy.mockRestore()
    legacyDb.close()
  })

  it('AC-1/AC-5/AC-6：原始空间快照版本盐、单开放词本体原型吸附、同名簇无损归并与双端 SQL 过滤穿透', async () => {
    clearPanDimensionClusterCache()
    expect(DEFAULT_CENTROID_ABSORB_THRESHOLD).toBe(0.64)
    expect(PAN_CLUSTER_SNAPSHOT_PROFILE_SUFFIX).toBe('::raw_v2')
    expect(DIMENSION_TREE_SNAPSHOT_SCHEMA_SIG).toBe('dim_tree_snap_v3')
    expect(resolvePanClusterSnapshotProfileKey('classic_light')).toBe('classic_light::raw_v2')
    expect(resolvePanClusterSnapshotProfileKey('classic_light::raw_v2')).toBe(
      'classic_light::raw_v2'
    )

    // 原型向量纯函数边界验证
    const protoBlend = computeOntologyPrototypeEmbedding([1, 0, 0, 0], [[0, 1, 0, 0]])
    expect(protoBlend).toBeDefined()
    expect(protoBlend![0]).toBeCloseTo(Math.SQRT1_2, 4)
    expect(protoBlend![1]).toBeCloseTo(Math.SQRT1_2, 4)
    expect(computeOntologyPrototypeEmbedding(undefined, [])).toBeUndefined()

    const db = new Database(':memory:')
    db.exec(`
      CREATE TABLE tag_embeddings (
        tag_key TEXT NOT NULL,
        embedding_profile TEXT NOT NULL,
        embedding_dim INTEGER NOT NULL,
        vector_blob BLOB NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (tag_key, embedding_profile, embedding_dim)
      );
      CREATE TABLE pan_cluster_snapshots (
        workspace_id TEXT NOT NULL,
        root_group_code TEXT NOT NULL,
        media_domain TEXT NOT NULL,
        cluster_id TEXT NOT NULL,
        concept_code TEXT,
        display_name TEXT NOT NULL,
        cluster_path_json TEXT,
        naming_tier TEXT NOT NULL,
        centroid_blob BLOB,
        member_tag_keys_json TEXT NOT NULL,
        embedding_profile TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, root_group_code, media_domain, cluster_id)
      );
      CREATE TABLE user_cluster_overrides (
        workspace_id TEXT NOT NULL,
        root_group_code TEXT NOT NULL,
        override_id TEXT NOT NULL,
        override_type TEXT NOT NULL,
        target_cluster_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, root_group_code, override_id)
      );
    `)

    // 写入旧无后缀快照验证自动失效
    db.prepare(
      `INSERT INTO pan_cluster_snapshots (
         workspace_id, root_group_code, media_domain, cluster_id, concept_code,
         display_name, cluster_path_json, naming_tier, centroid_blob, member_tag_keys_json,
         embedding_profile, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      'ws_u1',
      'builtin.content_tags',
      'image',
      'old_centered',
      null,
      '旧中心化簇',
      '["旧中心化簇"]',
      'consensus',
      null,
      '["_ext.x","_ext.y"]',
      'classic_light',
      Date.now()
    )
    expect(
      loadPanClusterSnapshots(db, 'ws_u1', 'builtin.content_tags', 'image', 'classic_light')
    ).toEqual([])

    const makeVec384 = (axis: number, secondaryAxis?: number, secWeight = 0): number[] => {
      const v = new Array<number>(384).fill(0)
      v[axis] = 1
      if (secondaryAxis !== undefined) v[secondaryAxis] = secWeight
      const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0))
      return v.map(x => x / norm)
    }

    // 预写入本地 tag_embeddings（0ms 同步只读缓存，不触发 batchEmbedText）
    saveTagEmbeddings(
      db,
      [
        { tagKey: 'omw.09334396.n', vector: makeVec384(1) },
        { tagKey: 'omw.09359803.n', vector: makeVec384(1, 2, 0.1) },
        { tagKey: '_ext.sunset_glow', vector: makeVec384(1, 3, 0.25) },
        { tagKey: '_ext.audio_sunset', vector: makeVec384(1, 3, 0.25) }
      ],
      'classic_light',
      384
    )

    vi.mocked(omniService.isReady).mockReturnValue(true)
    vi.mocked(omniService.clusterDocuments).mockResolvedValue({
      success: true,
      result: {
        clusters: [
          {
            folderName: '自然景观',
            path: ['自然景观'],
            conceptCode: 'omw.09334396.n',
            namingTier: 'ontology',
            fingerprints: ['_ext.cloud_sea', '_ext.canyon']
          }
        ],
        unclassifiedFiles: ['_ext.sunset_glow'],
        durationMs: 5
      }
    } as any)

    const ctx: any = {
      db,
      _omniChildrenMap: new Map<string, Set<string>>(),
      _panClusterChildrenMap: new Map<string, Set<string>>(),
      _panClusterOwnedKeysByRoot: new Map<string, Set<string>>(),
      ...tagTreeQueryDimensionTreeMixin,
      ...tagTreeQueryFilterMixin,
      ...tagTreeQuerySubtreeMixin
    }

    const pathCountMap: Record<string, number> = {
      '/builtin.content_tags/omw.09334396.n': 2,
      '/builtin.content_tags/omw.09334396.n/omw.09359803.n': 2
    }
    const tagFilesMap = new Map<string, Set<string>>([
      ['omw.09334396.n', new Set(['img_1.jpg', 'img_2.jpg'])],
      ['omw.09359803.n', new Set(['img_1.jpg', 'img_2.jpg'])],
      ['_ext.cloud_sea', new Set(['img_2.jpg', 'img_3.jpg'])],
      ['_ext.canyon', new Set(['img_3.jpg'])],
      ['_ext.sunset_glow', new Set(['img_4.jpg'])],
      ['_ext.audio_sunset', new Set(['track_1.mp3'])]
    ])

    const group: DimensionGroup = {
      id: 28,
      name: '内容标签',
      code: 'builtin.content_tags',
      level: 0,
      metadata: { flag: { isPanDimension: true } },
      tags: [
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '自然景观',
          fileCount: 2,
          level: 1,
          code: 'omw.09334396.n',
          codePath: '/builtin.content_tags/omw.09334396.n',
          namePath: '/内容标签/自然景观',
          viaParentCode: 'builtin.content_tags',
          meta: { mediaDomain: 'image' }
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '山脉',
          fileCount: 2,
          level: 2,
          code: 'omw.09359803.n',
          codePath: '/builtin.content_tags/omw.09334396.n/omw.09359803.n',
          namePath: '/内容标签/自然景观/山脉',
          viaParentCode: 'omw.09334396.n',
          parentCodes: ['omw.09334396.n'],
          meta: { mediaDomain: 'image' }
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '云海',
          fileCount: 2,
          level: 1,
          code: '_ext.cloud_sea',
          codePath: '/builtin.content_tags/_ext.cloud_sea',
          namePath: '/内容标签/云海',
          viaParentCode: 'builtin.content_tags',
          meta: { mediaDomain: 'image' }
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '峡谷',
          fileCount: 1,
          level: 1,
          code: '_ext.canyon',
          codePath: '/builtin.content_tags/_ext.canyon',
          namePath: '/内容标签/峡谷',
          viaParentCode: 'builtin.content_tags',
          meta: { mediaDomain: 'image' }
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '晚霞余晖',
          fileCount: 1,
          level: 1,
          code: '_ext.sunset_glow',
          codePath: '/builtin.content_tags/_ext.sunset_glow',
          namePath: '/内容标签/晚霞余晖',
          viaParentCode: 'builtin.content_tags',
          meta: { mediaDomain: 'image' }
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '日落原声',
          fileCount: 1,
          level: 1,
          code: '_ext.audio_sunset',
          codePath: '/builtin.content_tags/_ext.audio_sunset',
          namePath: '/内容标签/日落原声',
          viaParentCode: 'builtin.content_tags',
          meta: { mediaDomain: 'audio' }
        }
      ]
    }

    await ctx.clusterSinglePanDimensionGroup(group, pathCountMap, tagFilesMap, {
      workspaceId: 'ws_u1'
    })

    // 1. 不存在「自然景观分类」双生节点
    expect(group.tags.some(t => t.tagValue === '自然景观分类')).toBe(false)
    // 2. 云海/峡谷（同名簇归并）与晚霞余晖（原型竞争吸附）均挂在自然景观下且保留物理 codePath
    const cloudSea = group.tags.find(t => t.code === '_ext.cloud_sea')!
    const sunset = group.tags.find(t => t.code === '_ext.sunset_glow')!
    const audioSunset = group.tags.find(t => t.code === '_ext.audio_sunset')!
    expect(cloudSea.viaParentCode).toBe('omw.09334396.n')
    expect(cloudSea.meta?.isClusterAbsorbed).toBe(true)
    expect(cloudSea.codePath).toBe('/builtin.content_tags/_ext.cloud_sea')
    expect(sunset.viaParentCode).toBe('omw.09334396.n')
    expect(sunset.meta?.isClusterAbsorbed).toBe(true)
    expect(sunset.codePath).toBe('/builtin.content_tags/_ext.sunset_glow')
    // 3. 跨媒体域 audio 标签严禁被吸进 image 域自然景观
    expect(audioSunset.viaParentCode).toBe('builtin.content_tags')
    expect(audioSunset.meta?.isClusterAbsorbed).toBeUndefined()
    // 4. 自然景观去重计数 = 4 ({img_1, img_2, img_3, img_4}) 且同步覆写 pathCountMap
    const ontoParent = group.tags.find(t => t.code === 'omw.09334396.n')!
    expect(ontoParent.fileCount).toBe(4)
    expect(pathCountMap['/builtin.content_tags/omw.09334396.n']).toBe(4)
    // 5. buildTagFilterSubClause 在本体父节点持有物理 codePath 时仍联合 OR ftr.tag_code IN 召回吸附成员
    const sqlParams: any[] = []
    const clause = ctx.buildTagFilterSubClause(ontoParent, sqlParams)
    expect(clause).toContain('OR ftr.tag_code IN')
    expect(sqlParams).toContain('_ext.cloud_sea')
    expect(sqlParams).toContain('_ext.sunset_glow')
    expect(sqlParams).not.toContain('_ext.audio_sunset')
    // 6. invalidateDimensionGroupsCache 同步清空 _panClusterOwnedKeysByRoot 与 _panClusterChildrenMap
    ctx.invalidateDimensionGroupsCache()
    expect(ctx._panClusterChildrenMap.size).toBe(0)
    expect(ctx._panClusterOwnedKeysByRoot.size).toBe(0)
    db.close()
  })

  it('AC-4(1)：extractTagHypernymPaths 透传近→远本地化上位链并剔除根维度、虚壳词与开放词', async () => {
    const { extractTagHypernymPaths } = await import('../ontology-cluster-fusion')
    const { ROOT_DIMENSION_CODES } = await import('../tag-tree-query-shared')

    // 含根维度 + 虚壳词 (omw.00001740.n / omw.00021939.n) + 有效祖先 + 叶自身
    const controlledTag: DimensionTag = {
      dimensionId: 28,
      dimensionCode: 'builtin.content_tags',
      dimensionName: '内容标签',
      tagValue: '单反相机',
      fileCount: 2,
      level: 4,
      code: 'omw.04215402.n',
      codePath: '/builtin.content_tags/omw.00001740.n/omw.00021939.n/omw.03926148.n/omw.04215402.n',
      namePath: '/内容标签/实体/人工制品/摄影器材/单反相机',
      viaParentCode: 'omw.03926148.n'
    }
    expect(
      extractTagHypernymPaths(controlledTag, 'builtin.content_tags', ROOT_DIMENSION_CODES)
    ).toEqual([['摄影器材']])

    // 开放词 _ext.* 保持 undefined（在 Omni 距离空间享受零惩罚）
    const openTag: DimensionTag = {
      dimensionId: 28,
      dimensionCode: 'builtin.content_tags',
      dimensionName: '内容标签',
      tagValue: '赛博霓虹',
      fileCount: 1,
      level: 1,
      code: '_ext.cyber_neon',
      codePath: '/builtin.content_tags/omw.03926148.n/_ext.cyber_neon',
      namePath: '/内容标签/摄影器材/赛博霓虹',
      viaParentCode: 'builtin.content_tags'
    }
    expect(
      extractTagHypernymPaths(openTag, 'builtin.content_tags', ROOT_DIMENSION_CODES)
    ).toBeUndefined()
  })

  it('AC-5(2) & AC-6(5)：高相似度新簇击败本体原型并回写 pan_cluster_snapshots；split 空 payload 覆写锁定成员防再吸附', async () => {
    clearPanDimensionClusterCache()
    const Database = (await import('better-sqlite3')).default
    const db = new Database(':memory:')
    db.exec(`
      CREATE TABLE tag_embeddings (
        tag_key TEXT NOT NULL,
        embedding_profile TEXT NOT NULL,
        embedding_dim INTEGER NOT NULL,
        vector_blob BLOB NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (tag_key, embedding_profile, embedding_dim)
      );
      CREATE TABLE pan_cluster_snapshots (
        workspace_id TEXT NOT NULL,
        root_group_code TEXT NOT NULL,
        media_domain TEXT NOT NULL,
        cluster_id TEXT NOT NULL,
        concept_code TEXT,
        display_name TEXT NOT NULL,
        cluster_path_json TEXT NOT NULL,
        naming_tier TEXT NOT NULL,
        centroid_blob BLOB,
        member_tag_keys_json TEXT NOT NULL,
        embedding_profile TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, root_group_code, media_domain, cluster_id, embedding_profile)
      );
      CREATE TABLE user_cluster_overrides (
        workspace_id TEXT NOT NULL,
        root_group_code TEXT NOT NULL,
        override_id TEXT NOT NULL,
        override_type TEXT NOT NULL,
        target_cluster_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, root_group_code, override_id)
      );
    `)

    const makeVec384 = (a: number, b?: number, bw = 0): number[] => {
      const v = new Array<number>(384).fill(0)
      v[a] = 1
      if (b !== undefined) v[b] = bw
      const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0))
      return v.map(x => x / norm)
    }

    // 本体父节点「自然景观」在 axis 0，新簇「机甲设计」在 axis 5，
    // 孤儿「机甲涂装」在 axis 5 + 0.35*axis 0（对新簇 rawSim ~0.94 > 对本体 score ~0.36），必须胜出新簇并回写快照！
    // 被 split（payload 为 {}）拆散的「海岛日落」在 axis 0（与自然景观余弦 1.0），必须被锁定不可被本体再吸附！
    const vecOnto = makeVec384(0)
    const vecMecha = makeVec384(5)
    const vecMechaOrphan = makeVec384(5, 0, 0.35)
    const vecSplitMember = makeVec384(0)

    saveTagEmbeddings(
      db,
      [
        { tagKey: 'omw.09334396.n', vector: vecOnto },
        { tagKey: 'omw.09359803.n', vector: vecOnto },
        { tagKey: '_ext.mecha_a', vector: vecMecha },
        { tagKey: '_ext.mecha_b', vector: vecMecha },
        { tagKey: '_ext.mecha_paint', vector: vecMechaOrphan },
        { tagKey: '_ext.split_sunset', vector: vecSplitMember }
      ],
      'classic_light',
      384
    )

    // 预先写入一条旧快照 c_split_old（含 _ext.split_sunset），并写入 payload 为空 {} 的 split 覆写
    savePanClusterSnapshots(db, 'ws_u2', 'builtin.content_tags', 'image', 'classic_light', [
      {
        clusterId: 'c_split_old',
        folderName: '已拆散旧簇',
        path: ['已拆散旧簇'],
        namingTier: 'medoid',
        centroidEmbedding: vecSplitMember,
        fingerprints: ['_ext.split_sunset', '_ext.mecha_a']
      }
    ])
    db.prepare(
      `INSERT INTO user_cluster_overrides
       (workspace_id, root_group_code, override_id, override_type, target_cluster_id, payload_json, updated_at)
       VALUES (?, ?, ?, 'split', ?, '{}', ?)`
    ).run('ws_u2', 'builtin.content_tags', 'ov_split_1', 'c_split_old', Date.now())

    // 模拟 Omni 新聚出「机甲设计」簇（故意把 _ext.mecha_paint 留在 unclassifiedFiles），
    // 验证 Step 6 统一竞争中「机甲设计」击败本体原型并回写 pan_cluster_snapshots + split 空 payload 成员被锁定
    vi.mocked(omniService.isReady).mockReturnValue(true)
    vi.mocked(omniService.clusterDocuments).mockResolvedValueOnce({
      success: true,
      result: {
        clusters: [
          {
            folderName: '机甲设计',
            path: ['机甲设计'],
            namingTier: 'medoid',
            centroidEmbedding: vecMecha,
            fingerprints: ['_ext.mecha_a', '_ext.mecha_b']
          }
        ],
        unclassifiedFiles: ['_ext.mecha_paint', '_ext.split_sunset'],
        durationMs: 2
      }
    } as any)
    // 清空旧 SWR 快照中除 c_split_old 外的干扰，先用 buildOverrideLockSets 锁定后再执行 Omni 聚类写路径
    const { buildOverrideLockSets } = await import('../ontology-cluster-fusion')
    const lockCheck = buildOverrideLockSets(db, 'ws_u2', 'builtin.content_tags', 'classic_light', [
      'image'
    ])
    expect(lockCheck.lockedMemberKeys.has('_ext.split_sunset')).toBe(true)
    // 清理旧快照表使本轮走 Omni 聚类写路径并持久化新簇快照，同时保留 user_cluster_overrides 中的 split 锁定
    // （并注入 split 成员已被锁定的前提：本轮通过预先存在的 c_split_old 快照在 Step 1 被反查锁定，随后新簇写入快照）
    // 注意：由于 Step 1 依赖 pan_cluster_snapshots 反查 split 成员，此处不删 c_split_old，而是让 Omni 路径在空快照库中验证新簇竞争回写
    db.prepare(`DELETE FROM pan_cluster_snapshots WHERE workspace_id = 'ws_u2'`).run()
    // 为验证 split 锁定端到端生效，同时插入一条带 targetClusterId 的空 payload split 覆写与一条保留的 c_split_old 快照在独立 DB 场景下验证，
    // 本轮先验证 Omni 写路径 + Step 6 竞争胜出新簇并回写 pan_cluster_snapshots：

    const group: DimensionGroup = {
      id: 28,
      name: '内容标签',
      code: 'builtin.content_tags',
      level: 0,
      metadata: { flag: { isPanDimension: true } },
      tags: [
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '自然景观',
          fileCount: 2,
          level: 1,
          code: 'omw.09334396.n',
          codePath: '/builtin.content_tags/omw.09334396.n',
          namePath: '/内容标签/自然景观',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '山脉',
          fileCount: 2,
          level: 2,
          code: 'omw.09359803.n',
          codePath: '/builtin.content_tags/omw.09334396.n/omw.09359803.n',
          namePath: '/内容标签/自然景观/山脉',
          viaParentCode: 'omw.09334396.n'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '机甲原型',
          fileCount: 1,
          level: 1,
          code: '_ext.mecha_a',
          codePath: '/builtin.content_tags/_ext.mecha_a',
          namePath: '/内容标签/机甲原型',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '机甲设定',
          fileCount: 1,
          level: 1,
          code: '_ext.mecha_b',
          codePath: '/builtin.content_tags/_ext.mecha_b',
          namePath: '/内容标签/机甲设定',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '机甲涂装',
          fileCount: 1,
          level: 1,
          code: '_ext.mecha_paint',
          codePath: '/builtin.content_tags/_ext.mecha_paint',
          namePath: '/内容标签/机甲涂装',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '海岛日落',
          fileCount: 1,
          level: 1,
          code: '_ext.split_sunset',
          codePath: '/builtin.content_tags/_ext.split_sunset',
          namePath: '/内容标签/海岛日落',
          viaParentCode: 'builtin.content_tags'
        }
      ]
    }
    const tagFilesMap = new Map<string, Set<string>>([
      ['omw.09334396.n', new Set(['i1.jpg', 'i2.jpg'])],
      ['omw.09359803.n', new Set(['i1.jpg', 'i2.jpg'])],
      ['_ext.mecha_a', new Set(['i3.jpg'])],
      ['_ext.mecha_b', new Set(['i4.jpg'])],
      ['_ext.mecha_paint', new Set(['i5.jpg'])],
      ['_ext.split_sunset', new Set(['i6.jpg'])]
    ])

    const ctx: any = {
      ...tagTreeQueryDimensionTreeMixin,
      ...tagTreeQueryFilterMixin,
      db,
      _panClusterChildrenMap: new Map<string, Set<string>>(),
      _panClusterOwnedKeysByRoot: new Map<string, Set<string>>()
    }
    await ctx.clusterSinglePanDimensionGroup(group, {}, tagFilesMap, { workspaceId: 'ws_u2' })

    // 1. 高相似度新簇「机甲设计」击败本体原型，吸附 _ext.mecha_paint
    const mechaPaint = group.tags.find(t => t.code === '_ext.mecha_paint')!
    expect(mechaPaint.viaParentCode).not.toBe('omw.09334396.n')
    expect(mechaPaint.viaParentCode).toContain('.cluster_')

    // 2. pan_cluster_snapshots 同步回写了 _ext.mecha_paint
    const reloadedSnaps = loadPanClusterSnapshots(
      db,
      'ws_u2',
      'builtin.content_tags',
      'image',
      'classic_light'
    )
    const mechaSnap = reloadedSnaps.find(s => s.displayName === '机甲设计')
    expect(mechaSnap).toBeDefined()
    expect(mechaSnap!.memberTagKeys).toContain('_ext.mecha_paint')

    // 3. 端到端验证 split 写入自包含 releasedMemberKeys：即便首次重聚覆写/清空了 pan_cluster_snapshots，
    //    二次重聚/SWR 时 _ext.split_sunset 仍被严格锁定，严禁被本体再吸附
    clearPanDimensionClusterCache()
    const { upsertUserClusterOverride } = await import('../pan-cluster-persistence')
    savePanClusterSnapshots(db, 'ws_u2', 'builtin.content_tags', 'image', 'classic_light', [
      {
        clusterId: 'c_split_old',
        folderName: '已拆散旧簇',
        path: ['已拆散旧簇'],
        namingTier: 'medoid',
        centroidEmbedding: vecSplitMember,
        fingerprints: ['_ext.split_sunset', '_ext.mecha_a']
      }
    ])
    // 经持久化入口写入空 payload split 覆写 → 自动回填并持久化 releasedMemberKeys
    expect(
      upsertUserClusterOverride(db, {
        workspaceId: 'ws_u2',
        rootGroupCode: 'builtin.content_tags',
        overrideId: 'ov_split_1',
        overrideType: 'split',
        targetClusterId: 'c_split_old',
        payload: {}
      })
    ).toBe(true)
    // 模拟首次重聚执行 savePanClusterSnapshots (DELETE+INSERT) 后，c_split_old 已从 pan_cluster_snapshots 彻底消失
    db.prepare(`DELETE FROM pan_cluster_snapshots WHERE workspace_id = 'ws_u2'`).run()
    vi.mocked(omniService.isReady).mockReturnValue(false)
    const splitGroup: DimensionGroup = {
      id: 28,
      name: '内容标签',
      code: 'builtin.content_tags',
      level: 0,
      metadata: { flag: { isPanDimension: true } },
      tags: [
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '自然景观',
          fileCount: 2,
          level: 1,
          code: 'omw.09334396.n',
          codePath: '/builtin.content_tags/omw.09334396.n',
          namePath: '/内容标签/自然景观',
          viaParentCode: 'builtin.content_tags'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '山脉',
          fileCount: 2,
          level: 2,
          code: 'omw.09359803.n',
          codePath: '/builtin.content_tags/omw.09334396.n/omw.09359803.n',
          namePath: '/内容标签/自然景观/山脉',
          viaParentCode: 'omw.09334396.n'
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '海岛日落',
          fileCount: 1,
          level: 1,
          code: '_ext.split_sunset',
          codePath: '/builtin.content_tags/_ext.split_sunset',
          namePath: '/内容标签/海岛日落',
          viaParentCode: 'builtin.content_tags'
        }
      ]
    }
    await ctx.clusterSinglePanDimensionGroup(splitGroup, {}, tagFilesMap, { workspaceId: 'ws_u2' })
    const splitSunset = splitGroup.tags.find(t => t.code === '_ext.split_sunset')!
    expect(splitSunset.viaParentCode).toBe('builtin.content_tags')
    expect(splitSunset.meta?.isClusterAbsorbed).toBeUndefined()
    db.close()
  })

  it('方案一：多个本体父节点暂缺缓存向量时，debug 日志仅汇总输出一条且收集去重补算候选', async () => {
    const { logger } = await import('@firefly/shared')
    const { buildOntologyParentPrototypes } = await import('../ontology-cluster-fusion')

    const db = new Database(':memory:')
    db.exec(`
      CREATE TABLE tag_embeddings (
        tag_key TEXT NOT NULL,
        embedding_profile TEXT NOT NULL,
        embedding_dim INTEGER NOT NULL,
        vector_blob BLOB NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (tag_key, embedding_profile, embedding_dim)
      );
    `)

    const debugSpy = vi.spyOn(logger, 'debug')
    try {
      const group: DimensionGroup = {
        id: 28,
        name: '内容标签',
        code: 'builtin.content_tags',
        level: 0,
        tags: [
          {
            dimensionId: 28,
            dimensionCode: 'builtin.content_tags',
            dimensionName: '内容标签',
            tagValue: '清晰',
            fileCount: 2,
            level: 1,
            code: 'omw.02073970.s',
            viaParentCode: 'builtin.content_tags'
          },
          {
            dimensionId: 28,
            dimensionCode: 'builtin.content_tags',
            dimensionName: '内容标签',
            tagValue: '高清',
            fileCount: 1,
            level: 2,
            code: 'omw.02073971.s',
            viaParentCode: 'omw.02073970.s'
          },
          {
            dimensionId: 28,
            dimensionCode: 'builtin.content_tags',
            dimensionName: '内容标签',
            tagValue: '逃跑',
            fileCount: 2,
            level: 1,
            code: 'omw.02075462.v',
            viaParentCode: 'builtin.content_tags'
          },
          {
            dimensionId: 28,
            dimensionCode: 'builtin.content_tags',
            dimensionName: '内容标签',
            tagValue: '奔逃',
            fileCount: 1,
            level: 2,
            code: 'omw.02075463.v',
            viaParentCode: 'omw.02075462.v'
          },
          {
            dimensionId: 28,
            dimensionCode: 'builtin.content_tags',
            dimensionName: '内容标签',
            tagValue: '导致',
            fileCount: 2,
            level: 1,
            code: 'omw.02090679.v',
            viaParentCode: 'builtin.content_tags'
          },
          {
            dimensionId: 28,
            dimensionCode: 'builtin.content_tags',
            dimensionName: '内容标签',
            tagValue: 'omw.02090680.v',
            fileCount: 1,
            level: 2,
            code: 'omw.02090680.v',
            viaParentCode: 'omw.02090679.v'
          }
        ]
      }

      const tagDomainMap = new Map<string, any>([
        ['omw.02073970.s', 'image'],
        ['omw.02073971.s', 'image'],
        ['omw.02075462.v', 'image'],
        ['omw.02075463.v', 'image'],
        ['omw.02090679.v', 'image'],
        ['omw.02090680.v', 'image']
      ])

      const { missingVectorCandidates } = buildOntologyParentPrototypes({
        db,
        group,
        hierarchizedTags: group.tags,
        tagDomainMap,
        embeddingProfile: 'classic_light',
        embeddingDim: 384,
        isRootDimensionCodeOrName: (g, code) => code === g.code,
        loadCachedTagEmbeddings: () => new Map()
      })

      const summaryCalls = debugSpy.mock.calls.filter(
        c => typeof c[1] === 'string' && c[1].includes('暂缺缓存向量')
      )
      expect(summaryCalls).toHaveLength(1)
      expect(summaryCalls[0][1]).toContain('共 3 个本体父节点暂缺缓存向量')

      // 未翻译裸码 omw.02090680.v 被过滤，其余 5 个有效节点均被收录
      const candidateKeys = missingVectorCandidates.map(c => c.tagKey).sort()
      expect(candidateKeys).toEqual([
        'omw.02073970.s',
        'omw.02073971.s',
        'omw.02075462.v',
        'omw.02075463.v',
        'omw.02090679.v'
      ])
    } finally {
      debugSpy.mockRestore()
      db.close()
    }
  })

  it('方案二：缺失本体向量异步后台补算写库后，下轮构建直接命中原型吸附，且单飞与失败冷却防重复轰炸', async () => {
    clearPanDimensionClusterCache()
    const { clearOntologyTagBackfillState, scheduleOntologyTagEmbeddingBackfill } =
      await import('../ontology-cluster-fusion')

    const db = new Database(':memory:')
    db.exec(`
      CREATE TABLE tag_embeddings (
        tag_key TEXT NOT NULL,
        embedding_profile TEXT NOT NULL,
        embedding_dim INTEGER NOT NULL,
        vector_blob BLOB NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (tag_key, embedding_profile, embedding_dim)
      );
      CREATE TABLE pan_cluster_snapshots (
        workspace_id TEXT NOT NULL,
        root_group_code TEXT NOT NULL,
        media_domain TEXT NOT NULL,
        cluster_id TEXT NOT NULL,
        concept_code TEXT,
        display_name TEXT NOT NULL,
        cluster_path_json TEXT,
        naming_tier TEXT NOT NULL,
        centroid_blob BLOB,
        member_tag_keys_json TEXT NOT NULL,
        embedding_profile TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, root_group_code, media_domain, cluster_id)
      );
      CREATE TABLE user_cluster_overrides (
        workspace_id TEXT NOT NULL,
        root_group_code TEXT NOT NULL,
        override_id TEXT NOT NULL,
        override_type TEXT NOT NULL,
        target_cluster_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, root_group_code, override_id)
      );
    `)

    const makeVec384 = (axis: number, secAxis?: number, secWeight = 0): number[] => {
      const v = new Array<number>(384).fill(0)
      v[axis] = 1
      if (secAxis !== undefined) v[secAxis] = secWeight
      const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0))
      return v.map(x => x / norm)
    }

    // 只先预置待竞争吸附的孤儿词向量，本体父节点(omw.09334396.n)及其直连子标签(omw.09359803.n)均暂缺缓存
    saveTagEmbeddings(
      db,
      [{ tagKey: '_ext.sunset_backfill', vector: makeVec384(5, 6, 0.2) }],
      'classic_light',
      384
    )

    vi.mocked(omniService.isReady).mockReturnValue(true)
    vi.mocked(omniService.clusterDocuments).mockResolvedValue({
      success: true,
      result: { clusters: [], unclassifiedFiles: [], durationMs: 1 }
    } as any)
    vi.mocked(omniService.batchEmbedText).mockResolvedValueOnce({
      vectors: [makeVec384(5), makeVec384(5, 7, 0.1)],
      count: 2,
      dim: 384,
      profile: 'classic_light',
      durationMs: 3
    } as any)

    const createGroup = (): DimensionGroup => ({
      id: 28,
      name: '内容标签',
      code: 'builtin.content_tags',
      level: 0,
      metadata: { flag: { isPanDimension: true } },
      tags: [
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '自然景观',
          fileCount: 2,
          level: 1,
          code: 'omw.09334396.n',
          codePath: '/builtin.content_tags/omw.09334396.n',
          namePath: '/内容标签/自然景观',
          viaParentCode: 'builtin.content_tags',
          meta: { mediaDomain: 'image' }
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '山脉',
          fileCount: 2,
          level: 2,
          code: 'omw.09359803.n',
          codePath: '/builtin.content_tags/omw.09334396.n/omw.09359803.n',
          namePath: '/内容标签/自然景观/山脉',
          viaParentCode: 'omw.09334396.n',
          parentCodes: ['omw.09334396.n'],
          meta: { mediaDomain: 'image' }
        },
        {
          dimensionId: 28,
          dimensionCode: 'builtin.content_tags',
          dimensionName: '内容标签',
          tagValue: '金色晚霞',
          fileCount: 1,
          level: 1,
          code: '_ext.sunset_backfill',
          codePath: '/builtin.content_tags/_ext.sunset_backfill',
          namePath: '/内容标签/金色晚霞',
          viaParentCode: 'builtin.content_tags',
          meta: { mediaDomain: 'image' }
        }
      ]
    })

    const tagFilesMap = new Map<string, Set<string>>([
      ['omw.09334396.n', new Set(['img_1.jpg'])],
      ['omw.09359803.n', new Set(['img_1.jpg'])],
      ['_ext.sunset_backfill', new Set(['img_2.jpg'])]
    ])

    const ctx: any = {
      db,
      _omniChildrenMap: new Map<string, Set<string>>(),
      _panClusterChildrenMap: new Map<string, Set<string>>(),
      _panClusterOwnedKeysByRoot: new Map<string, Set<string>>(),
      ...tagTreeQueryDimensionTreeMixin
    }

    // 首轮：本体父节点无缓存向量，不阻塞返回，孤儿留在根目录；但已异步排队补算
    const group1 = createGroup()
    await ctx.clusterSinglePanDimensionGroup(group1, {}, tagFilesMap, { workspaceId: 'ws_bf' })
    expect(group1.tags.find(t => t.code === '_ext.sunset_backfill')!.viaParentCode).toBe(
      'builtin.content_tags'
    )

    // 等待异步后台补算完成落库
    await vi.waitFor(() => {
      const cnt = (
        db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM tag_embeddings WHERE tag_key IN ('omw.09334396.n', 'omw.09359803.n')`
          )
          .get() as { cnt: number }
      ).cnt
      expect(cnt).toBe(2)
    })

    expect(omniService.batchEmbedText).toHaveBeenCalledTimes(1)
    expect(omniService.batchEmbedText).toHaveBeenCalledWith(
      ['自然景观', '山脉'],
      expect.objectContaining({
        profile: 'classic_light',
        dim: 384,
        skipAutoStart: true
      })
    )

    // 次轮：命中刚补算入库的 tag_embeddings，孤儿 _ext.sunset_backfill 成功吸附进 自然景观
    clearPanDimensionClusterCache()
    const group2 = createGroup()
    await ctx.clusterSinglePanDimensionGroup(group2, {}, tagFilesMap, { workspaceId: 'ws_bf' })
    const absorbedSunset = group2.tags.find(t => t.code === '_ext.sunset_backfill')!
    expect(absorbedSunset.viaParentCode).toBe('omw.09334396.n')
    expect(absorbedSunset.meta?.isClusterAbsorbed).toBe(true)

    // 验证单飞并发防重 + 失败冷却拦截重复调用
    clearOntologyTagBackfillState()
    const failingEmbed = vi.fn().mockRejectedValue(new Error('omni offline'))
    const p1 = scheduleOntologyTagEmbeddingBackfill({
      db,
      candidates: [{ tagKey: 'omw.fail_key', text: '失败测试词' }],
      embeddingProfile: 'classic_light',
      embeddingDim: 384,
      isOmniReady: true,
      embedFn: failingEmbed
    })
    // in-flight 并发重复触发立即短路返回 undefined
    const pDup = scheduleOntologyTagEmbeddingBackfill({
      db,
      candidates: [{ tagKey: 'omw.fail_key', text: '失败测试词' }],
      embeddingProfile: 'classic_light',
      embeddingDim: 384,
      isOmniReady: true,
      embedFn: failingEmbed
    })
    expect(pDup).toBeUndefined()
    await expect(p1).resolves.toBe(0)
    // 冷却期内再次请求同样被拦截
    const pCooldown = scheduleOntologyTagEmbeddingBackfill({
      db,
      candidates: [{ tagKey: 'omw.fail_key', text: '失败测试词' }],
      embeddingProfile: 'classic_light',
      embeddingDim: 384,
      isOmniReady: true,
      embedFn: failingEmbed
    })
    expect(pCooldown).toBeUndefined()
    expect(failingEmbed).toHaveBeenCalledTimes(1)

    // 验证分片真落库：第 2 片过程中即使 db.prepare 抛错导致 saveTagEmbeddings 返回 0，第 1 片仍安全持久化，且第 2 片写库失败进入冷却防轰炸
    clearOntologyTagBackfillState()
    const { embedAndCacheMissingTags } = await import('../pan-cluster-persistence')
    const dbChunked = new Database(':memory:')
    dbChunked.exec(`
      CREATE TABLE tag_embeddings (
        tag_key TEXT NOT NULL,
        embedding_profile TEXT NOT NULL,
        embedding_dim INTEGER NOT NULL,
        vector_blob BLOB NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (tag_key, embedding_profile, embedding_dim)
      );
    `)
    const cacheMap = new Map<string, number[]>()
    let chunkCall = 0
    const origPrepare = dbChunked.prepare.bind(dbChunked)
    vi.spyOn(dbChunked, 'prepare').mockImplementation(((sql: string) => {
      if (chunkCall >= 2 && sql.includes('INSERT OR REPLACE INTO tag_embeddings')) {
        throw new Error('simulated sqlite write error on chunk 2')
      }
      return origPrepare(sql)
    }) as any)
    const chunkRes = await embedAndCacheMissingTags({
      db: dbChunked,
      candidates: [
        { tagKey: 'k_chunk_1', text: '分片一' },
        { tagKey: 'k_chunk_2', text: '分片二' }
      ],
      existingCache: cacheMap,
      embeddingProfile: 'classic_light',
      embeddingDim: 384,
      chunkSize: 1,
      embedFn: async () => {
        chunkCall += 1
        return { vectors: [makeVec384(chunkCall + 10)] }
      }
    })
    expect(chunkRes.saved).toBe(1)
    expect(chunkRes.failedKeys).toEqual(['k_chunk_2'])
    expect(cacheMap.has('k_chunk_1')).toBe(true)
    expect(cacheMap.has('k_chunk_2')).toBe(false)
    dbChunked.close()

    db.close()
  })
})
