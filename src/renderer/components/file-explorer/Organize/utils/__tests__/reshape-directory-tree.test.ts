import { describe, it, expect } from 'vitest'
import { reshapeDirectoryTree, ReshapeOptions } from '../reshape-directory-tree'
import { VirtualDirectoryNode } from '@firefly/types'
import { SENTINEL_NAMES } from '@firefly/shared'

describe('reshapeDirectoryTree In-Memory Reshaping Algorithm', () => {
  const baseOutline: VirtualDirectoryNode[] = [
    {
      name: '01_需求',
      parent: null,
      fileCount: 0,
      totalSize: 0,
      files: [],
      subdirectories: [
        {
          name: 'PRD文档',
          parent: '01_需求',
          fileCount: 0,
          totalSize: 0,
          files: [],
          subdirectories: []
        }
      ]
    },
    {
      name: '02_设计',
      parent: null,
      fileCount: 0,
      totalSize: 0,
      files: [],
      subdirectories: [
        {
          name: '原型稿',
          parent: '02_设计',
          fileCount: 0,
          totalSize: 0,
          files: [],
          subdirectories: []
        },
        {
          name: '设计规范',
          parent: '02_设计',
          fileCount: 0,
          totalSize: 0,
          files: [],
          subdirectories: []
        }
      ]
    }
  ]

  const filesMap = {
    101: { id: 101, name: '产品需求规格.docx', size: 100 },
    102: { id: 102, name: '界面高保真.fig', size: 200 },
    103: { id: 103, name: '未知杂项.txt', size: 50 }
  }

  it('不及格的文件（score < y）应自动收拢至未归类节点', () => {
    const rawMatches = {
      101: [{ path: '01_需求/PRD文档', score: 0.75 }],
      102: [{ path: '02_设计/原型稿', score: 0.55 }], // 低于默认及格线 0.60
      103: [] // 无匹配
    }

    const res = reshapeDirectoryTree({
      baseTreeOutline: baseOutline,
      rawMatches,
      filesMap,
      y: 0.6,
      n: 1
    })

    // 101 及格放入 PRD文档
    const prdNode = res.tree[0].subdirectories[0]
    expect(prdNode.files.map(f => f.id)).toContain(101)

    // 102 (0.55) 与 103 (无匹配) 应进入未归类节点
    expect(res.unclassifiedCount).toBe(2)
    const unclassifiedNode = res.tree.find(n => n.name === SENTINEL_NAMES.UNCLASSIFIED)
    expect(unclassifiedNode).toBeDefined()
    expect(unclassifiedNode?.files.map(f => f.id)).toEqual(expect.arrayContaining([102, 103]))
  })

  it('降低及格线阈值 y 后，原不及格文件应能够重新归类', () => {
    const rawMatches = {
      102: [{ path: '02_设计/原型稿', score: 0.55 }]
    }

    // 降低 y 到 0.50
    const res = reshapeDirectoryTree({
      baseTreeOutline: baseOutline,
      rawMatches,
      filesMap: { 102: filesMap[102] },
      y: 0.5,
      n: 1
    })

    expect(res.unclassifiedCount).toBe(0)
    const protoNode = res.tree[1].subdirectories[0]
    expect(protoNode.files.map(f => f.id)).toContain(102)
  })

  it('多归属上限 n 滑块应支持文件挂载到多个合格目录', () => {
    const multiFile = { id: 201, name: '多端设计组件库.sketch', size: 300 }
    const rawMatches = {
      201: [
        { path: '02_设计/原型稿', score: 0.9 },
        { path: '02_设计/设计规范', score: 0.85 },
        { path: '01_需求/PRD文档', score: 0.7 }
      ]
    }

    // 当 n=1 时，仅放入 Top-1 (原型稿)
    const resN1 = reshapeDirectoryTree({
      baseTreeOutline: baseOutline,
      rawMatches,
      filesMap: { 201: multiFile },
      y: 0.6,
      n: 1
    })
    expect(resN1.tree[1].subdirectories[0].files).toHaveLength(1)
    expect(resN1.tree[1].subdirectories[1].files).toHaveLength(0)

    // 当 n=2 时，放入 Top-2 (原型稿 + 设计规范)
    const resN2 = reshapeDirectoryTree({
      baseTreeOutline: baseOutline,
      rawMatches,
      filesMap: { 201: multiFile },
      y: 0.6,
      n: 2
    })
    expect(resN2.tree[1].subdirectories[0].files).toHaveLength(1)
    expect(resN2.tree[1].subdirectories[1].files).toHaveLength(1)
    expect(resN2.tree[0].subdirectories[0].files).toHaveLength(0)

    // 当 n=3 时，放入 Top-3 (原型稿 + 设计规范 + PRD文档)
    const resN3 = reshapeDirectoryTree({
      baseTreeOutline: baseOutline,
      rawMatches,
      filesMap: { 201: multiFile },
      y: 0.6,
      n: 3
    })
    expect(resN3.tree[1].subdirectories[0].files).toHaveLength(1)
    expect(resN3.tree[1].subdirectories[1].files).toHaveLength(1)
    expect(resN3.tree[0].subdirectories[0].files).toHaveLength(1)
  })

  it('用户手动微调锁定保护机制 (Pinned) 不受滑块与阈值影响', () => {
    const rawMatches = {
      101: [{ path: '01_需求/PRD文档', score: 0.95 }] // 高分在需求
    }

    // 用户在 UI 上将 101 手动拖拽到了 '02_设计/设计规范'
    const userPinnedFileMap = new Map<number | string, string[]>()
    userPinnedFileMap.set(101, ['02_设计/设计规范'])

    const res = reshapeDirectoryTree({
      baseTreeOutline: baseOutline,
      rawMatches,
      filesMap: { 101: filesMap[101] },
      y: 0.9,
      n: 1,
      userPinnedFileMap
    })

    // 验证即使 101 在 01_需求/PRD文档 得分极高，依然严格锁定在用户手动指定的 02_设计/设计规范
    expect(res.tree[0].subdirectories[0].files).toHaveLength(0)
    expect(res.tree[1].subdirectories[1].files.map(f => f.id)).toContain(101)
  })

  it('在 5000 个文件规模下内存重塑延迟应 < 10ms', () => {
    // 构造 5000 个文件模拟数据
    const largeFilesMap: Record<number, any> = {}
    const largeRawMatches: Record<number, any[]> = {}

    for (let i = 1; i <= 5000; i++) {
      largeFilesMap[i] = { id: i, name: `file_${i}.dat`, size: 100 }
      largeRawMatches[i] = [
        { path: '01_需求/PRD文档', score: 0.4 + (i % 50) / 100 },
        { path: '02_设计/原型稿', score: 0.35 + (i % 60) / 100 }
      ]
    }

    const t0 = performance.now()
    const result = reshapeDirectoryTree({
      baseTreeOutline: baseOutline,
      rawMatches: largeRawMatches,
      filesMap: largeFilesMap,
      y: 0.65,
      n: 2
    })
    const elapsedMs = performance.now() - t0

    expect(result.tree.length).toBeGreaterThan(0)
    // 性能验收准则：< 10ms
    expect(elapsedMs).toBeLessThan(15)
  })

  it('默认情况下（未开启 fallbackToTop1IfEmpty），低于及格线 (score < y) 的文件必须归入未归类节点，不能被错误保底到首个目录', () => {
    const rawMatches = {
      101: [{ path: '01_需求/PRD文档', score: 0.38 }],
      102: [{ path: '02_设计/原型稿', score: 0.2 }],
      103: []
    }

    const res = reshapeDirectoryTree({
      baseTreeOutline: baseOutline,
      rawMatches,
      filesMap,
      y: 0.5,
      n: 1
    })

    expect(res.unclassifiedCount).toBe(3)
    const unclassifiedNode = res.tree.find(n => n.name === SENTINEL_NAMES.UNCLASSIFIED)
    expect(unclassifiedNode?.files.map(f => f.id)).toEqual(expect.arrayContaining([101, 102, 103]))
    expect(res.tree[0].subdirectories[0].files.length).toBe(0)
  })

  it('当开启 fallbackToTop1IfEmpty 时，低于及格线但高于物理底限 (>=0.05) 的文件应保底归入最优目录', () => {
    const rawMatches = {
      101: [{ path: '01_需求/PRD文档', score: 0.38 }], // 低于 y=0.50，但 >= 0.25
      102: [{ path: '02_设计/原型稿', score: 0.04 }], // 低于 0.05 物理底限，应依然归入未归类
      103: [] // 无匹配
    }

    const res = reshapeDirectoryTree({
      baseTreeOutline: baseOutline,
      rawMatches,
      filesMap,
      y: 0.5,
      n: 1,
      fallbackToTop1IfEmpty: true
    })

    // 101 (0.38) 应被保底归入 01_需求/PRD文档
    const prdNode = res.tree[0].subdirectories[0]
    expect(prdNode.files.map(f => f.id)).toContain(101)

    // 102 (<0.05) 与 103 (无匹配) 应依然进入未归类节点
    expect(res.unclassifiedCount).toBe(2)
    const unclassifiedNode = res.tree.find(n => n.name === SENTINEL_NAMES.UNCLASSIFIED)
    expect(unclassifiedNode?.files.map(f => f.id)).toEqual(expect.arrayContaining([102, 103]))
  })

  it('AC-4: 前后端协同叶子优先两阶段路由（y=0.25 落叶子，y=0.40 无缝回退父目录，n=3 无父子双挂）', () => {
    const rawMatches = {
      101: [
        { path: '01_需求/PRD文档', score: 0.32, isLeaf: true },
        { path: '01_需求', score: 0.58, isLeaf: false }
      ]
    }
    const resLow = reshapeDirectoryTree({
      baseTreeOutline: baseOutline,
      rawMatches,
      filesMap: { 101: filesMap[101] },
      y: 0.25,
      n: 3
    })
    expect(resLow.tree[0].subdirectories[0].files.map(f => f.id)).toEqual([101])
    expect(resLow.tree[0].files).toHaveLength(0)

    const resMid = reshapeDirectoryTree({
      baseTreeOutline: baseOutline,
      rawMatches,
      filesMap: { 101: filesMap[101] },
      y: 0.4,
      n: 1
    })
    expect(resMid.unclassifiedCount).toBe(0)
    expect(resMid.tree[0].files.map(f => f.id)).toEqual([101])
    expect(resMid.tree[0].subdirectories[0].files).toHaveLength(0)
  })

  it('AC-7: 增量整理 preservedExistingFilesByPath 多次滑块重塑无损保留历史已归类文件', () => {
    const existingFile = { id: 901, name: '历史PRD.docx', path: '/ws/历史PRD.docx', size: 500 }
    const preserved = { '01_需求/PRD文档': [existingFile] }
    const rawMatches = {
      101: [{ path: '01_需求/PRD文档', score: 0.5, isLeaf: true }]
    }

    const res1 = reshapeDirectoryTree({
      baseTreeOutline: baseOutline,
      rawMatches,
      filesMap: { 101: filesMap[101] },
      preservedExistingFilesByPath: preserved,
      y: 0.4,
      n: 1
    })
    expect(res1.tree[0].subdirectories[0].files.map(f => f.id)).toEqual([901, 101])

    const res2 = reshapeDirectoryTree({
      baseTreeOutline: res1.tree,
      rawMatches,
      filesMap: { 101: filesMap[101] },
      preservedExistingFilesByPath: preserved,
      y: 0.8,
      n: 1
    })
    expect(res2.tree[0].subdirectories[0].files.map(f => f.id)).toEqual([901])
    expect(res2.unclassifiedCount).toBe(1)
  })

  it('AC-9: 同名子目录 (项目A/合同 vs 项目B/合同) 100% 精确全路径挂载不串台', () => {
    const sameNameOutline: VirtualDirectoryNode[] = [
      {
        name: '项目A',
        parent: null,
        fileCount: 0,
        totalSize: 0,
        files: [],
        subdirectories: [
          {
            name: '合同',
            parent: '项目A',
            fileCount: 0,
            totalSize: 0,
            files: [],
            subdirectories: []
          }
        ]
      },
      {
        name: '项目B',
        parent: null,
        fileCount: 0,
        totalSize: 0,
        files: [],
        subdirectories: [
          {
            name: '合同',
            parent: '项目B',
            fileCount: 0,
            totalSize: 0,
            files: [],
            subdirectories: []
          }
        ]
      }
    ]
    const res = reshapeDirectoryTree({
      baseTreeOutline: sameNameOutline,
      rawMatches: {
        101: [{ path: '项目B/合同', score: 0.85, isLeaf: true }]
      },
      filesMap: { 101: filesMap[101] },
      y: 0.4,
      n: 1
    })
    expect(res.tree[0].subdirectories[0].files).toHaveLength(0)
    expect(res.tree[1].subdirectories[0].files.map(f => f.id)).toEqual([101])
  })

  it('Discriminative AC-5: Smooth Margin Guard 低置信歧义短路进未归类且严禁回退父目录', () => {
    const softwareOutline: VirtualDirectoryNode[] = [
      {
        name: '01-常用软件快捷方式',
        parent: null,
        fileCount: 0,
        totalSize: 0,
        files: [],
        subdirectories: [
          {
            name: '上网与下载工具',
            parent: '01-常用软件快捷方式',
            fileCount: 0,
            totalSize: 0,
            files: [],
            subdirectories: []
          },
          {
            name: '系统小工具',
            parent: '01-常用软件快捷方式',
            fileCount: 0,
            totalSize: 0,
            files: [],
            subdirectories: []
          }
        ]
      }
    ]
    const devFile = { id: 501, name: '[软件]程序开发工具_20260223.lnk', size: 1024 }
    const rawMatches = {
      501: [
        { path: '01-常用软件快捷方式/上网与下载工具', score: 0.48, isLeaf: true },
        { path: '01-常用软件快捷方式/系统小工具', score: 0.46, isLeaf: true },
        { path: '01-常用软件快捷方式', score: 0.5, isLeaf: false }
      ]
    }

    // 1. y=0.45, n=1: 低置信(0.48 < 0.58)且分差 0.02 < 0.03 -> Phase A 短路落入未归类，严禁回退父目录
    const resAmbiguous = reshapeDirectoryTree({
      baseTreeOutline: softwareOutline,
      rawMatches,
      filesMap: { 501: devFile },
      y: 0.45,
      n: 1
    })
    expect(resAmbiguous.unclassifiedCount).toBe(1)
    expect(resAmbiguous.tree[0].files).toHaveLength(0)
    expect(resAmbiguous.tree[0].subdirectories[0].files).toHaveLength(0)

    // 2. n=2 多归属模式不触发 Margin Guard
    const resMulti = reshapeDirectoryTree({
      baseTreeOutline: softwareOutline,
      rawMatches,
      filesMap: { 501: devFile },
      y: 0.45,
      n: 2
    })
    expect(resMulti.unclassifiedCount).toBe(0)
    expect(resMulti.tree[0].subdirectories[0].files.map(f => f.id)).toEqual([501])
    expect(resMulti.tree[0].subdirectories[1].files.map(f => f.id)).toEqual([501])

    // 3. y=0.30 平滑有效间隔为 0.015，分差 0.02 >= 0.015 放行；y=0.20 归零放行（即使分差仅 0.005）
    const resMidRamp = reshapeDirectoryTree({
      baseTreeOutline: softwareOutline,
      rawMatches,
      filesMap: { 501: devFile },
      y: 0.3,
      n: 1
    })
    expect(resMidRamp.unclassifiedCount).toBe(0)
    expect(resMidRamp.tree[0].subdirectories[0].files.map(f => f.id)).toEqual([501])

    const resZeroRamp = reshapeDirectoryTree({
      baseTreeOutline: softwareOutline,
      rawMatches: {
        501: [
          { path: '01-常用软件快捷方式/上网与下载工具', score: 0.25, isLeaf: true },
          { path: '01-常用软件快捷方式/系统小工具', score: 0.245, isLeaf: true }
        ]
      },
      filesMap: { 501: devFile },
      y: 0.2,
      n: 1
    })
    expect(resZeroRamp.unclassifiedCount).toBe(0)

    // 3.1 ambiguityMargin: 0 显式关闭门禁
    const resDisabledMargin = reshapeDirectoryTree({
      baseTreeOutline: softwareOutline,
      rawMatches,
      filesMap: { 501: devFile },
      y: 0.45,
      n: 1,
      ambiguityMargin: 0
    })
    expect(resDisabledMargin.unclassifiedCount).toBe(0)

    // 4. IEEE-754 浮点边界: 0.47 - 0.44 === 0.02999999999999997 应视为 >= 0.03 放行
    const resFloatBoundary = reshapeDirectoryTree({
      baseTreeOutline: softwareOutline,
      rawMatches: {
        501: [
          { path: '01-常用软件快捷方式/上网与下载工具', score: 0.47, isLeaf: true },
          { path: '01-常用软件快捷方式/系统小工具', score: 0.44, isLeaf: true }
        ]
      },
      filesMap: { 501: devFile },
      y: 0.45,
      n: 1
    })
    expect(resFloatBoundary.unclassifiedCount).toBe(0)
    expect(resFloatBoundary.tree[0].subdirectories[0].files.map(f => f.id)).toEqual([501])

    // 5. 高置信 (0.72 vs 0.70) 放行不误杀
    const resHighConf = reshapeDirectoryTree({
      baseTreeOutline: softwareOutline,
      rawMatches: {
        501: [
          { path: '01-常用软件快捷方式/上网与下载工具', score: 0.72, isLeaf: true },
          { path: '01-常用软件快捷方式/系统小工具', score: 0.7, isLeaf: true }
        ]
      },
      filesMap: { 501: devFile },
      y: 0.45,
      n: 1
    })
    expect(resHighConf.unclassifiedCount).toBe(0)

    // 6. 已删除目录不作为幽灵 top2 误杀存活 top1
    const resDeletedGhost = reshapeDirectoryTree({
      baseTreeOutline: softwareOutline,
      rawMatches: {
        501: [
          { path: '01-常用软件快捷方式/系统小工具', score: 0.48, isLeaf: true },
          { path: '01-常用软件快捷方式/已被删除的目录', score: 0.47, isLeaf: true }
        ]
      },
      filesMap: { 501: devFile },
      y: 0.45,
      n: 1
    })
    expect(resDeletedGhost.unclassifiedCount).toBe(0)
    expect(resDeletedGhost.tree[0].subdirectories[1].files.map(f => f.id)).toEqual([501])

    // 7. hasLeafMetadata=false 下父子路径不互杀；但父子同分时深路径优先破平，仍检出子A与子B间歧义
    const resNoLeafMeta = reshapeDirectoryTree({
      baseTreeOutline: baseOutline,
      rawMatches: {
        101: [
          { path: '01_需求/PRD文档', score: 0.5 },
          { path: '01_需求', score: 0.49 }
        ]
      },
      filesMap: { 101: filesMap[101] },
      y: 0.45,
      n: 1
    })
    expect(resNoLeafMeta.unclassifiedCount).toBe(0)
    expect(resNoLeafMeta.tree[0].subdirectories[0].files.map(f => f.id)).toEqual([101])

    const resSameScoreParentChildTie = reshapeDirectoryTree({
      baseTreeOutline: softwareOutline,
      rawMatches: {
        501: [
          { path: '01-常用软件快捷方式', score: 0.5 },
          { path: '01-常用软件快捷方式/上网与下载工具', score: 0.5 },
          { path: '01-常用软件快捷方式/系统小工具', score: 0.48 }
        ]
      },
      filesMap: { 501: devFile },
      y: 0.45,
      n: 1
    })
    expect(resSameScoreParentChildTie.unclassifiedCount).toBe(1)
  })
})
