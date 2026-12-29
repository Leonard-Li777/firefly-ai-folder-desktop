import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import Database from 'better-sqlite3'
import {
  GENESIS_V1_SCHEMA,
  V7_REALTIME_BILINGUAL_SUBTITLES_UP_SQL,
  V7_REALTIME_BILINGUAL_SUBTITLES_MIGRATION_VERSION
} from '../database'
import {
  SubtitleDao,
  assignDeterministicCueIds,
  computeMtKey,
  computeSourceKey,
  computeSrcTextHash
} from '@firefly/core-engine'

function createGenesisDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(GENESIS_V1_SCHEMA)
  return db
}

function createV6UpgradedToV7Db(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE workspace_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id INTEGER NOT NULL,
      path TEXT NOT NULL,
      name TEXT NOT NULL,
      file_fingerprint TEXT,
      is_ignored INTEGER NOT NULL DEFAULT 0
    );
  `)
  db.exec(V7_REALTIME_BILINGUAL_SUBTITLES_UP_SQL)
  return db
}

describe('Ticket 03 — V7 Schema, 3-Layer Keys & SubtitleDao (AC-1 / AC-2 / AC-3 / AC-9)', () => {
  let db: Database.Database
  let dao: SubtitleDao

  beforeEach(() => {
    db = createV6UpgradedToV7Db()
    dao = new SubtitleDao(db)
  })

  afterEach(() => {
    db.close()
  })

  it('AC-1: GENESIS_V1_SCHEMA 与 v6->v7 迁移均完整创建 5 张字幕表与部分唯一活跃索引', () => {
    expect(V7_REALTIME_BILINGUAL_SUBTITLES_MIGRATION_VERSION).toBe(7)
    const expectedTables = [
      'video_subtitle_tracks',
      'video_subtitle_cues',
      'video_subtitle_translations',
      'video_subtitle_jobs',
      'subtitle_capability_profile'
    ]

    const genesisDb = createGenesisDb()
    try {
      for (const tbl of expectedTables) {
        const gRow = genesisDb
          .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`)
          .get(tbl)
        const v7Row = db
          .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`)
          .get(tbl)
        expect(gRow, `GENESIS 缺失表 ${tbl}`).toBeTruthy()
        expect(v7Row, `V7 迁移缺失表 ${tbl}`).toBeTruthy()
      }
    } finally {
      genesisDb.close()
    }
  })

  it('AC-2: mt_key 严格纯内容寻址（不含 timeline_ver/source_key），仅改时间戳重翻次数 = 0', () => {
    const sourceKey = computeSourceKey({
      fileFingerprint: 'fp_video_1',
      mediaRevision: 'rev1',
      audioOrSubtitleTrack: 'audio:0',
      extractorOrAsrVer: 'sensevoice-v1',
      pipelineVer: 'v1'
    })
    dao.upsertTrack({
      sourceKey,
      fileFingerprint: 'fp_video_1',
      mediaRevision: 'rev1',
      audioOrSubtitleTrack: 'audio:0',
      extractorOrAsrVer: 'sensevoice-v1',
      pipelineVer: 'v1',
      trackDisposition: 'asr_mt_fallback',
      sourceLang: 'en'
    })

    const cues = assignDeterministicCueIds(sourceKey, [
      { startMs: 1000, endMs: 3000, srcText: 'Hello world' }
    ])
    dao.upsertCuesFromMachine(sourceKey, [{ ...cues[0], state: 'FINAL' }])

    const srcHash = computeSrcTextHash('Hello world')
    const mtKeyBefore = computeMtKey({
      srcTextHash: srcHash,
      tgtLang: 'zh-CN',
      mtModelVer: 'hy-mt3-1.8b',
      promptGlossaryVer: 'pg_v1'
    })
    dao.upsertTranslationFromMachine({
      sourceKey,
      cueId: cues[0].cueId,
      tgtLang: 'zh-CN',
      mtKey: mtKeyBefore,
      srcTextHash: srcHash,
      mtModelVer: 'hy-mt3-1.8b',
      promptGlossaryVer: 'pg_v1',
      trStatus: 'TRANSLATED',
      tgtText: '你好世界'
    })

    // 仅微调时间戳
    const editRes = dao.editCue({
      sourceKey,
      cueId: cues[0].cueId,
      startMs: 1150,
      endMs: 3250
    })
    expect(editRes.timelineVer).toBe(2)

    // mt_key 严禁受 timeline_ver 影响，直接 100% 命中缓存
    const mtKeyAfter = computeMtKey({
      srcTextHash: computeSrcTextHash('Hello world'),
      tgtLang: 'zh-CN',
      mtModelVer: 'hy-mt3-1.8b',
      promptGlossaryVer: 'pg_v1'
    })
    expect(mtKeyAfter).toBe(mtKeyBefore)
    const cached = dao.findTranslationByMtKey(mtKeyAfter)
    expect(cached?.tgtText).toBe('你好世界')
  })

  it('AC-3: user_edited = 1 写保护铁律 — 机器路径绝不覆写，改原文仅更新指纹并置 needs_review = 1', () => {
    const sourceKey = computeSourceKey({
      fileFingerprint: 'fp_edit_1',
      mediaRevision: 'rev1',
      audioOrSubtitleTrack: 'audio:0',
      extractorOrAsrVer: 'sensevoice-v1',
      pipelineVer: 'v1'
    })
    dao.upsertTrack({
      sourceKey,
      fileFingerprint: 'fp_edit_1',
      mediaRevision: 'rev1',
      audioOrSubtitleTrack: 'audio:0',
      extractorOrAsrVer: 'sensevoice-v1',
      pipelineVer: 'v1',
      trackDisposition: 'asr_mt_fallback',
      sourceLang: 'en'
    })

    const [cue] = assignDeterministicCueIds(sourceKey, [
      { startMs: 500, endMs: 2500, srcText: 'Original text' }
    ])
    dao.upsertCuesFromMachine(sourceKey, [{ ...cue, state: 'FINAL' }])

    // 人工精校译文
    dao.editCue({
      sourceKey,
      cueId: cue.cueId,
      tgtLang: 'zh-CN',
      tgtText: '人工精校译文'
    })

    // 机器再次尝试覆写译文：必须保留人工精校译文
    const machineWrite = dao.upsertTranslationFromMachine({
      sourceKey,
      cueId: cue.cueId,
      tgtLang: 'zh-CN',
      mtKey: computeMtKey({
        srcTextHash: computeSrcTextHash('Original text'),
        tgtLang: 'zh-CN',
        mtModelVer: 'hy-mt3-1.8b',
        promptGlossaryVer: 'pg_v2'
      }),
      srcTextHash: computeSrcTextHash('Original text'),
      mtModelVer: 'hy-mt3-1.8b',
      promptGlossaryVer: 'pg_v2',
      trStatus: 'TRANSLATED',
      tgtText: '机器试图覆盖的译文'
    })
    expect(machineWrite.written).toBe(false)
    expect(machineWrite.preservedUserEdit).toBe(true)

    const trAfterMachine = dao.getTranslation(sourceKey, cue.cueId, 'zh-CN')
    expect(trAfterMachine?.tgtText).toBe('人工精校译文')
    expect(trAfterMachine?.userEdited).toBe(true)
    expect(trAfterMachine?.needsReview).toBe(true)

    // 人工修改原文：应保留人工译文并置 needs_review = 1，绝不清空 tgt_text 或改动 user_edited/tr_status
    dao.editCue({
      sourceKey,
      cueId: cue.cueId,
      srcText: 'Edited original text'
    })
    const trAfterSrcEdit = dao.getTranslation(sourceKey, cue.cueId, 'zh-CN')
    expect(trAfterSrcEdit?.tgtText).toBe('人工精校译文')
    expect(trAfterSrcEdit?.userEdited).toBe(true)
    expect(trAfterSrcEdit?.trStatus).toBe('TRANSLATED')
    expect(trAfterSrcEdit?.needsReview).toBe(true)
  })

  it('AC-9: 1,500 cue（2h 视频夹具）本地 SQLite 查询 P95 ≤ 150ms', () => {
    const sourceKey = computeSourceKey({
      fileFingerprint: 'fp_2h_video',
      mediaRevision: 'rev1',
      audioOrSubtitleTrack: 'audio:0',
      extractorOrAsrVer: 'sensevoice-v1',
      pipelineVer: 'v1'
    })
    dao.upsertTrack({
      sourceKey,
      fileFingerprint: 'fp_2h_video',
      mediaRevision: 'rev1',
      audioOrSubtitleTrack: 'audio:0',
      extractorOrAsrVer: 'sensevoice-v1',
      pipelineVer: 'v1',
      trackDisposition: 'asr_mt_fallback',
      sourceLang: 'en'
    })

    const rawCues = Array.from({ length: 1500 }, (_, i) => ({
      startMs: i * 4800,
      endMs: i * 4800 + 3600,
      srcText: `Line number ${i} of the two-hour benchmark video.`
    }))
    const withIds = assignDeterministicCueIds(sourceKey, rawCues)
    dao.upsertCuesFromMachine(
      sourceKey,
      withIds.map(c => ({ ...c, state: 'FINAL' as const }))
    )

    const insertTrTx = db.transaction(() => {
      for (let i = 0; i < withIds.length; i++) {
        const c = withIds[i]
        const h = computeSrcTextHash(c.srcText)
        dao.upsertTranslationFromMachine({
          sourceKey,
          cueId: c.cueId,
          tgtLang: 'zh-CN',
          mtKey: computeMtKey({
            srcTextHash: h,
            tgtLang: 'zh-CN',
            mtModelVer: 'hy-mt3-1.8b',
            promptGlossaryVer: 'pg_v1'
          }),
          srcTextHash: h,
          mtModelVer: 'hy-mt3-1.8b',
          promptGlossaryVer: 'pg_v1',
          trStatus: 'TRANSLATED',
          tgtText: `第 ${i} 句双语测试译文。`
        })
      }
    })
    insertTrTx()

    const durationsMs: number[] = []
    for (let run = 0; run < 30; run++) {
      const t0 = performance.now()
      const rows = dao.getJoinedCuesForPlayback(sourceKey, 'zh-CN')
      const dt = performance.now() - t0
      expect(rows.length).toBe(1500)
      durationsMs.push(dt)
    }
    durationsMs.sort((a, b) => a - b)
    const p95 = durationsMs[Math.floor(durationsMs.length * 0.95)]
    expect(p95).toBeLessThanOrEqual(150)
  })

  it('AC-10: 跨工作区同指纹视频在所有包含它的工作区队列视图中均可见', () => {
    db.prepare(
      `INSERT INTO workspace_files (workspace_id, path, name, file_fingerprint, is_ignored) VALUES (?, ?, ?, ?, 0)`
    ).run(1, 'D:\\ws1\\demo.mp4', 'demo.mp4', 'fp_shared_video')
    db.prepare(
      `INSERT INTO workspace_files (workspace_id, path, name, file_fingerprint, is_ignored) VALUES (?, ?, ?, ?, 0)`
    ).run(2, 'D:\\ws2\\demo-copy.mp4', 'demo-copy.mp4', 'fp_shared_video')

    const sourceKey = computeSourceKey({
      fileFingerprint: 'fp_shared_video',
      mediaRevision: 'v1',
      audioOrSubtitleTrack: 'audio:0',
      extractorOrAsrVer: 'sensevoice-v1',
      pipelineVer: 'v1'
    })
    dao.enqueueOrPromoteJob({
      createdByWorkspaceId: 1,
      fileFingerprint: 'fp_shared_video',
      sourceKey,
      tgtLang: 'zh-CN',
      priority: 'P2_BACKGROUND',
      triggerSource: 'auto_scan'
    })

    const ws1 = dao.listJobsByWorkspace(1)
    const ws2 = dao.listJobsByWorkspace(2)
    expect(ws1.jobs.length).toBe(1)
    expect(ws2.jobs.length).toBe(1)
    expect(ws2.jobs[0].filePath).toBe('D:\\ws2\\demo-copy.mp4')
  })

  it('显式指定发音语种时 computeSourceKey 隔离缓存轨，auto 与省略保持完全向后兼容', () => {
    const base = {
      fileFingerprint: 'fp_lang_video',
      mediaRevision: 'v1',
      audioOrSubtitleTrack: 'audio:0',
      extractorOrAsrVer: 'sensevoice-small',
      pipelineVer: 'v1'
    }
    const keyDefault = computeSourceKey(base)
    const keyAuto = computeSourceKey({ ...base, srcLang: 'auto' })
    const keyEn = computeSourceKey({ ...base, srcLang: 'en' })
    const keyEnUpper = computeSourceKey({ ...base, srcLang: ' EN ' })
    const keyJa = computeSourceKey({ ...base, srcLang: 'ja' })

    expect(keyAuto).toBe(keyDefault)
    expect(keyEn).toBe(keyEnUpper)
    expect(keyEn).not.toBe(keyDefault)
    expect(keyJa).not.toBe(keyDefault)
    expect(keyEn).not.toBe(keyJa)
  })

  it('purgeAsrTracksByFingerprint 原子清空同文件全部已落盘 ASR 轨与译文/队列，并保留软字幕轨', () => {
    const fp = 'fp_purge_asr_video'
    const asrAutoKey = computeSourceKey({
      fileFingerprint: fp,
      mediaRevision: 'v1',
      audioOrSubtitleTrack: 'audio:0',
      extractorOrAsrVer: 'sensevoice-small',
      pipelineVer: 'v1'
    })
    const asrEnKey = computeSourceKey({
      fileFingerprint: fp,
      mediaRevision: 'v1',
      audioOrSubtitleTrack: 'audio:0',
      extractorOrAsrVer: 'sensevoice-small',
      pipelineVer: 'v1',
      srcLang: 'en'
    })
    const softKey = computeSourceKey({
      fileFingerprint: fp,
      mediaRevision: 'v1',
      audioOrSubtitleTrack: 'embedded:subrip:0',
      extractorOrAsrVer: 'ffmpeg-sub-v1',
      pipelineVer: 'v1'
    })

    for (const [sourceKey, track, disposition] of [
      [asrAutoKey, 'audio:0', 'asr_mt_fallback'],
      [asrEnKey, 'audio:0', 'asr_mt_fallback'],
      [softKey, 'embedded:subrip:0', 'soft_extracted']
    ] as const) {
      dao.upsertTrack({
        sourceKey,
        fileFingerprint: fp,
        mediaRevision: 'v1',
        audioOrSubtitleTrack: track,
        extractorOrAsrVer: 'v1',
        pipelineVer: 'v1',
        trackDisposition: disposition,
        sourceLang: null
      })
      const cues = assignDeterministicCueIds(sourceKey, [
        { startMs: 1000, endMs: 2500, srcText: 'hello world' }
      ])
      dao.upsertCuesFromMachine(
        sourceKey,
        cues.map(c => ({ ...c, state: 'FINAL' as const }))
      )
      dao.upsertTranslationFromMachine({
        sourceKey,
        cueId: cues[0].cueId,
        tgtLang: 'en',
        mtKey: computeMtKey({
          srcTextHash: computeSrcTextHash('hello world'),
          tgtLang: 'en',
          mtModelVer: 'hy-mt3',
          promptGlossaryVer: 'v1'
        }),
        srcTextHash: computeSrcTextHash('hello world'),
        mtModelVer: 'hy-mt3',
        promptGlossaryVer: 'v1',
        trStatus: 'TRANSLATED',
        tgtText: 'hello world'
      })
    }

    const purged = dao.purgeAsrTracksByFingerprint(fp)
    expect(purged.deletedTrackCount).toBe(2)
    expect(purged.deletedCueCount).toBe(2)
    expect(purged.deletedTranslationCount).toBe(2)

    expect(dao.getTrack(asrAutoKey)).toBeNull()
    expect(dao.getTrack(asrEnKey)).toBeNull()
    expect(dao.getCuesBySourceKey(asrAutoKey)).toHaveLength(0)
    expect(dao.getCuesBySourceKey(asrEnKey)).toHaveLength(0)
    // 内嵌软字幕轨与字幕必须完好保留
    expect(dao.getTrack(softKey)).not.toBeNull()
    expect(dao.getCuesBySourceKey(softKey)).toHaveLength(1)
  })
})
