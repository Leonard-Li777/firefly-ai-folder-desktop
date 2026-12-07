import { describe, it, expect } from 'vitest'
import { SENTINEL_NAMES } from '@firefly/shared'
import type { VirtualDirectoryNode } from '@firefly/types'
import {
  applyRescueDelta,
  mergeNewDirOutlinesToDraft,
  cascadeDeletePinnedPaths,
  cascadeRenamePinnedPaths,
  extractCleanUnclassifiedFiles,
  getDirectoryStructureFingerprint
} from '../rescue-helpers'
import { reshapeDirectoryTree } from '../reshape-directory-tree'

describe('rescue-helpers 与 reshapeDirectoryTree 三层保护', () => {
  it('applyRescueDelta 保护找补期间用户手动拖拽的文件，并严格校验 100 目录与 10 层深度门禁', () => {
    const latestTree: VirtualDirectoryNode[] = [
      {
        name: '工作',
        parent: null,
        files: [{ fileId: 1, name: 'moved_by_user.pdf' } as any],
        subdirectories: [],
        fileCount: 1,
        totalSize: 0
      },
      {
        name: SENTINEL_NAMES.UNCLASSIFIED,
        parent: null,
        files: [
          { fileId: 2, name: 'still_unclass.pdf' } as any,
          { fileId: 3, name: 'too_deep.pdf' } as any
        ],
        subdirectories: [],
        fileCount: 2,
        totalSize: 0
      }
    ]

    const { tree, appliedFileMap } = applyRescueDelta(latestTree, [
      // 文件 1 已被用户拖入「工作」，不在未归类 -> 必须跳过
      { fileId: '1', dirPath: '其他', isNew: true, reason: '不应覆盖用户手动操作' },
      // 文件 2 正常迁入新建目录
      { fileId: '2', dirPath: '财务/发票', isNew: true, reason: '报销发票' },
      // 文件 3 目录深度 11 > 10 -> 必须被拦截
      {
        fileId: '3',
        dirPath: 'a/b/c/d/e/f/g/h/i/j/k',
        isNew: true,
        reason: '超深目录'
      }
    ])

    expect(appliedFileMap.has('1')).toBe(false)
    expect(appliedFileMap.get('2')).toBe('财务/发票')
    expect(appliedFileMap.has('3')).toBe(false)
    expect(tree.find(n => n.name === '工作')?.files).toHaveLength(1)
    expect(tree.find(n => n.name === SENTINEL_NAMES.UNCLASSIFIED)?.files).toHaveLength(1)
  })

  it('reshapeDirectoryTree 严格遵循 userPinnedFileMap > rescuePinnedFileMap > rawMatches 三层优先级', () => {
    const outline: VirtualDirectoryNode[] = [
      { name: '目录A', parent: null, files: [], subdirectories: [], fileCount: 0, totalSize: 0 },
      { name: '目录B', parent: null, files: [], subdirectories: [], fileCount: 0, totalSize: 0 }
    ]
    const filesMap = {
      '1': { fileId: 1, name: 'user_pinned.pdf' },
      '2': { fileId: 2, name: 'rescue_pinned.pdf' },
      '3': { fileId: 3, name: 'low_score.pdf' }
    }
    const rawMatches = {
      '1': [{ path: '目录A', score: 0.1 }],
      '2': [{ path: '目录A', score: 0.1 }],
      '3': [{ path: '目录A', score: 0.1 }]
    }

    const res = reshapeDirectoryTree({
      baseTreeOutline: outline,
      rawMatches,
      filesMap,
      y: 0.5,
      n: 1,
      userPinnedFileMap: new Map([['1', ['目录B']]]),
      rescuePinnedFileMap: new Map([
        ['1', ['目录A']], // 用户手拖优先级高于 AI 找补
        ['2', ['目录A']] // AI 找补受保护，不因 y=0.5 蒸发
      ])
    })

    expect(res.tree.find(n => n.name === '目录B')?.files.map((f: any) => f.fileId)).toEqual([1])
    expect(res.tree.find(n => n.name === '目录A')?.files.map((f: any) => f.fileId)).toEqual([2])
    expect(res.unclassifiedCount).toBe(1)
  })

  it('cascadeRenamePinnedPaths / cascadeDeletePinnedPaths 与 extractCleanUnclassifiedFiles 正确工作', () => {
    const initial = new Map<string, string[]>([
      ['1', ['A/Sub']],
      ['2', ['B']]
    ])
    const renamed = cascadeRenamePinnedPaths(initial, 'A', 'A_New')
    expect(renamed.get('1')).toEqual(['A_New/Sub'])
    expect(renamed.get('2')).toEqual(['B'])

    const deleted = cascadeDeletePinnedPaths(renamed, 'A_New')
    expect(deleted.has('1')).toBe(false)
    expect(deleted.get('2')).toEqual(['B'])

    const tree: VirtualDirectoryNode[] = [
      {
        name: '工作',
        parent: null,
        files: [{ fileId: 1, name: 'dup.pdf' } as any],
        subdirectories: [],
        fileCount: 1,
        totalSize: 0
      },
      {
        name: SENTINEL_NAMES.UNCLASSIFIED,
        parent: null,
        files: [
          { fileId: 1, name: 'dup.pdf' } as any, // 已归类应剔除
          { fileId: 2, name: 'u.pdf' } as any,
          { fileId: 2, name: 'u.pdf' } as any // 重复应去重
        ],
        subdirectories: [],
        fileCount: 3,
        totalSize: 0
      }
    ]
    const clean = extractCleanUnclassifiedFiles(tree)
    expect(clean.map(f => f.fileId)).toEqual([2])
    expect(getDirectoryStructureFingerprint(tree, { excludeUnclassified: true })).toBe('工作')
  })

  it('applyRescueDelta 正确归入含空格与 & 的英文已有目录，并允许新建带空格英文目录', () => {
    const latestTree: VirtualDirectoryNode[] = [
      {
        name: '01-Common software shortcuts',
        parent: null,
        files: [],
        subdirectories: [
          {
            name: 'Gaming & Entertainment',
            parent: '01-Common software shortcuts',
            files: [],
            subdirectories: [],
            fileCount: 0,
            totalSize: 0
          }
        ],
        fileCount: 0,
        totalSize: 0
      },
      {
        name: SENTINEL_NAMES.UNCLASSIFIED,
        parent: null,
        files: [
          { fileId: 101, name: 'steam.lnk' } as any,
          { fileId: 102, name: 'notes.md' } as any
        ],
        subdirectories: [],
        fileCount: 2,
        totalSize: 0
      }
    ]

    const { tree, appliedFileMap, createdDirPaths } = applyRescueDelta(latestTree, [
      {
        fileId: '101',
        dirPath: '01-Common software shortcuts/Gaming & Entertainment',
        isNew: false,
        reason: 'Gaming shortcut'
      },
      {
        fileId: '102',
        dirPath: '02-Personal Notes/Daily Memo',
        isNew: true,
        reason: 'Daily note'
      }
    ])

    expect(appliedFileMap.get('101')).toBe('01-Common software shortcuts/Gaming & Entertainment')
    expect(appliedFileMap.get('102')).toBe('02-Personal Notes/Daily Memo')
    expect(createdDirPaths).toEqual(['02-Personal Notes/Daily Memo'])

    const gamingDir = tree[0].subdirectories[0]
    expect(gamingDir.files.map((f: any) => f.fileId)).toEqual([101])
    const unclass = tree.find(n => n.name === SENTINEL_NAMES.UNCLASSIFIED)!
    expect(unclass.files).toHaveLength(0)
  })

  it('P0 回归：超过 40 字符的已有目录绝不互相碰撞，且支持在其下新建子目录并合入 draftTree', () => {
    const longExistingParent = '04-Installation package and compressed package' // 46 chars (>40)
    const anotherLongDir = '05-System configuration and backup archive files' // 48 chars (>40)

    const latestTree: any[] = [
      {
        name: longExistingParent,
        parent: null,
        files: [],
        subdirectories: [],
        fileCount: 0,
        totalSize: 0
      },
      {
        name: SENTINEL_NAMES.UNCLASSIFIED,
        parent: null,
        files: [
          { id: 201, fileId: 201, name: 'setup.exe' },
          { id: 202, fileId: 202, name: 'backup.bak' }
        ],
        subdirectories: [],
        fileCount: 2,
        totalSize: 0
      }
    ]

    const { tree, appliedFileMap, createdDirPaths } = applyRescueDelta(latestTree, [
      {
        fileId: '201',
        dirPath: `${longExistingParent}/Installers`,
        isNew: true,
        reason: 'Installer'
      },
      {
        fileId: '202',
        dirPath: anotherLongDir,
        isNew: false,
        reason: 'Must not collide'
      }
    ])

    expect(appliedFileMap.get('201')).toBe(`${longExistingParent}/Installers`)
    expect(appliedFileMap.has('202')).toBe(false)
    expect(createdDirPaths).toContain(`${longExistingParent}/Installers`)

    const updatedDraft = mergeNewDirOutlinesToDraft(
      [
        {
          name: longExistingParent,
          parent: null,
          files: [],
          subdirectories: [],
          fileCount: 0,
          totalSize: 0
        }
      ],
      createdDirPaths
    )
    const draftParent = updatedDraft.find(n => n.name === longExistingParent)
    expect(draftParent?.subdirectories.some(s => s.name === 'Installers')).toBe(true)
    expect(tree.find(n => n.name === SENTINEL_NAMES.UNCLASSIFIED)?.files.map((f: any) => f.id)).toEqual([202])
  })
})
