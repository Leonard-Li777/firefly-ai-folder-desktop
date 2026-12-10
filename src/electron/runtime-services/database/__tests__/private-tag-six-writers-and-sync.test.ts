/**
 * Ticket 04 回归测试：`file_tags_private` 完整双向 CHECK 围栏、6 处生产写口收口、
 * `_ext.*` 跨语种展示/检索/上行自洽与云端 `origin_locale` 防洗白。
 */

import Database from 'better-sqlite3'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

vi.mock('electron-conf', () => ({
  Conf: class MockConf {
    store: Record<string, any> = {}
    get(key: string, defaultVal?: any) {
      return key in this.store ? this.store[key] : defaultVal
    }
    set(key: string, val: any) {
      this.store[key] = val
    }
  }
}))

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => os.tmpdir()),
    getAppPath: vi.fn(() => process.cwd()),
    isPackaged: false
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [])
  },
  net: {
    isOnline: vi.fn(() => true)
  }
}))

vi.mock('@/electron/runtime-services/database/database-service', () => ({
  databaseService: {
    db: null,
    getCurrentLanguage: vi.fn(() => 'zh-CN'),
    resolveUniqueSmartName: vi.fn(async (name: string) => name),
    addDirectory: vi.fn(async () => 1),
    findRootWorkspaceDirectory: vi.fn(async () => null),
    syncFTSTags: vi.fn()
  }
}))

vi.mock('@/electron/runtime-services/system/magika-service', () => ({
  magikaService: { identifyFile: vi.fn(async () => null) }
}))

vi.mock('@/electron/runtime-services/filesystem/thumbnail-service', () => ({
  thumbnailService: {
    generateThumbnail: vi.fn(async () => ({ success: false })),
    getOrGenerateOriginalTranscodedImage: vi.fn(async () => undefined)
  }
}))

vi.mock('@app/languages', () => ({ t: (key: string) => key }))

import {
  GENESIS_V1_SCHEMA,
  registerDatabaseFunctions
} from '@/electron/runtime-services/database/database'
import {
  setDisplayLocaleReader,
  readDisplayLocale
} from '@/electron/runtime-services/database/database-service/display-locale-seam'

const setDisplayLocale = (locale: string) => setDisplayLocaleReader(() => locale)
import { resolveTagDisplayNamesSSOT } from '@/electron/runtime-services/database/database-service/tag-display-ssot'
import { saveCloudResult } from '@/electron/runtime-services/analysis-queue-service/file-processor/save-cloud-result'
import { applyMockResultImpl } from '@/electron/runtime-services/analysis-queue-service/file-processor/test-mode-interceptor'
import { batchApplyTags } from '@/electron/runtime-services/database/database-service/query-proxy-tag-batch'
import { DatabaseAdapter } from '@/electron/adapters/database-adapter'
import { TagReconciliationSaver } from '@firefly/core-engine'
import {
  concept,
  insertTagToDb,
  upsertFileTagPrivate,
  normalizeLocaleTag,
  DIMENSION_CODES
} from '@firefly/shared'

function createGenesisDb(): Database.Database {
  const db = new Database(':memory:')
  registerDatabaseFunctions(db)
  db.exec(GENESIS_V1_SCHEMA)
  db.prepare(
    `INSERT INTO workspaces (workspace_id, path, name, type) VALUES (1, '/tmp/ws', 'ws', 'SPEEDY')`
  ).run()
  db.prepare(
    `INSERT INTO workspace_directories (id, workspace_id, path, name) VALUES (1, 1, '/tmp/ws', 'ws')`
  ).run()
  return db
}

function seedFile(db: Database.Database, fp: string, filePath: string): void {
  const now = new Date().toISOString()
  db.prepare(
    `INSERT OR IGNORE INTO files (file_fingerprint, extension, file_group, size, sync_status)
     VALUES (?, '.png', 'image', 1024, 0)`
  ).run(fp)
  db.prepare(
    `INSERT OR IGNORE INTO workspace_files (
       workspace_id, directory_id, file_fingerprint, path, name, is_analyzed, created_at, modified_at
     ) VALUES (1, 1, ?, ?, 'sample.png', 1, ?, ?)`
  ).run(fp, filePath, now, now)
}

describe('Ticket 04: file_tags_private 双向 CHECK 围栏、6 写口收口与云端防洗白', () => {
  let db: Database.Database
  let tmpFile: string

  beforeEach(async () => {
    db = createGenesisDb()
    setDisplayLocale('zh-CN')
    const { databaseService } =
      await import('@/electron/runtime-services/database/database-service')
    ;(databaseService as any).db = db
    tmpFile = path.join(
      os.tmpdir(),
      `t04-e2e-${Date.now()}-${Math.random().toString(36).slice(2)}.png`
    )
    fs.writeFileSync(tmpFile, 'png-bytes')
  })

  afterEach(() => {
    db?.close()
    try {
      fs.unlinkSync(tmpFile)
    } catch {}
    vi.restoreAllMocks()
  })

  describe('1. GENESIS_V1_SCHEMA file_tags_private 完整双向 CHECK 围栏', () => {
    it('拒绝受控/大写/含空格/退化点号/非法前缀/dim.*/非ASCII/纯空白 name，放行合法私有码', () => {
      const insertStmt = db.prepare(
        `INSERT INTO file_tags_private (code, name, origin_locale, source) VALUES (?, ?, 'zh-CN', 'user')`
      )

      const invalidCases: Array<[string, string]> = [
        ['omw.02084071.n', '狗'],
        ['OMW.02084071.N', '狗'],
        ['hownet.000000043396.n', '作者'],
        ['builtin.image', '图片'],
        ['dim.content_tags', '内容标签'],
        ['foo.bar', '非法前缀'],
        ['_ext.has space', '含空格'],
        ['_ext.', '尾点号'],
        ['_ext..a', '双点号'],
        ['_ext.UpperCase', '含大写'],
        ['_ext.中文标签', '非ASCII码'],
        ['_ext.valid_code', '   '],
        ['_ext.valid_code2', '']
      ]

      for (const [code, name] of invalidCases) {
        expect(
          () => insertStmt.run(code, name),
          `应当拒绝 code=${code}, name=${JSON.stringify(name)}`
        ).toThrow(/CHECK constraint failed/)
      }

      expect(() => insertStmt.run('_ext.kyoto_trip.12345678', '2026京都行')).not.toThrow()
      expect(() => insertStmt.run('user.my_tag', '我的标签')).not.toThrow()
      expect(() => insertStmt.run('custom.project_x', '项目X')).not.toThrow()
    })
  })

  describe('2. tag-utils::insertTagToDb 确定性纯 ASCII 派生与显式 originLocale', () => {
    it('传入中文开放词与 zh-CN 产出合法纯 ASCII _ext.* 码，并持久化 origin_locale', () => {
      seedFile(db, 'fp-tag-utils-1', tmpFile)
      insertTagToDb(
        db,
        'fp-tag-utils-1',
        '2026京都行',
        undefined,
        0,
        DIMENSION_CODES.CONTENT_TAGS,
        'user',
        '',
        '',
        1,
        { category: 'image', extension: '.png', filePath: tmpFile },
        1.0,
        'zh-CN'
      )

      const row = db
        .prepare(
          `SELECT code, name, origin_locale, sync_status FROM file_tags_private WHERE name = '2026京都行'`
        )
        .get() as
        { code: string; name: string; origin_locale: string; sync_status: number } | undefined

      expect(row).toBeDefined()
      expect(row!.code).toMatch(/^_ext\.[a-z0-9_]+\.[0-9a-f]{8}$/)
      expect(row!.origin_locale).toBe('zh-CN')
      expect(row!.sync_status).toBe(0)
    })

    it('移除静默空 catch {}：数据库致命错误原样向上抛出', () => {
      const brokenDb = {
        prepare: () => {
          throw new Error('SQLITE_BUSY: database is locked')
        },
        transaction: (fn: any) => fn
      }
      expect(() =>
        insertTagToDb(
          brokenDb,
          'fp-busy',
          '独立自建测试词',
          undefined,
          0,
          DIMENSION_CODES.CONTENT_TAGS,
          'user',
          '',
          '',
          1,
          undefined,
          1.0,
          'zh-CN'
        )
      ).toThrow(/SQLITE_BUSY/)
    })
  })

  describe('3. 全仓其余 5 处写口统一收口至 upsertFileTagPrivate', () => {
    it('TagReconciliationSaver.saveTags 写入 _ext.* 并携带 normalizeLocaleTag(language)', () => {
      seedFile(db, 'fp-saver-1', tmpFile)
      TagReconciliationSaver.saveTags(
        db,
        'fp-saver-1',
        [
          {
            tagName: '京都樱花季',
            viaParentCode: DIMENSION_CODES.CONTENT_TAGS,
            confidence: 0.95,
            source: 'ai',
            group: 'ai'
          } as any
        ],
        0,
        0,
        'zh-CN'
      )

      const row = db
        .prepare(
          `SELECT code, name, origin_locale, source FROM file_tags_private WHERE name = '京都樱花季'`
        )
        .get() as { code: string; name: string; origin_locale: string; source: string } | undefined

      expect(row).toBeDefined()
      expect(row!.code).toMatch(/^_ext\.[a-z0-9_]+\.[0-9a-f]{8}$/)
      expect(row!.origin_locale).toBe('zh-CN')
      expect(row!.source).toBe('expanded')
    })

    it('query-proxy-tag-batch::batchApplyTags 写入用户私有标签并记录 host.currentLanguage', async () => {
      seedFile(db, 'fp-batch-1', tmpFile)
      const wf = db
        .prepare(`SELECT id FROM workspace_files WHERE file_fingerprint = 'fp-batch-1'`)
        .get() as { id: number }

      const host: any = {
        db,
        currentLanguage: 'zh-CN',
        resolveDimensionCode: () => DIMENSION_CODES.CONTENT_TAGS,
        resolveTagCode: () => null,
        resolveBatchTagProvenanceGroup: () => 'user',
        resolveBatchTagScopeMode: () => 'multi',
        syncFTSTags: vi.fn(),
        clearDimensionsCache: vi.fn()
      }

      const res = await batchApplyTags(host, {
        fileIds: [wf.id],
        addTags: [{ tagName: '2026京都行', dimensionCode: DIMENSION_CODES.CONTENT_TAGS }]
      })

      expect(res.successCount).toBe(1)
      const row = db
        .prepare(
          `SELECT code, name, origin_locale, source FROM file_tags_private WHERE name = '2026京都行'`
        )
        .get() as { code: string; name: string; origin_locale: string; source: string } | undefined
      expect(row).toBeDefined()
      expect(row!.origin_locale).toBe('zh-CN')
      expect(row!.source).toBe('user')
    })

    it('test-mode-interceptor::applyMockResultImpl 过滤受控/dim.* 前缀并以 origin_locale = und 落盘合法私有标签', async () => {
      const mockDataRef: any = {
        current: {
          workspace_files: [
            { name: path.basename(tmpFile), file_fingerprint: 'fp-mock-1', is_analyzed: 1 }
          ],
          files: [{ file_fingerprint: 'fp-mock-1', size: 1024, file_group: 'image' }],
          file_tags_private: [
            { code: 'omw.02084071.n', name: '狗', parent_codes: '[]' },
            { code: 'dim.legacy', name: '旧维度', parent_codes: '[]' },
            {
              code: '_ext.mock_trip.12345678',
              name: '模拟旅行',
              parent_codes: `["${DIMENSION_CODES.CONTENT_TAGS}"]`
            }
          ],
          file_tag_relations: [
            {
              file_fingerprint: 'fp-mock-1',
              tag_code: 'omw.02084071.n',
              via_parent_code: DIMENSION_CODES.CONTENT_TAGS
            },
            {
              file_fingerprint: 'fp-mock-1',
              tag_code: 'dim.legacy',
              via_parent_code: DIMENSION_CODES.CONTENT_TAGS
            },
            {
              file_fingerprint: 'fp-mock-1',
              tag_code: '_ext.mock_trip.12345678',
              via_parent_code: DIMENSION_CODES.CONTENT_TAGS
            }
          ]
        }
      }

      const ok = await applyMockResultImpl(mockDataRef, 1, tmpFile, 1, {
        updateItemStatus: vi.fn(),
        getCachedIgnoreRules: () => []
      } as any)

      expect(ok).toBe(true)
      const rows = db
        .prepare(`SELECT code, name, origin_locale FROM file_tags_private ORDER BY code`)
        .all() as Array<{ code: string; name: string; origin_locale: string }>

      expect(rows).toEqual([
        { code: '_ext.mock_trip.12345678', name: '模拟旅行', origin_locale: 'und' }
      ])
    })

    it('database-adapter::dimensions.create 过滤受控/dim.* 并以 readDisplayLocale() 写入合法私有维度', async () => {
      setDisplayLocale('fr-FR')
      const adapter = new DatabaseAdapter()

      await adapter.dimensions.create({ id: 'omw.02084071.n', name: '狗' })
      await adapter.dimensions.create({ id: 'builtin.content_tags', name: '内容标签' })
      await adapter.dimensions.create({ id: 'dim.old_dim', name: '废弃维度' })
      await adapter.dimensions.create({
        id: 'user.travel_album',
        name: '旅行相册',
        isAIGenerated: false
      })

      const rows = db
        .prepare(`SELECT code, name, origin_locale, source FROM file_tags_private ORDER BY code`)
        .all() as Array<{ code: string; name: string; origin_locale: string; source: string }>

      expect(rows).toEqual([
        { code: 'user.travel_album', name: '旅行相册', origin_locale: 'fr-FR', source: 'user' }
      ])
    })
  })

  describe('4. _ext.* 跨语言展示/检索自洽与云端防洗白', () => {
    it('zh-CN 创建 _ext.* ("2026京都行") → 切至 en-US 后展示名、词面检索与上行 origin_locale 均保持一致', () => {
      const code = '_ext.2026_jing_du_xing.a1b2c3d4'
      const res = upsertFileTagPrivate(db, {
        code,
        name: '2026京都行',
        originLocale: 'zh-CN',
        source: 'user',
        parentCodes: [DIMENSION_CODES.CONTENT_TAGS]
      })
      expect(res).toEqual({ written: true })

      // 切换至英文界面
      setDisplayLocale('en-US')
      expect(readDisplayLocale()).toBe('en-US')

      // 1) 读侧 SSOT 展示名仍为原语 "2026京都行"
      const displayMap = resolveTagDisplayNamesSSOT(db, [code], 'en-US')
      expect(displayMap[code]).toBe('2026京都行')

      // 2) 词面 LIKE 检索命中
      const hit = db
        .prepare(`SELECT code, name, origin_locale FROM file_tags_private WHERE name LIKE ?`)
        .get('%京都%') as { code: string; name: string; origin_locale: string } | undefined
      expect(hit?.code).toBe(code)
      expect(hit?.origin_locale).toBe('zh-CN')

      // 3) 云同步上行透传 origin_locale 仍为 'zh-CN'（不受 en-US 界面语种影响）
      expect(normalizeLocaleTag(hit?.origin_locale)).toBe('zh-CN')
    })

    it('saveCloudResult 防洗白：缺省/非法 locale 落 und + sync_status=1，非法 source 归一 user，单调升级保真 sync_status', async () => {
      // 第 1 步：云端下行携带非法/缺失 locale（null / 'zh_CN'）与非法 source（'ai_magic'）
      await saveCloudResult(
        { id: 1, path: tmpFile, name: 'a.png', type: '.png' } as any,
        'fp-cloud-1',
        {
          tags: [
            {
              code: '_ext.kyoto_cloud.11112222',
              name: '京都红叶行',
              locale: null,
              source: 'ai_magic',
              via_parent_code: DIMENSION_CODES.CONTENT_TAGS,
              tag_group: 'ai'
            },
            {
              code: '_ext.osaka_cloud.33334444',
              name: '大阪美食',
              locale: 'zh_CN',
              source: 'expanded',
              via_parent_code: DIMENSION_CODES.CONTENT_TAGS,
              tag_group: 'ai'
            }
          ]
        },
        true,
        1,
        () => 'mock-model'
      )

      const row1 = db
        .prepare(
          `SELECT name, origin_locale, source, sync_status, parent_codes, meta FROM file_tags_private WHERE code = '_ext.kyoto_cloud.11112222'`
        )
        .get() as any
      expect(row1.name).toBe('京都红叶行')
      expect(row1.origin_locale).toBe('und')
      expect(row1.source).toBe('user')
      expect(row1.sync_status).toBe(1)

      const row2 = db
        .prepare(
          `SELECT name, origin_locale, source, sync_status FROM file_tags_private WHERE code = '_ext.osaka_cloud.33334444'`
        )
        .get() as any
      expect(row2.origin_locale).toBe('und')
      expect(row2.source).toBe('expanded')
      expect(row2.sync_status).toBe(1)

      // 切换至 en-US，上行透传仍为 'und'
      setDisplayLocale('en-US')
      expect(normalizeLocaleTag(row1.origin_locale)).toBe('und')

      // 第 2 步：准备一条本地待上行（sync_status = 0, origin_locale = 'und'）记录
      upsertFileTagPrivate(db, {
        code: '_ext.local_pending.55556666',
        name: '本地待同步',
        originLocale: 'und',
        initialSyncStatus: 0,
        source: 'user',
        parentCodes: [DIMENSION_CODES.CONTENT_TAGS],
        meta: { customFlag: true }
      })

      // 第 3 步：后续云端下行携带 'zh-CN'（initialSyncStatus = 1）
      // - 原 sync_status = 1 的行升级为 'zh-CN' 且 sync_status 保持 1（不无效回推）
      // - 原 sync_status = 0 的行升级为 'zh-CN' 且 sync_status 保持 0（不丢弃本地待上行变更）
      // - name / parent_codes / meta 均不被覆写
      await saveCloudResult(
        { id: 1, path: tmpFile, name: 'a.png', type: '.png' } as any,
        'fp-cloud-1',
        {
          tags: [
            {
              code: '_ext.kyoto_cloud.11112222',
              name: '被改名企图',
              locale: 'zh-CN',
              source: 'expanded',
              via_parent_code: concept('画质等级'),
              tag_group: 'ai'
            },
            {
              code: '_ext.local_pending.55556666',
              name: '远程企图覆盖名',
              locale: 'zh-CN',
              source: 'expanded',
              via_parent_code: DIMENSION_CODES.CONTENT_TAGS,
              tag_group: 'ai'
            }
          ]
        },
        true,
        1,
        () => 'mock-model'
      )

      const upgradedCloudRow = db
        .prepare(
          `SELECT name, origin_locale, sync_status, parent_codes, meta FROM file_tags_private WHERE code = '_ext.kyoto_cloud.11112222'`
        )
        .get() as any
      expect(upgradedCloudRow.origin_locale).toBe('zh-CN')
      expect(upgradedCloudRow.sync_status).toBe(1)
      expect(upgradedCloudRow.name).toBe('京都红叶行')
      expect(upgradedCloudRow.parent_codes).toBe(row1.parent_codes)
      expect(upgradedCloudRow.meta).toBe(row1.meta)

      const upgradedPendingRow = db
        .prepare(
          `SELECT name, origin_locale, sync_status, meta FROM file_tags_private WHERE code = '_ext.local_pending.55556666'`
        )
        .get() as any
      expect(upgradedPendingRow.origin_locale).toBe('zh-CN')
      expect(upgradedPendingRow.sync_status).toBe(0)
      expect(upgradedPendingRow.name).toBe('本地待同步')
      expect(JSON.parse(upgradedPendingRow.meta)).toEqual({ customFlag: true })

      // 第 4 步：本地写口（initialSyncStatus = 0）触发 'und' → 'zh-CN' 升级时重置 sync_status = 0
      upsertFileTagPrivate(db, {
        code: '_ext.osaka_cloud.33334444',
        name: '本地改名企图',
        originLocale: 'zh-CN',
        initialSyncStatus: 0,
        source: 'user'
      })
      const localUpgraded = db
        .prepare(
          `SELECT name, origin_locale, sync_status FROM file_tags_private WHERE code = '_ext.osaka_cloud.33334444'`
        )
        .get() as any
      expect(localUpgraded.origin_locale).toBe('zh-CN')
      expect(localUpgraded.sync_status).toBe(0)
      expect(localUpgraded.name).toBe('大阪美食')
    })
  })
})
