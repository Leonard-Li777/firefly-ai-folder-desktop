import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import Database from 'better-sqlite3'
import { resolveVideoStage3SummaryByFilePath } from '../../../runtime-services/ai/stage3-segment-index'
import { ensureWeMMAvSegmentSchema } from '../../../runtime-services/database/database'

vi.mock('../../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: vi.fn(),
      get: vi.fn()
    })
  },
  configOrchestrator: {
    getValue: vi.fn(),
    get: vi.fn()
  }
}))

describe('Ticket 04: resolveVideoStage3SummaryByFilePath workspace isolation', () => {
  let db: Database.Database

  beforeEach(() => {
    db = new Database(':memory:')
    db.exec(`
      CREATE TABLE files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        file_fingerprint TEXT
      );
      CREATE TABLE workspace_files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id INTEGER NOT NULL,
        path TEXT NOT NULL,
        file_fingerprint TEXT
      );
    `)
    ensureWeMMAvSegmentSchema(db)

    // Same file_fingerprint in Workspace 1 and Workspace 2 with different Stage 3 summaries
    db.prepare(
      'INSERT INTO workspace_files (workspace_id, path, file_fingerprint) VALUES (?, ?, ?)'
    ).run(1, 'D:\\wsA\\clip.mp4', 'fp_shared_001')
    db.prepare(
      'INSERT INTO workspace_files (workspace_id, path, file_fingerprint) VALUES (?, ?, ?)'
    ).run(2, 'D:\\wsB\\clip.mp4', 'fp_shared_001')

    db.prepare(
      `INSERT INTO video_av_enhancements (workspace_id, file_fingerprint, seg_index, start_sec, end_sec, video_duration_sec, stage3_status, stage3_summary_json, has_effective_audio, updated_at)
       VALUES (?, ?, 0, 0, 20, 60, 'done', ?, 1, 1700000000)`
    ).run(
      '1',
      'fp_shared_001',
      JSON.stringify({
        hasEffectiveAudio: true,
        segments: [{ startSec: 0, endSec: 20, summary: '工作区 A 独有摘要', speechText: 'A 台词' }]
      })
    )
    db.prepare(
      `INSERT INTO video_av_enhancements (workspace_id, file_fingerprint, seg_index, start_sec, end_sec, video_duration_sec, stage3_status, stage3_summary_json, has_effective_audio, updated_at)
       VALUES (?, ?, 0, 10, 30, 60, 'done', ?, 0, 1700000000)`
    ).run(
      '2',
      'fp_shared_001',
      JSON.stringify({
        hasEffectiveAudio: false,
        segments: [{ startSec: 10, endSec: 30, summary: '工作区 B 独有摘要' }]
      })
    )
  })

  afterEach(() => {
    db.close()
  })

  it('strictly isolates Stage 3 summary by explicit workspaceId and returns null when workspaceId is missing or mismatched', async () => {
    const resA = await resolveVideoStage3SummaryByFilePath(db, 'D:\\wsA\\clip.mp4', 1)
    expect(resA?.hasEffectiveAudio).toBe(true)
    expect(resA?.segments[0]?.summary).toBe('工作区 A 独有摘要')

    const resB = await resolveVideoStage3SummaryByFilePath(db, 'D:\\wsB\\clip.mp4', 2)
    expect(resB?.hasEffectiveAudio).toBe(false)
    expect(resB?.segments[0]?.summary).toBe('工作区 B 独有摘要')

    // Cross-workspace mismatch MUST return null (never leak ws B into ws A query)
    const crossMismatch = await resolveVideoStage3SummaryByFilePath(db, 'D:\\wsA\\clip.mp4', 2)
    expect(crossMismatch).toBeNull()

    // Missing or invalid workspaceId MUST return null (zero cross-workspace fallback)
    expect(await resolveVideoStage3SummaryByFilePath(db, 'D:\\wsA\\clip.mp4', undefined)).toBeNull()
    expect(await resolveVideoStage3SummaryByFilePath(db, 'D:\\wsA\\clip.mp4', null)).toBeNull()
    expect(await resolveVideoStage3SummaryByFilePath(db, 'D:\\wsA\\clip.mp4', 0)).toBeNull()
  })
})
