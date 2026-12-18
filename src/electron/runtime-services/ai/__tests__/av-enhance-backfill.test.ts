import * as zlib from 'node:zlib'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import Database from 'better-sqlite3'
import type { VideoAvEnhancementDao } from '@firefly/core-engine/av-enhance/video-av-enhancement-dao'
import {
  backfillWorkspaceVideosForAvEnhance,
  resetAvEnhanceBackfillStateForTest
} from '../av-enhance-backfill'

function createInMemoryTestDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE workspace_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id INTEGER NOT NULL,
      file_fingerprint TEXT
    );
    CREATE TABLE files (
      file_fingerprint TEXT PRIMARY KEY,
      extension TEXT NOT NULL,
      file_group TEXT
    );
    CREATE TABLE file_contents (
      file_fingerprint TEXT PRIMARY KEY,
      exif TEXT,
      meta TEXT
    );
    CREATE TABLE video_av_enhancements (
      workspace_id TEXT NOT NULL,
      file_fingerprint TEXT NOT NULL,
      seg_index INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (workspace_id, file_fingerprint, seg_index)
    );
  `)
  return db
}

describe('backfillWorkspaceVideosForAvEnhance — file_group 兼容匹配', () => {
  beforeEach(() => {
    resetAvEnhanceBackfillStateForTest()
  })

  it('同时兼容纯字符串 video 与 Magika JSON {"group":"video",...}，并安全忽略非视频与畸形 JSON', async () => {
    const db = createInMemoryTestDb()

    const insertFile = db.prepare(
      `INSERT INTO files (file_fingerprint, extension, file_group) VALUES (?, ?, ?)`
    )
    const insertWf = db.prepare(
      `INSERT INTO workspace_files (workspace_id, file_fingerprint) VALUES (?, ?)`
    )
    const insertContent = db.prepare(
      `INSERT INTO file_contents (file_fingerprint, exif, meta) VALUES (?, ?, ?)`
    )

    // 1. 历史/测试纯字符串
    insertFile.run('fp_plain', '.mp4', 'video')
    insertWf.run(42, 'fp_plain')
    insertContent.run('fp_plain', JSON.stringify({ duration: 120 }), null)

    // 2. 生产环境 Magika JSON 字符串
    insertFile.run(
      'fp_magika',
      '.mp4',
      JSON.stringify({ group: 'video', mime_type: 'video/mp4', extensions: ['.mp4'] })
    )
    insertWf.run(42, 'fp_magika')
    insertContent.run('fp_magika', null, JSON.stringify({ duration: 85.5 }))

    // 3. 大小写与空白容错（纯字符串 + JSON）
    insertFile.run('fp_case_plain', '.mkv', '  VIDEO  ')
    insertWf.run(42, 'fp_case_plain')
    insertContent.run('fp_case_plain', JSON.stringify({ duration: 40 }), null)

    insertFile.run('fp_case_json', '.mov', JSON.stringify({ group: ' Video ' }))
    insertWf.run(42, 'fp_case_json')
    insertContent.run('fp_case_json', JSON.stringify({ duration: 60 }), null)

    // 4. 非视频、NULL、畸形 JSON（不得入队且不得抛错）
    insertFile.run('fp_image_plain', '.png', 'image')
    insertWf.run(42, 'fp_image_plain')
    insertContent.run('fp_image_plain', JSON.stringify({ duration: 10 }), null)

    insertFile.run(
      'fp_image_json',
      '.jpg',
      JSON.stringify({ group: 'image', mime_type: 'image/jpeg' })
    )
    insertWf.run(42, 'fp_image_json')
    insertContent.run('fp_image_json', JSON.stringify({ duration: 10 }), null)

    insertFile.run('fp_null_group', '.mp4', null)
    insertWf.run(42, 'fp_null_group')
    insertContent.run('fp_null_group', JSON.stringify({ duration: 30 }), null)

    insertFile.run('fp_broken_json', '.mp4', '{not-valid-json')
    insertWf.run(42, 'fp_broken_json')
    insertContent.run('fp_broken_json', JSON.stringify({ duration: 30 }), null)

    // 5. 已在队列中的视频（幂等跳过）
    insertFile.run('fp_existing', '.mp4', JSON.stringify({ group: 'video' }))
    insertWf.run(42, 'fp_existing')
    insertContent.run('fp_existing', JSON.stringify({ duration: 90 }), null)
    db.prepare(
      `INSERT INTO video_av_enhancements (workspace_id, file_fingerprint, seg_index) VALUES ('42', 'fp_existing', 0)`
    ).run()

    // 6. 缺少有效时长的视频（跳过）
    insertFile.run('fp_no_dur', '.mp4', JSON.stringify({ group: 'video' }))
    insertWf.run(42, 'fp_no_dur')
    insertContent.run('fp_no_dur', JSON.stringify({ duration: 0 }), null)

    const enqueued: Array<{ wsKey: string; fp: string; durationSec: number }> = []
    const dao = {
      enqueueVideoForEnhancement: vi.fn((wsKey: string, fp: string, durationSec: number) => {
        enqueued.push({ wsKey, fp, durationSec })
        db.prepare(
          `INSERT OR IGNORE INTO video_av_enhancements (workspace_id, file_fingerprint, seg_index) VALUES (?, ?, 0)`
        ).run(wsKey, fp)
      })
    } as unknown as VideoAvEnhancementDao

    const res = await backfillWorkspaceVideosForAvEnhance(db, dao, 42, {
      awaitFullCompletion: true
    })

    expect(res.skipped).toBe('none')
    expect(res.totalEnqueued).toBe(4)
    expect(enqueued.map(e => e.fp)).toEqual([
      'fp_plain',
      'fp_magika',
      'fp_case_plain',
      'fp_case_json'
    ])
    expect(enqueued.find(e => e.fp === 'fp_magika')?.durationSec).toBe(85.5)

    db.close()
  })

  it('正确解码 text-compressor 1 字节魔数头 BLOB（0x00 RAW UTF-8 与 0x01 Zlib Deflate）提取视频时长', async () => {
    const db = createInMemoryTestDb()
    const insertFile = db.prepare(
      `INSERT INTO files (file_fingerprint, extension, file_group) VALUES (?, ?, ?)`
    )
    const insertWf = db.prepare(
      `INSERT INTO workspace_files (workspace_id, file_fingerprint) VALUES (?, ?)`
    )
    const insertContent = db.prepare(
      `INSERT INTO file_contents (file_fingerprint, exif, meta) VALUES (?, ?, ?)`
    )

    // 0x00 RAW UTF-8 魔数头（开发环境与短文本生产格式）
    const rawHeaderExif = Buffer.concat([
      Buffer.from([0x00]),
      Buffer.from(JSON.stringify({ duration_seconds: 413, Duration: '0:06:54' }), 'utf8')
    ])
    insertFile.run('fp_blob_raw', '.mp4', JSON.stringify({ group: 'video' }))
    insertWf.run(2, 'fp_blob_raw')
    insertContent.run('fp_blob_raw', rawHeaderExif, null)

    // 0x01 Zlib Deflate 魔数头（生产压缩格式）
    const zlibHeaderExif = Buffer.concat([
      Buffer.from([0x01]),
      zlib.deflateSync(Buffer.from(JSON.stringify({ duration_seconds: 168 }), 'utf8'))
    ])
    insertFile.run('fp_blob_zlib', '.mp4', JSON.stringify({ group: 'video' }))
    insertWf.run(2, 'fp_blob_zlib')
    insertContent.run('fp_blob_zlib', zlibHeaderExif, null)

    const enqueued: Array<{ wsKey: string; fp: string; durationSec: number }> = []
    const dao = {
      enqueueVideoForEnhancement: vi.fn((wsKey: string, fp: string, durationSec: number) => {
        enqueued.push({ wsKey, fp, durationSec })
        db.prepare(
          `INSERT OR IGNORE INTO video_av_enhancements (workspace_id, file_fingerprint, seg_index) VALUES (?, ?, 0)`
        ).run(wsKey, fp)
      })
    } as unknown as VideoAvEnhancementDao

    const res = await backfillWorkspaceVideosForAvEnhance(db, dao, 2, {
      awaitFullCompletion: true
    })

    expect(res.totalEnqueued).toBe(2)
    expect(enqueued).toEqual([
      { wsKey: '2', fp: 'fp_blob_raw', durationSec: 413 },
      { wsKey: '2', fp: 'fp_blob_zlib', durationSec: 168 }
    ])

    db.close()
  })
})
