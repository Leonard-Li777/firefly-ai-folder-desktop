/**
 * 智能聚类自然语言意图轴解析与混合编排回归测试。
 *
 * 验证：
 * 1. "按项目与文件类型归档" -> 解析出 ['project', 'file_type']，按顺序生成 [项目/主题] -> [文件类型] 两级目录；
 * 2. "按文件类型与项目归档" -> 反向生成 [文件类型] -> [项目/主题] 两级目录；
 * 3. "按年份与财务类型归类" -> 解析出 ['year'] + residualTopic='财务类型'（不误把"财务类型"当成 file_type），
 *    先按年份分组再在各年份内以纯净主题词调用 Omni HAC；
 * 4. 纯内容主题提示词（如"个人学习与技术笔记"）不触发硬轴，透传清洗后的主题词给 Omni 对比度 HAC。
 */
import { describe, expect, it, vi } from 'vitest'
import '../../../../../../pro/tests/mocks/electron-mock'
import {
  buildIntentAxisDirectoryTree,
  parseSmartClusterIntent,
  type IntentFileRecord
} from '../smart-cluster-intent-planner'

describe('parseSmartClusterIntent 自然语言组织意图解析', () => {
  it('按出现顺序解析“按项目与文件类型归档”与“按文件类型与项目归档”', () => {
    const p1 = parseSmartClusterIntent('按项目与文件类型归档')
    expect(p1.hasExplicitAxes).toBe(true)
    expect(p1.axes).toEqual(['project', 'file_type'])
    expect(p1.residualTopic).toBe('')

    const p2 = parseSmartClusterIntent('按文件类型与项目归档')
    expect(p2.hasExplicitAxes).toBe(true)
    expect(p2.axes).toEqual(['file_type', 'project'])
  })

  it('解析“按年份与财务类型归类”时不将“财务类型”误判为 file_type，保留为残余主题词', () => {
    const p = parseSmartClusterIntent('按年份与财务类型归类')
    expect(p.hasExplicitAxes).toBe(true)
    expect(p.axes).toEqual(['year'])
    expect(p.residualTopic).toBe('财务类型')
  })

  it('纯内容主题提示词不命中显式轴，返回清洗后的主题词', () => {
    const p = parseSmartClusterIntent('个人学习与技术笔记')
    expect(p.hasExplicitAxes).toBe(false)
    expect(p.axes).toEqual([])
    expect(p.residualTopic).toContain('个人学习')
    expect(p.residualTopic).toContain('技术笔记')
  })
})

describe('buildIntentAxisDirectoryTree 显式轴 + 簇内 HAC 混合编排', () => {
  const flatFiles: IntentFileRecord[] = [
    {
      id: 1,
      fileFingerprint: 'fp1',
      name: '[服饰] 现代与传统融合_20260831.jpg',
      rawName: '[服饰] 现代与传统融合_20260831.jpg',
      path: 'C:\\workspace\\a.jpg',
      createdAt: '2026-08-31'
    },
    {
      id: 2,
      fileFingerprint: 'fp2',
      name: '服饰设计说明.pdf',
      rawName: '服饰设计说明.pdf',
      path: 'C:\\workspace\\b.pdf',
      createdAt: '2026-08-30'
    },
    {
      id: 3,
      fileFingerprint: 'fp3',
      name: '[运动] 滑手滑行_20190720.jpg',
      rawName: '[运动] 滑手滑行_20190720.jpg',
      path: 'C:\\workspace\\c.jpg',
      createdAt: '2019-07-20'
    },
    {
      id: 4,
      fileFingerprint: 'fp4',
      name: '运动训练计划.docx',
      rawName: '运动训练计划.docx',
      path: 'C:\\workspace\\d.docx',
      createdAt: '2019-07-18'
    }
  ]

  it('平铺目录下“按项目与文件类型归档”先走 HAC 切分项目簇，再按文件类型建二级目录', async () => {
    const mockRunHac = vi.fn(async () => ({
      clusters: [
        { fingerprints: ['fp1', 'fp2'], folderName: '服饰项目', path: ['服饰项目'] },
        { fingerprints: ['fp3', 'fp4'], folderName: '运动项目', path: ['运动项目'] }
      ],
      unclassifiedFiles: []
    }))

    const res = await buildIntentAxisDirectoryTree({
      intent: parseSmartClusterIntent('按项目与文件类型归档'),
      files: flatFiles,
      maxDepth: 3,
      maxRootDirectories: 10,
      maxSubdirectories: 10,
      runHacOnFingerprints: mockRunHac
    })

    expect(mockRunHac).toHaveBeenCalledTimes(1)
    const rootNames = res.directories.map(d => d.name).sort()
    expect(rootNames).toEqual(['服饰项目', '运动项目'])
    for (const root of res.directories) {
      expect(root.fileCount).toBe(2)
      expect(root.subdirectories.length).toBe(2)
    }
  })

  it('带项目子目录时“按项目与文件类型归档”直接按项目目录分组并按文件类型细分', async () => {
    const projectFiles: IntentFileRecord[] = [
      { ...flatFiles[0], path: 'C:\\workspace\\AlphaProject\\a.jpg' },
      { ...flatFiles[1], path: 'C:\\workspace\\AlphaProject\\b.pdf' },
      { ...flatFiles[2], path: 'C:\\workspace\\BetaProject\\c.jpg' },
      { ...flatFiles[3], path: 'C:\\workspace\\BetaProject\\d.docx' }
    ]
    const mockRunHac = vi.fn()

    const res = await buildIntentAxisDirectoryTree({
      intent: parseSmartClusterIntent('按项目与文件类型归档'),
      files: projectFiles,
      maxDepth: 3,
      maxRootDirectories: 10,
      maxSubdirectories: 10,
      runHacOnFingerprints: mockRunHac
    })

    expect(mockRunHac).not.toHaveBeenCalled()
    expect(res.directories.map(d => d.name).sort()).toEqual(['AlphaProject', 'BetaProject'])
    expect(res.directories[0].subdirectories.length).toBe(2)
  })

  it('“按年份与文件类型归档”按年份建一级目录、文件类型建二级目录', async () => {
    const res = await buildIntentAxisDirectoryTree({
      intent: parseSmartClusterIntent('按年份与文件类型归档'),
      files: flatFiles,
      maxDepth: 3,
      maxRootDirectories: 10,
      maxSubdirectories: 10,
      runHacOnFingerprints: vi.fn()
    })

    expect(res.directories.map(d => d.name).sort()).toEqual(['2019年', '2026年'])
    expect(res.directories[0].subdirectories.length).toBe(2)
  })
})
