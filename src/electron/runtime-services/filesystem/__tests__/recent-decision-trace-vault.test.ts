import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  RecentDecisionTraceVault,
  mergeDecisionTraceRowInSqlite,
  normalizeVaultFolderPath
} from '../virtual-directory-service/recent-decision-trace-vault'

describe('RecentDecisionTraceVault & SQLite generation-safe merge (T09 / AC-3)', () => {
  let db: Database.Database

  beforeEach(() => {
    db = new Database(':memory:')
    db.exec(`
      CREATE TABLE virtual_directory_files (
        virtual_directory_id INTEGER NOT NULL,
        file_id INTEGER NOT NULL,
        relative_path TEXT NOT NULL,
        meta TEXT,
        PRIMARY KEY (virtual_directory_id, file_id, relative_path)
      ) WITHOUT ROWID;
    `)
  })

  afterEach(() => {
    db.close()
  })

  it('normalizes folder paths consistently', () => {
    expect(normalizeVaultFolderPath('\\Work\\Bills\\')).toBe('Work/Bills')
    expect(normalizeVaultFolderPath('  /Work//Bills/ ')).toBe('Work/Bills')
    expect(normalizeVaultFolderPath('/')).toBe('/')
  })

  it('enforces maxEntries hard cap including pinned entries and drops with warn when all pinned', () => {
    const vault = new RecentDecisionTraceVault({ maxEntries: 2 })
    vault.pinTask('task-1')

    expect(
      vault.put(
        { workspaceId: 'ws', vdirId: 1, fileId: 1 },
        { taskId: 'task-1', runSeq: 1, recommendedFolder: 'A', serializedTrace: '{"r":"auto"}' }
      )
    ).toBe(true)
    expect(
      vault.put(
        { workspaceId: 'ws', vdirId: 1, fileId: 2 },
        { taskId: 'task-1', runSeq: 1, recommendedFolder: 'A', serializedTrace: '{"r":"auto"}' }
      )
    ).toBe(true)
    // All 2 entries are pinned -> 3rd write MUST be dropped without exceeding maxEntries
    expect(
      vault.put(
        { workspaceId: 'ws', vdirId: 1, fileId: 3 },
        { taskId: 'task-1', runSeq: 1, recommendedFolder: 'A', serializedTrace: '{"r":"auto"}' }
      )
    ).toBe(false)
    expect(vault.getStats().totalEntries).toBe(2)
    expect(vault.getStats().pinnedEntries).toBe(2)
    expect(vault.getStats().droppedOnFull).toBe(1)

    // After releasing task-1, unpinned LRU eviction becomes possible
    vault.releaseTask('task-1')
    expect(
      vault.put(
        { workspaceId: 'ws', vdirId: 1, fileId: 3 },
        { taskId: 'task-2', runSeq: 1, recommendedFolder: 'A', serializedTrace: '{"r":"auto"}' }
      )
    ).toBe(true)
    expect(vault.getStats().totalEntries).toBe(2)
    expect(vault.get({ workspaceId: 'ws', vdirId: 1, fileId: 1 })).toBeUndefined()
    expect(vault.get({ workspaceId: 'ws', vdirId: 1, fileId: 3 })).toBeDefined()
  })

  it('uses per-key tombstones without bumping task runSeq so sibling traces survive', () => {
    const vault = new RecentDecisionTraceVault()
    const runSeq = vault.bumpRunSeq('ws', 1)
    vault.pinTask('t1')

    vault.put(
      { workspaceId: 'ws', vdirId: 1, fileId: 10 },
      { taskId: 't1', runSeq, recommendedFolder: 'Docs', serializedTrace: '{"id":10}' }
    )
    vault.put(
      { workspaceId: 'ws', vdirId: 1, fileId: 11 },
      { taskId: 't1', runSeq, recommendedFolder: 'Docs', serializedTrace: '{"id":11}' }
    )

    // Manual drag on file 10 -> tombstone only file 10, runSeq unchanged
    const evicted = vault.tombstoneFile('ws', 10)
    expect(evicted).toBe(1)
    expect(vault.getCurrentRunSeq('ws', 1)).toBe(runSeq)
    expect(vault.get({ workspaceId: 'ws', vdirId: 1, fileId: 10 })).toBeUndefined()
    // Late write for tombstoned file 10 is blocked
    expect(
      vault.put(
        { workspaceId: 'ws', vdirId: 1, fileId: 10 },
        { taskId: 't1', runSeq, recommendedFolder: 'Docs', serializedTrace: '{"id":10}' }
      )
    ).toBe(false)
    // Sibling file 11 remains intact
    expect(vault.get({ workspaceId: 'ws', vdirId: 1, fileId: 11 })?.serializedTrace).toBe(
      '{"id":11}'
    )
  })

  it('handles 6-row SQLite fixture (NULL, empty string, valid object, malformed JSON, array [], malformed trace payload) without rolling back valid rows', () => {
    const insert = db.prepare(
      'INSERT INTO virtual_directory_files (virtual_directory_id, file_id, relative_path, meta) VALUES (?, ?, ?, ?)'
    )
    const validMeta = JSON.stringify({ assignedBy: 'user_confirm', rejectedFolderIds: ['BadDir'] })
    const malformedJson = '{not-valid-json'
    const arrayMeta = '[1,2,3]'

    insert.run(1, 1, 'Docs/a.pdf', null) // NULL meta
    insert.run(1, 2, 'Docs/b.pdf', '') // empty string meta
    insert.run(1, 3, 'Docs/c.pdf', validMeta) // valid object meta
    insert.run(1, 4, 'Docs/d.pdf', malformedJson) // malformed JSON meta
    insert.run(1, 5, 'Docs/e.pdf', arrayMeta) // non-object JSON array meta
    insert.run(1, 6, 'Docs/f.pdf', '{}') // valid meta, malformed trace payload

    const validTrace = JSON.stringify({ traceSchemaVersion: 2, route: 'auto', selectedId: 'Docs' })
    const tx = db.transaction(() => {
      expect(
        mergeDecisionTraceRowInSqlite(db, {
          virtualDirectoryId: 1,
          fileId: 1,
          relativePath: 'Docs/a.pdf',
          targetFolder: 'Docs',
          commitTaskId: 't1',
          commitRunSeq: 1,
          entry: {
            taskId: 't1',
            runSeq: 1,
            recommendedFolder: 'Docs',
            serializedTrace: validTrace,
            pinned: true,
            expiresAtMs: null,
            insertedAtMs: Date.now()
          }
        }).status
      ).toBe('merged')

      expect(
        mergeDecisionTraceRowInSqlite(db, {
          virtualDirectoryId: 1,
          fileId: 2,
          relativePath: 'Docs/b.pdf',
          targetFolder: 'Docs',
          commitTaskId: 't1',
          commitRunSeq: 1,
          entry: {
            taskId: 't1',
            runSeq: 1,
            recommendedFolder: 'Docs',
            serializedTrace: validTrace,
            pinned: true,
            expiresAtMs: null,
            insertedAtMs: Date.now()
          }
        }).status
      ).toBe('merged')

      expect(
        mergeDecisionTraceRowInSqlite(db, {
          virtualDirectoryId: 1,
          fileId: 3,
          relativePath: 'Docs/c.pdf',
          targetFolder: 'Docs',
          commitTaskId: 't1',
          commitRunSeq: 1,
          entry: {
            taskId: 't1',
            runSeq: 1,
            recommendedFolder: 'Docs',
            serializedTrace: validTrace,
            pinned: true,
            expiresAtMs: null,
            insertedAtMs: Date.now()
          }
        }).status
      ).toBe('merged')

      expect(
        mergeDecisionTraceRowInSqlite(db, {
          virtualDirectoryId: 1,
          fileId: 4,
          relativePath: 'Docs/d.pdf',
          targetFolder: 'Docs',
          commitTaskId: 't1',
          commitRunSeq: 1,
          entry: {
            taskId: 't1',
            runSeq: 1,
            recommendedFolder: 'Docs',
            serializedTrace: validTrace,
            pinned: true,
            expiresAtMs: null,
            insertedAtMs: Date.now()
          }
        }).status
      ).toBe('skipped_invalid_meta')

      expect(
        mergeDecisionTraceRowInSqlite(db, {
          virtualDirectoryId: 1,
          fileId: 5,
          relativePath: 'Docs/e.pdf',
          targetFolder: 'Docs',
          commitTaskId: 't1',
          commitRunSeq: 1,
          entry: {
            taskId: 't1',
            runSeq: 1,
            recommendedFolder: 'Docs',
            serializedTrace: validTrace,
            pinned: true,
            expiresAtMs: null,
            insertedAtMs: Date.now()
          }
        }).status
      ).toBe('skipped_invalid_meta')

      expect(
        mergeDecisionTraceRowInSqlite(db, {
          virtualDirectoryId: 1,
          fileId: 6,
          relativePath: 'Docs/f.pdf',
          targetFolder: 'Docs',
          commitTaskId: 't1',
          commitRunSeq: 1,
          entry: {
            taskId: 't1',
            runSeq: 1,
            recommendedFolder: 'Docs',
            serializedTrace: '{broken-payload',
            pinned: true,
            expiresAtMs: null,
            insertedAtMs: Date.now()
          }
        }).status
      ).toBe('skipped_invalid_trace')
    })
    tx.immediate()

    const readMeta = (fileId: number) =>
      (
        db.prepare('SELECT meta FROM virtual_directory_files WHERE file_id = ?').get(fileId) as {
          meta: string | null
        }
      ).meta

    expect(JSON.parse(readMeta(1)!).decisionTrace.selectedId).toBe('Docs')
    expect(JSON.parse(readMeta(2)!).decisionTrace.selectedId).toBe('Docs')
    const meta3 = JSON.parse(readMeta(3)!)
    expect(meta3.assignedBy).toBe('user_confirm')
    expect(meta3.rejectedFolderIds).toEqual(['BadDir'])
    expect(meta3.decisionTrace.selectedId).toBe('Docs')
    // Malformed & array meta MUST remain byte-for-byte untouched
    expect(readMeta(4)).toBe(malformedJson)
    expect(readMeta(5)).toBe(arrayMeta)
    expect(readMeta(6)).toBe('{}')
  })

  it('writes overridden=true and finalFolder without assignedBy on folder mismatch and emits negative feedback', () => {
    db.prepare(
      'INSERT INTO virtual_directory_files (virtual_directory_id, file_id, relative_path, meta) VALUES (?, ?, ?, ?)'
    ).run(1, 99, 'Bills/inv.pdf', '{}')

    const onOverrideMismatch = vi.fn()
    const res = mergeDecisionTraceRowInSqlite(db, {
      virtualDirectoryId: 1,
      fileId: 99,
      relativePath: 'Bills/inv.pdf',
      targetFolder: 'Bills',
      commitTaskId: 't2',
      commitRunSeq: 3,
      entry: {
        taskId: 't2',
        runSeq: 3,
        recommendedFolder: 'Docs',
        serializedTrace: '{"route":"review","selectedId":"Docs"}',
        pinned: true,
        expiresAtMs: null,
        insertedAtMs: Date.now()
      },
      onOverrideMismatch
    })
    expect(res.status).toBe('overridden')
    const row = JSON.parse(
      (
        db.prepare('SELECT meta FROM virtual_directory_files WHERE file_id = 99').get() as {
          meta: string
        }
      ).meta
    )
    expect(row.overridden).toBe(true)
    expect(row.finalFolder).toBe('Bills')
    expect(row.assignedBy).toBeUndefined()
    expect(onOverrideMismatch).toHaveBeenCalledWith({
      virtualDirectoryId: 1,
      fileId: 99,
      recommendedFolder: 'Docs',
      finalFolder: 'Bills',
      taskId: 't2'
    })
  })

  it('caps tombstones at maxTombstones and lets newer runSeq bypass old tombstone', () => {
    const vault = new RecentDecisionTraceVault({ maxTombstones: 3 })
    vault.pinTask('t1')
    expect(
      vault.put(
        { workspaceId: 1, vdirId: 10, fileId: 1 },
        { taskId: 't1', runSeq: 1, recommendedFolder: 'A', serializedTrace: '{"r":1}' }
      )
    ).toBe(true)

    // Tombstone binds to inferred (taskId='t1', runSeq=1)
    expect(vault.tombstoneFile(1, 1)).toBe(1)
    expect(vault.get({ workspaceId: 1, vdirId: 10, fileId: 1 })).toBeUndefined()

    // Same runSeq=1 is still blocked
    expect(
      vault.put(
        { workspaceId: 1, vdirId: 10, fileId: 1 },
        { taskId: 't1', runSeq: 1, recommendedFolder: 'A', serializedTrace: '{"r":1}' }
      )
    ).toBe(false)

    // Newer runSeq=2 bypasses old tombstone and succeeds
    expect(
      vault.put(
        { workspaceId: 1, vdirId: 10, fileId: 1 },
        { taskId: 't1', runSeq: 2, recommendedFolder: 'B', serializedTrace: '{"r":2}' }
      )
    ).toBe(true)
    expect(vault.get({ workspaceId: 1, vdirId: 10, fileId: 1 })?.recommendedFolder).toBe('B')

    // Hard cap on tombstones (maxTombstones = 3)
    vault.tombstoneFile(1, 10, 't1', 1)
    vault.tombstoneFile(1, 11, 't1', 1)
    vault.tombstoneFile(1, 12, 't1', 1)
    vault.tombstoneFile(1, 13, 't1', 1)
    expect(vault.getStats().tombstones).toBe(3)
    expect(vault.isTombstoned(1, 10, 't1', 1)).toBe(false)
    expect(vault.isTombstoned(1, 13, 't1', 1)).toBe(true)
  })
})
