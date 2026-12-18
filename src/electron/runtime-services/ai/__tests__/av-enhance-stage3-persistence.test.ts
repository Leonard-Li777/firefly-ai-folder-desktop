import { describe, it, expect, vi, beforeEach } from 'vitest'
import Database from 'better-sqlite3'
import { TagReconciliationArbiter } from '@firefly/core-engine'
import type { Stage3ControlledEgressResult } from '@firefly/core-engine/av-enhance/wemm-stage3-egress'
import { persistStage3ControlledEgress } from '../av-enhance-stage3-persistence'

function createDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE files (
      file_fingerprint TEXT PRIMARY KEY,
      language TEXT,
      description TEXT,
      pinyin_state INTEGER NOT NULL DEFAULT 1
    );
  `)
  return db
}

describe('persistStage3ControlledEgress', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('无既有描述时回写 Stage 3 摘要与受控标签，置脏 pinyin_state 并触发 FTS 同步', () => {
    const db = createDb()
    db.prepare(
      `INSERT INTO files (file_fingerprint, language, description, pinyin_state) VALUES (?, ?, ?, 1)`
    ).run('fp_vid_1', 'zh-CN', '')

    const reconcileSpy = vi
      .spyOn(TagReconciliationArbiter, 'reconcileAndSaveNormalized')
      .mockReturnValue(undefined as any)
    const queueFts = vi.fn()

    const egress: Stage3ControlledEgressResult = {
      tags: [
        {
          kind: 'controlled',
          code: 'omw.00001740.n',
          confidence: 0.92,
          group: 'visual'
        } as any
      ],
      textSource: {
        combinedSummary: '海边日落航拍画面',
        combinedSpeechText: '欢迎来到海南三亚',
        bgmDescriptions: ['舒缓钢琴曲']
      },
      stats: {
        rawExtracted: 1,
        admittedCount: 1,
        controlledHits: 1,
        extCreated: 0,
        deferredOffline: 0,
        rejectedCount: 0
      }
    }

    const res = persistStage3ControlledEgress({
      db,
      workspaceId: '1',
      fileFingerprint: 'fp_vid_1',
      segIndex: 0,
      egress,
      queueFtsSyncFn: queueFts
    })

    expect(res).toEqual({
      tagsPersisted: 1,
      descriptionBackfilled: true,
      ftsQueued: true
    })
    expect(reconcileSpy).toHaveBeenCalledTimes(1)
    expect(queueFts).toHaveBeenCalledWith('fp_vid_1')

    const row = db
      .prepare('SELECT description, pinyin_state FROM files WHERE file_fingerprint = ?')
      .get('fp_vid_1') as { description: string; pinyin_state: number }
    expect(row.description).toContain('海边日落航拍画面')
    expect(row.description).toContain('欢迎来到海南三亚')
    expect(row.pinyin_state).toBe(0)

    db.close()
  })

  it('保留既有 Stage 1/用户描述不被覆盖，仅在有新标签时触发 FTS', () => {
    const db = createDb()
    db.prepare(
      `INSERT INTO files (file_fingerprint, language, description, pinyin_state) VALUES (?, ?, ?, 1)`
    ).run('fp_vid_2', 'zh-CN', '用户手写描述')

    const reconcileSpy = vi
      .spyOn(TagReconciliationArbiter, 'reconcileAndSaveNormalized')
      .mockReturnValue(undefined as any)
    const queueFts = vi.fn()

    const egress: Stage3ControlledEgressResult = {
      tags: [],
      textSource: {
        combinedSummary: '不应覆盖旧描述',
        combinedSpeechText: '',
        bgmDescriptions: []
      },
      stats: {
        rawExtracted: 0,
        admittedCount: 0,
        controlledHits: 0,
        extCreated: 0,
        deferredOffline: 0,
        rejectedCount: 0
      }
    }

    const res = persistStage3ControlledEgress({
      db,
      workspaceId: '1',
      fileFingerprint: 'fp_vid_2',
      segIndex: 0,
      egress,
      queueFtsSyncFn: queueFts
    })

    expect(res).toEqual({
      tagsPersisted: 0,
      descriptionBackfilled: false,
      ftsQueued: false
    })
    expect(reconcileSpy).not.toHaveBeenCalled()
    expect(queueFts).not.toHaveBeenCalled()

    const row = db
      .prepare('SELECT description, pinyin_state FROM files WHERE file_fingerprint = ?')
      .get('fp_vid_2') as { description: string; pinyin_state: number }
    expect(row.description).toBe('用户手写描述')
    expect(row.pinyin_state).toBe(1)

    db.close()
  })
})
