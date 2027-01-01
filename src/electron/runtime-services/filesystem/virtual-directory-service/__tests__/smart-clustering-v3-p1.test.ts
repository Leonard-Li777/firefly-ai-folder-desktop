import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import '../../../../../../pro/tests/mocks/electron-mock'
import Database from 'better-sqlite3'
import { DIMENSION_CODES, SENTINEL_NAMES } from '@firefly/shared'
import { FileSemanticRepresentationService } from '../../file-semantic-representation-service'
import {
  buildPolishPayload,
  polishClusterDirectoryNames,
  sanitizePolishedRenames,
  type PolishDirectorySkeletonInput
} from '@pro/smart-clustering/cluster-name-polisher'
import {
  buildIntentAxisDirectoryTree,
  parseSmartClusterIntent,
  type IntentFileRecord
} from '../smart-cluster-intent-planner'
import { ConfigOrchestrator } from '../../../../config/config-orchestrator'

function createHypernymTestDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE workspace_files (
      id INTEGER PRIMARY KEY,
      workspace_id INTEGER NOT NULL,
      file_fingerprint TEXT NOT NULL,
      path TEXT NOT NULL,
      name TEXT NOT NULL,
      is_analyzed INTEGER DEFAULT 1
    );
    CREATE TABLE files (
      file_fingerprint TEXT PRIMARY KEY,
      smart_name TEXT
    );
    CREATE TABLE tag_paths (
      path_id INTEGER PRIMARY KEY,
      code_path TEXT NOT NULL
    );
    CREATE TABLE file_tag_relations (
      file_fingerprint TEXT NOT NULL,
      path_id INTEGER NOT NULL,
      tag_code TEXT NOT NULL,
      tag_group TEXT NOT NULL,
      confidence REAL DEFAULT 1.0
    );
    CREATE TABLE file_tags_private (
      code TEXT PRIMARY KEY,
      name TEXT NOT NULL
    );
  `)
  return db
}

describe('Smart Clustering V3 P1 (T4 / T5 / T6)', () => {
  beforeEach(() => {
    vi.spyOn(ConfigOrchestrator, 'getInstance').mockReturnValue({
      getValue: (key: string) => {
        if (key === 'AI_EMBEDDING_PROFILE') return 'classic_light'
        if (key === 'DEFAULT_LANGUAGE') return 'zh-CN'
        return undefined
      }
    } as any)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('AC-4 (T4): extracts hypernymPaths near->far while stripping root DIMENSION_CODES without Chinese string matching', async () => {
    const db = createHypernymTestDb()
    try {
      db.prepare(
        `INSERT INTO workspace_files (id, workspace_id, file_fingerprint, path, name, is_analyzed)
         VALUES (1, 1, 'fp-coat', '/p/coat.jpg', 'coat.jpg', 1)`
      ).run()
      db.prepare(
        `INSERT INTO files (file_fingerprint, smart_name) VALUES ('fp-coat', '风衣')`
      ).run()
      db.prepare(`INSERT INTO tag_paths (path_id, code_path) VALUES (1, ?)`).run(
        `${DIMENSION_CODES.CONTENT_TAGS}/custom.life/custom.apparel/custom.coat`
      )
      db.prepare(
        `INSERT INTO file_tags_private (code, name)
         VALUES ('custom.life', '生活用品'), ('custom.apparel', '服饰'), ('custom.coat', '风衣')`
      ).run()
      db.prepare(
        `INSERT INTO file_tag_relations (file_fingerprint, path_id, tag_code, tag_group)
         VALUES ('fp-coat', 1, 'custom.coat', 'fused')`
      ).run()

      const svc = new FileSemanticRepresentationService({ db })
      const evidences = await svc.getSemanticEvidences([1], { requireVector: false })
      expect(evidences).toHaveLength(1)
      expect(evidences[0].keywords).toContain('风衣')
      // 近→远顺序：['服饰', '生活用品']，且已剔除根维度 builtin.content_tags 与叶自身 '风衣'
      expect(evidences[0].hypernymPaths).toEqual([['服饰', '生活用品']])
    } finally {
      db.close()
    }
  })

  it('AC-5 (T5): enforces <4KB payload, protects userRenamed & unclassified, strips illegal chars & prevents sibling collision', async () => {
    const dirs: PolishDirectorySkeletonInput[] = Array.from({ length: 60 }, (_, i) => ({
      id: `dir_${i}`,
      parentId: '',
      currentName: `目录_${i}`,
      fileCount: 100 - i,
      topKeywords: ['关键词甲', '关键词乙', '关键词丙', '关键词丁', '关键词戊'],
      sampleFileNames: [
        '示例文件名很长很长_001.pdf',
        '示例文件名很长很长_002.pdf',
        '示例文件名很长很长_003.pdf'
      ]
    }))
    dirs.push({
      id: '__unclassified__',
      parentId: '',
      currentName: SENTINEL_NAMES.UNCLASSIFIED,
      fileCount: 10
    })

    const built = buildPolishPayload(dirs, '整理工作文件', ['dir_0'])
    expect(built.payloadBytes).toBeLessThan(4096)
    expect(built.items.some(i => i.id === 'dir_0')).toBe(false)
    expect(built.items.some(i => i.id === '__unclassified__')).toBe(false)

    const sanitized = sanitizePolishedRenames(
      {
        dir_0: '不应覆盖用户手动改名',
        __unclassified__: '不应覆盖未归类',
        non_existent: '幽灵目录',
        dir_1: '财务/报销:清单*?',
        dir_2: '财务报销清单', // 与 dir_1 清洗后重名碰撞 -> 应被拒绝回退原名
        dir_3: 'A', // < 2 字符 -> 应被拒绝
        dir_4: '产品设计规范'
      },
      dirs,
      ['dir_0']
    )

    expect(sanitized.dir_0).toBeUndefined()
    expect(sanitized.__unclassified__).toBeUndefined()
    expect(sanitized.non_existent).toBeUndefined()
    expect(sanitized.dir_1).toBe('财务报销清单')
    expect(sanitized.dir_2).toBeUndefined()
    expect(sanitized.dir_3).toBeUndefined()
    expect(sanitized.dir_4).toBe('产品设计规范')

    const res = await polishClusterDirectoryNames(
      { directories: dirs.slice(0, 5), excludedDirIds: ['dir_0'] },
      async () => JSON.stringify({ renames: { dir_1: '财务票据', dir_0: '企图覆盖' } })
    )
    expect(res.success).toBe(true)
    expect(res.renames).toEqual({ dir_1: '财务票据' })

    // 兼容 <think> 思考块（内部含干扰花括号）+ Markdown 说明文字 + 尾随逗号
    const thinkRes = await polishClusterDirectoryNames(
      { directories: dirs.slice(0, 5), excludedDirIds: ['dir_0'] },
      async () =>
        '<think>分析输入 {"directories": [{"id":"dir_1"}]} 后给出简洁目录名</think>\n以下是优化结果：\n```json\n{"renames": {"dir_1": "报销凭证",}}\n```'
    )
    expect(thinkRes.success).toBe(true)
    expect(thinkRes.renames).toEqual({ dir_1: '报销凭证' })

    // 兼容模型省略外层 renames 包装、直接返回扁平映射
    const flatRes = await polishClusterDirectoryNames(
      { directories: dirs.slice(0, 5), excludedDirIds: ['dir_0'] },
      async () => '{"dir_1": "财务账单", "dir_2": "设计素材"}'
    )
    expect(flatRes.success).toBe(true)
    expect(flatRes.renames).toEqual({ dir_1: '财务账单', dir_2: '设计素材' })

    // 兼容模型回显 directories 数组结构
    const arrayRes = await polishClusterDirectoryNames(
      { directories: dirs.slice(0, 5), excludedDirIds: ['dir_0'] },
      async () => JSON.stringify({ directories: [{ id: 'dir_1', name: '发票归档' }] })
    )
    expect(arrayRes.success).toBe(true)
    expect(arrayRes.renames).toEqual({ dir_1: '发票归档' })

    // 兼容 maxTokens 截断导致的未闭合 JSON，抢救已完整输出的条目（含转义引号反解）
    const truncatedRes = await polishClusterDirectoryNames(
      { directories: dirs.slice(0, 5), excludedDirIds: ['dir_0'] },
      async () => '{"renames": {"dir_1": "财务\\"报表", "dir_2": "未写完的'
    )
    expect(truncatedRes.success).toBe(true)
    expect(truncatedRes.renames).toEqual({ dir_1: '财务报表' })

    // 未闭合 <think> 思考块中的伪键值对不得泄露进抢救逻辑
    const unclosedThinkRes = await polishClusterDirectoryNames(
      { directories: dirs.slice(0, 5), excludedDirIds: ['dir_0'] },
      async () => '<think>正在思考 {"dir_1": "草稿名称"} 还没写完'
    )
    expect(unclosedThinkRes.success).toBe(false)
    expect(unclosedThinkRes.renames).toEqual({})

    // 合法空重命名 {"renames": {}} 视为无需改动（success=true），{"renames": null} 视为非法（success=false）
    const emptyRenamesRes = await polishClusterDirectoryNames(
      { directories: dirs.slice(0, 5), excludedDirIds: ['dir_0'] },
      async () => '{"renames": {}}'
    )
    expect(emptyRenamesRes.success).toBe(true)
    expect(emptyRenamesRes.renames).toEqual({})

    const nullRenamesRes = await polishClusterDirectoryNames(
      { directories: dirs.slice(0, 5), excludedDirIds: ['dir_0'] },
      async () => '{"renames": null, "dir_1": "不应误落入扁平映射"}'
    )
    expect(nullRenamesRes.success).toBe(false)
    expect(nullRenamesRes.renames).toEqual({})

    // 纯自然语言垃圾输出仍应安全失败
    const invalidRes = await polishClusterDirectoryNames(
      { directories: dirs.slice(0, 5), excludedDirIds: ['dir_0'] },
      async () => '抱歉，我无法理解这个请求。'
    )
    expect(invalidRes.success).toBe(false)
    expect(invalidRes.renames).toEqual({})
  })

  it('AC-6 (T6): parses triplet filters/axes/residual, prevents false positives on "Python 语言教程"/"黑白照片", and conserves 100% files', async () => {
    // 1. 防误触测试
    const pyIntent = parseSmartClusterIntent('Python 语言教程')
    expect(pyIntent.axes).toEqual([])
    expect(pyIntent.hasExplicitAxes).toBe(false)

    const bwIntent = parseSmartClusterIntent('黑白照片')
    expect(bwIntent.axes).toEqual([])
    expect(bwIntent.hasExplicitAxes).toBe(false)

    // 显式前置引导词应正常命中
    expect(parseSmartClusterIntent('按颜色和语言整理').axes).toEqual(['color', 'language'])
    expect(parseSmartClusterIntent('按地点与年月归档').axes).toEqual(['location', 'year_month'])

    // 2. 三元组解析与文件 100% 守恒
    const intent = parseSmartClusterIntent('把 2025 年后的文档按作者整理')
    expect(intent.hasFilters).toBe(true)
    expect(intent.filters.yearMin).toBe(2025)
    expect(intent.filters.fileCategory).toBe('document')
    expect(intent.axes).toEqual(['author'])

    const files: IntentFileRecord[] = [
      {
        id: 1,
        fileFingerprint: 'fp1',
        name: '2025计划.docx',
        rawName: '2025计划.docx',
        path: '/w/2025计划.docx',
        createdAt: '2025-03-01',
        author: '张三',
        fileGroup: 'document'
      },
      {
        id: 2,
        fileFingerprint: 'fp2',
        name: '2026总结.pdf',
        rawName: '2026总结.pdf',
        path: '/w/2026总结.pdf',
        createdAt: '2026-01-15',
        author: '李四',
        fileGroup: 'document'
      },
      {
        id: 3,
        fileFingerprint: 'fp3',
        name: '2023旧文档.docx',
        rawName: '2023旧文档.docx',
        path: '/w/2023旧文档.docx',
        createdAt: '2023-05-10',
        author: '张三',
        fileGroup: 'document'
      },
      {
        id: 4,
        fileFingerprint: 'fp4',
        name: '2025照片.jpg',
        rawName: '2025照片.jpg',
        path: '/w/2025照片.jpg',
        createdAt: '2025-06-01',
        author: '王五',
        fileGroup: 'image'
      }
    ]

    const tree = await buildIntentAxisDirectoryTree({
      intent,
      files,
      maxDepth: 3,
      maxRootDirectories: 10,
      maxSubdirectories: 10,
      runHacOnFingerprints: async () => null
    })

    const totalConserved = tree.directories.reduce((sum, d) => sum + d.fileCount, 0)
    expect(totalConserved).toBe(4)
    expect(tree.directories.map(d => d.name)).toContain('张三')
    expect(tree.directories.map(d => d.name)).toContain('李四')
    const restNode = tree.directories.find(d => d.id === '__other_scope__')
    expect(restNode?.fileCount).toBe(2)

    // 3. 过滤 0 命中明确提示态
    const zeroIntent = parseSmartClusterIntent('把 2030 年后的视频按作者整理')
    const zeroTree = await buildIntentAxisDirectoryTree({
      intent: zeroIntent,
      files,
      maxDepth: 3,
      maxRootDirectories: 10,
      maxSubdirectories: 10,
      runHacOnFingerprints: async () => null
    })
    expect(zeroTree.filterZeroHit).toBe(true)
    expect(zeroTree.summaryOverride).toBeTruthy()
    expect(zeroTree.directories.reduce((sum, d) => sum + d.fileCount, 0)).toBe(4)
  })
})
