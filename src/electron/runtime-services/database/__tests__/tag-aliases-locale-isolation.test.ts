import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: () => undefined
    })
  }
}))

import { concept } from '@firefly/shared'
import {
  TagReconciliationArbiter,
  configureControlledPreResolver,
  preResolveControlledCandidates,
  resetControlledPreResolverForTest
} from '@firefly/core-engine'
import { GENESIS_V1_SCHEMA, seedTagAliasesSingleTable } from '../database'
import { databaseService } from '../database-service'
import { ensureActiveControlledCodesHydrated } from '../../config/config-db-taxonomy-seeder'
import type { ConfigDbTaxonomyHost } from '../../config/config-db-host'
import { omniClient, type OmniTagAliasRow } from '../../../services/omni-client'

const CJK_HAN_REGEX = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/

function createInMemoryDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(GENESIS_V1_SCHEMA)
  return db
}

describe('tag_aliases 写入侧严格语言隔离回归测试 (en-US 禁入中文 lemma)', () => {
  let db: Database.Database

  beforeEach(() => {
    db = createInMemoryDb()
    db.prepare(
      `INSERT INTO workspaces (workspace_id, path, name) VALUES (1, 'D:\\videos', 'videos')`
    ).run()
    db.prepare(
      `INSERT INTO workspace_directories (id, workspace_id, path, name) VALUES (1, 1, 'D:\\videos', 'videos')`
    ).run()
    db.prepare(
      `INSERT INTO files (file_fingerprint, size, extension, file_group)
       VALUES ('fp_vid_en_1', 204800, '.mp4', 'video')`
    ).run()
    db.prepare(
      `INSERT INTO workspace_files (workspace_id, directory_id, file_fingerprint, path, name, is_analyzed)
       VALUES (1, 1, 'fp_vid_en_1', 'D:\\videos\\clip.mp4', 'clip.mp4', 1)`
    ).run()
  })

  afterEach(() => {
    resetControlledPreResolverForTest()
    vi.restoreAllMocks()
    db.close()
  })

  it('en-US 环境下视觉/视频标签携带中文名入库时，绝不向 tag_aliases(en-US) 写入中文 lemma，且后续可正常回源英文规范名', async () => {
    const jungleCode = 'omw.08438533.n'
    const gogglesCode = 'omw.03445924.n'
    const allAgesCode = concept('全年龄')

    // 预置启动期已灌入的 en-US 规范名（模拟 source=dimension,tag 初值）
    seedTagAliasesSingleTable(db, 'en-US', [
      { tagCode: allAgesCode, lemma: 'All Ages', isCanonical: true, n: 1, count: 100 }
    ])

    const persistedBatches: string[][] = []
    configureControlledPreResolver({
      findLocalCode: () => undefined,
      inspectTags: async () => [],
      seedAliasRows: () => 0,
      onControlledCodesPersisted: codes => {
        persistedBatches.push(codes)
      }
    })

    // 模拟视频切片聚合/视觉分析在 en-US 界面下将带中文 tagName 的受控标签送入 TagReconciliationArbiter
    TagReconciliationArbiter.reconcileAndSave({
      db,
      fileFingerprint: 'fp_vid_en_1',
      language: 'en-US',
      groundTruthTags: [
        {
          tagName: '丛林',
          tagCode: jungleCode,
          code: jungleCode,
          confidence: 0.91,
          group: 'visual'
        },
        {
          tagName: 'goggles',
          tagCode: gogglesCode,
          code: gogglesCode,
          confidence: 0.89,
          group: 'visual'
        },
        {
          tagName: '全年龄',
          tagCode: allAgesCode,
          code: allAgesCode,
          confidence: 0.99,
          group: 'fact'
        }
      ],
      clearTagGroups: []
    })

    // 1. Ticket 03：切断业务裸词写 tag_aliases——saver 零写入 tag_aliases（既无中文占坑，也无英文业务裸词直写），
    //    仅通过 onControlledCodesPersisted 通知主进程微批补译
    const enRows = db
      .prepare(`SELECT tag_code, lemma, is_canonical FROM tag_aliases WHERE locale = 'en-US'`)
      .all() as Array<{ tag_code: string; lemma: string; is_canonical: number }>

    const cjkRows = enRows.filter(r => CJK_HAN_REGEX.test(r.lemma))
    expect(cjkRows).toEqual([])
    expect(enRows.find(r => r.tag_code === jungleCode)).toBeUndefined()
    expect(enRows.find(r => r.tag_code === gogglesCode)).toBeUndefined()
    expect(persistedBatches.flat()).toEqual(
      expect.arrayContaining([jungleCode, gogglesCode, allAgesCode])
    )

    // 2. 后续 ensureActiveControlledCodesHydrated 必须能从 Omni 补齐真正英文规范名
    const mockAliasRows: OmniTagAliasRow[] = [
      { tag_code: jungleCode, lemma: 'jungle', is_canonical: true, n: 1, count: 50 },
      { tag_code: gogglesCode, lemma: 'goggles', is_canonical: true, n: 1, count: 40 }
    ]
    const getSpy = vi.spyOn(omniClient, 'getTaxonomyAliases').mockResolvedValue(mockAliasRows)
    const rebuildSpy = vi
      .spyOn(databaseService, 'rebuildDebugTagViewsForLanguage')
      .mockImplementation(() => {})

    const host = {
      getTaxonomySeedEpoch: () => 1,
      getUnresolvableCodeCache: () => new Map<string, Set<string>>()
    } as Pick<
      ConfigDbTaxonomyHost,
      'getTaxonomySeedEpoch' | 'getUnresolvableCodeCache'
    > as ConfigDbTaxonomyHost

    const ok = await ensureActiveControlledCodesHydrated(host, db, 'en-US')
    expect(ok).toBe(true)
    expect(getSpy).toHaveBeenCalledWith(
      'en-US',
      expect.objectContaining({ codes: expect.arrayContaining([jungleCode, gogglesCode]) })
    )
    expect(rebuildSpy).toHaveBeenCalledWith('en-US')

    const hydratedJungle = db
      .prepare(
        `SELECT lemma FROM tag_aliases WHERE locale = 'en-US' AND tag_code = ? AND is_canonical = 1`
      )
      .get(jungleCode) as { lemma?: string } | undefined
    expect(hydratedJungle?.lemma).toBe('jungle')
    const hydratedGoggles = db
      .prepare(
        `SELECT lemma FROM tag_aliases WHERE locale = 'en-US' AND tag_code = ? AND is_canonical = 1`
      )
      .get(gogglesCode) as { lemma?: string } | undefined
    expect(hydratedGoggles?.lemma).toBe('goggles')
  })

  it('seedTagAliasesSingleTable 在非中日语言下拦截汉字与裸受控码，在 zh-CN/ja-JP 下放行合法词形', () => {
    const writtenEn = seedTagAliasesSingleTable(db, 'en-US', [
      { tagCode: 'omw.06508816.n', lemma: '文件', isCanonical: true },
      { tagCode: 'omw.06508816.n', lemma: 'omw.06508816.n', isCanonical: true },
      { tagCode: 'omw.06508816.n', lemma: 'file', isCanonical: true }
    ])
    expect(writtenEn).toBe(1)

    const enRows = db
      .prepare(`SELECT tag_code, lemma FROM tag_aliases WHERE locale = 'en-US'`)
      .all() as Array<{ tag_code: string; lemma: string }>
    expect(enRows).toEqual([{ tag_code: 'omw.06508816.n', lemma: 'file' }])

    const writtenZh = seedTagAliasesSingleTable(db, 'zh-CN', [
      { tagCode: 'omw.06508816.n', lemma: '文件', isCanonical: true }
    ])
    expect(writtenZh).toBe(1)

    const writtenJa = seedTagAliasesSingleTable(db, 'ja-JP', [
      { tagCode: 'omw.06508816.n', lemma: 'ファイル', isCanonical: true },
      { tagCode: 'omw.06508816.n', lemma: '書類', isCanonical: false }
    ])
    expect(writtenJa).toBe(2)
  })

  it('preResolveControlledCandidates 在 en-US 下回源命中时，不将中文原始 lemma 作为别名写入 en-US', async () => {
    const seededBatches: Array<{
      locale: string
      rows: Array<{ tagCode: string; lemma: string; isCanonical: boolean }>
    }> = []

    configureControlledPreResolver({
      findLocalCode: () => undefined,
      inspectTags: async () => [
        {
          tagName: '丛林',
          isControlled: true,
          code: 'omw.08438533.n',
          canonicalName: 'jungle'
        }
      ],
      seedAliasRows: (rows, locale) => {
        seededBatches.push({ locale, rows })
        return seedTagAliasesSingleTable(db, locale, rows)
      }
    })

    await preResolveControlledCandidates(['丛林'], 'en-US')

    expect(seededBatches).toHaveLength(1)
    expect(seededBatches[0].rows).toEqual([
      { tagCode: 'omw.08438533.n', lemma: 'jungle', isCanonical: true }
    ])

    const enRows = db
      .prepare(`SELECT tag_code, lemma, is_canonical FROM tag_aliases WHERE locale = 'en-US'`)
      .all() as Array<{ tag_code: string; lemma: string; is_canonical: number }>
    expect(enRows).toEqual([{ tag_code: 'omw.08438533.n', lemma: 'jungle', is_canonical: 1 }])
  })
})
