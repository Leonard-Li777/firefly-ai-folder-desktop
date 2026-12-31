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

  it('子目录数上限为 0 或 1（仅一级）时强制压平为单级目录，不被默认值覆盖', async () => {
    for (const maxSub of [0, 1]) {
      const res = await buildIntentAxisDirectoryTree({
        intent: parseSmartClusterIntent('按年份与文件类型归档'),
        files: flatFiles,
        maxDepth: 5,
        maxRootDirectories: 10,
        maxSubdirectories: maxSub,
        runHacOnFingerprints: vi.fn()
      })
      expect(res.directories.length).toBe(2)
      for (const root of res.directories) {
        expect(root.subdirectories.length).toBe(0)
        expect(root.files.length).toBe(2)
      }
    }
  })

  it('根目录数上限为 1 时严格收敛为 1 个根目录且文件 100% 守恒', async () => {
    const res = await buildIntentAxisDirectoryTree({
      intent: parseSmartClusterIntent('按年份与文件类型归档'),
      files: flatFiles,
      maxDepth: 3,
      maxRootDirectories: 1,
      maxSubdirectories: 10,
      runHacOnFingerprints: vi.fn()
    })
    expect(res.directories.length).toBe(1)
    expect(res.directories[0].fileCount).toBe(4)
  })

  it('残余主题 HAC 保留多级目录深度并严格受子目录数上限约束', async () => {
    const yearFiles: IntentFileRecord[] = [
      {
        id: 1,
        fileFingerprint: 'f1',
        name: 'a.pdf',
        rawName: 'a.pdf',
        path: 'C:\\w\\a.pdf',
        createdAt: '2026-01-01'
      },
      {
        id: 2,
        fileFingerprint: 'f2',
        name: 'b.pdf',
        rawName: 'b.pdf',
        path: 'C:\\w\\b.pdf',
        createdAt: '2026-01-02'
      },
      {
        id: 3,
        fileFingerprint: 'f3',
        name: 'c.pdf',
        rawName: 'c.pdf',
        path: 'C:\\w\\c.pdf',
        createdAt: '2026-01-03'
      },
      {
        id: 4,
        fileFingerprint: 'f4',
        name: 'd.pdf',
        rawName: 'd.pdf',
        path: 'C:\\w\\d.pdf',
        createdAt: '2026-01-04'
      },
      {
        id: 5,
        fileFingerprint: 'f5',
        name: 'e.pdf',
        rawName: 'e.pdf',
        path: 'C:\\w\\e.pdf',
        createdAt: '2026-01-05'
      },
      {
        id: 6,
        fileFingerprint: 'f6',
        name: 'f.pdf',
        rawName: 'f.pdf',
        path: 'C:\\w\\f.pdf',
        createdAt: '2026-01-06'
      }
    ]
    const mockRunHac = vi.fn(async () => ({
      clusters: [
        { fingerprints: ['f1', 'f2'], folderName: '增值税', path: ['发票', '增值税'] },
        { fingerprints: ['f3', 'f4'], folderName: '差旅', path: ['报销', '差旅'] },
        { fingerprints: ['f5', 'f6'], folderName: '工资', path: ['薪酬', '工资'] }
      ],
      unclassifiedFiles: []
    }))

    // maxDepth=3 时保留 [2026年 -> 发票 -> 增值税] 三级结构
    const deepRes = await buildIntentAxisDirectoryTree({
      intent: parseSmartClusterIntent('按年份与财务类型归类'),
      files: yearFiles,
      maxDepth: 3,
      maxRootDirectories: 10,
      maxSubdirectories: 10,
      runHacOnFingerprints: mockRunHac
    })
    expect(deepRes.directories.length).toBe(1)
    expect(deepRes.directories[0].subdirectories.length).toBe(3)
    expect(deepRes.directories[0].subdirectories[0].subdirectories.length).toBe(1)

    // maxSubdirectories=2 时把 3 个子目录收敛至 ≤2 个
    const cappedRes = await buildIntentAxisDirectoryTree({
      intent: parseSmartClusterIntent('按年份与财务类型归类'),
      files: yearFiles,
      maxDepth: 3,
      maxRootDirectories: 10,
      maxSubdirectories: 2,
      runHacOnFingerprints: mockRunHac
    })
    expect(cappedRes.directories[0].subdirectories.length).toBe(2)
    expect(cappedRes.directories[0].fileCount).toBe(6)
  })

  it('平铺目录下“按项目与设计稿归档”仅单次调用完整深度 HAC（禁止 1+N 串行子桶爆炸）且防止同名嵌套', async () => {
    const desktopFiles: IntentFileRecord[] = Array.from({ length: 8 }, (_, i) => ({
      id: i + 1,
      fileFingerprint: `d${i + 1}`,
      name: `file_${i + 1}.png`,
      rawName: `file_${i + 1}.png`,
      path: `F:\\lilun\\Desktop\\file_${i + 1}.png`,
      createdAt: '2026-02-23'
    }))

    const mockRunHac = vi.fn(async () => ({
      clusters: [
        {
          fingerprints: ['d1', 'd2', 'd3', 'd4'],
          folderName: '李伦',
          path: ['李伦', '不同', '李伦']
        },
        { fingerprints: ['d5', 'd6', 'd7', 'd8'], folderName: '设计稿', path: ['设计稿', '界面'] }
      ],
      unclassifiedFiles: []
    }))

    const res = await buildIntentAxisDirectoryTree({
      intent: parseSmartClusterIntent('按项目与设计稿归档'),
      files: desktopFiles,
      maxDepth: 3,
      maxRootDirectories: 20,
      maxSubdirectories: 12,
      runHacOnFingerprints: mockRunHac
    })

    // 关键性能回归：仅触发 1 次全深度 HAC，而非 1 + N 次串行子桶调用
    expect(mockRunHac).toHaveBeenCalledTimes(1)
    expect(mockRunHac).toHaveBeenCalledWith(expect.any(Array), '设计稿', 3, 20)

    // 关键结构回归：禁止祖先同名嵌套（李伦 -> 不同 -> 李伦 必须折叠为 李伦 -> 不同）
    const lilunNode = res.directories.find(d => d.name === '李伦')
    expect(lilunNode).toBeDefined()
    expect(lilunNode!.fileCount).toBe(4)
    expect(lilunNode!.subdirectories.map(s => s.name)).toEqual(['不同'])
    expect(lilunNode!.subdirectories[0].subdirectories).toEqual([])
    expect(lilunNode!.subdirectories[0].files.length).toBe(4)
  })

  it('硬轴子树挂载 HAC 时严格消除与父目录同名的嵌套节点且文件 100% 守恒', async () => {
    const projectFiles: IntentFileRecord[] = [
      { id: 1, fileFingerprint: 'p1', name: 'a.png', rawName: 'a.png', path: 'C:\\w\\李伦\\a.png' },
      { id: 2, fileFingerprint: 'p2', name: 'b.png', rawName: 'b.png', path: 'C:\\w\\李伦\\b.png' },
      { id: 3, fileFingerprint: 'p3', name: 'c.png', rawName: 'c.png', path: 'C:\\w\\李伦\\c.png' },
      { id: 4, fileFingerprint: 'p4', name: 'd.png', rawName: 'd.png', path: 'C:\\w\\李伦\\d.png' },
      {
        id: 5,
        fileFingerprint: 'p5',
        name: 'e.png',
        rawName: 'e.png',
        path: 'C:\\w\\设计项目\\e.png'
      },
      {
        id: 6,
        fileFingerprint: 'p6',
        name: 'f.png',
        rawName: 'f.png',
        path: 'C:\\w\\设计项目\\f.png'
      }
    ]

    const mockRunHac = vi.fn(async () => ({
      clusters: [
        { fingerprints: ['p1', 'p2'], folderName: '李伦', path: ['不同', '李伦'] },
        { fingerprints: ['p3', 'p4'], folderName: '李伦', path: ['李伦'] }
      ],
      unclassifiedFiles: []
    }))

    const res = await buildIntentAxisDirectoryTree({
      intent: parseSmartClusterIntent('按项目与设计稿归档'),
      files: projectFiles,
      maxDepth: 3,
      maxRootDirectories: 10,
      maxSubdirectories: 10,
      runHacOnFingerprints: mockRunHac
    })

    const lilun = res.directories.find(d => d.name === '李伦')
    expect(lilun).toBeDefined()
    expect(lilun!.fileCount).toBe(4)
    // p1/p2 的 ['不同', '李伦'] 折叠为 ['不同']；p3/p4 的 ['李伦'] 直接挂回父节点李伦，绝不出现 李伦/李伦 或 李伦/不同/李伦
    expect(lilun!.subdirectories.map(s => s.name)).toEqual(['不同'])
    expect(lilun!.subdirectories[0].subdirectories).toEqual([])
    expect(lilun!.subdirectories[0].files.length).toBe(2)
    expect(lilun!.files.length).toBe(2)
  })
})
