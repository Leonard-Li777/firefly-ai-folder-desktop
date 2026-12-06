import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: () => 'C:\\tmp', getName: () => 'firefly-ai-folder', isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] }
}))

vi.mock('electron-conf', () => ({
  Conf: class {
    get() {
      return undefined
    }
    set() {}
  }
}))

import Database from 'better-sqlite3'
import { logger } from '@firefly/shared'
import { GENESIS_V1_SCHEMA } from '../../database/database'
import { applySqliteConnectionPragmas } from '../../database/database-service/sqlite-connection-setup'
import { databaseService } from '../../database/database-service'
import { DirectoryContextService } from '../directory-context-service'
import { LocalInferenceLease } from '../local-inference-lease'
import {
  CHANNEL_B_MAX_TOKENS,
  cancelDirectoryPolicyGeneration,
  generateDirectoryPolicyPack
} from '../directory-policy-generator'

describe('Ticket 03: LocalInferenceLease、原子规则更新与用户手改名保护', () => {
  let db: Database.Database
  let service: DirectoryContextService
  let lease: LocalInferenceLease
  const ROOT = 'D:\\PolicyRoot'

  beforeEach(() => {
    db = new Database(':memory:')
    applySqliteConnectionPragmas(db)
    db.exec(GENESIS_V1_SCHEMA)
    ;(databaseService as any)._db = db
    service = new DirectoryContextService({} as any)
    lease = new LocalInferenceLease()

    const wsId = Number(
      db.prepare(`INSERT INTO workspaces (name, path, is_active) VALUES ('ws', ?, 1)`).run(ROOT)
        .lastInsertRowid
    )
    db.prepare(
      `INSERT INTO workspace_directories (workspace_id, path, name) VALUES (?, ?, 'PolicyRoot')`
    ).run(wsId, ROOT)
  })

  afterEach(() => {
    lease.resetForTest()
    ;(databaseService as any)._db = null
    db.close()
  })

  it('LocalInferenceLease：队列抢占仅给通道 B 返 ENGINE_BUSY，不可硬取消时保锁至 finally 才交接给队列', async () => {
    let finishChannelB!: () => void
    const channelBDone = new Promise<void>(resolve => {
      finishChannelB = resolve
    })

    const chB = lease.tryAcquireForChannelB('sig-1', { hardCancelable: false })
    expect(chB.acquired).toBe(true)
    if (!chB.acquired) return

    let queueAcquired = false
    const queuePromise = lease.acquireForQueue(2_000).then(res => {
      queueAcquired = res.acquired
      return res
    })

    // 队列发起抢占后，通道 B 收到中止与 preempted 标志，但在 finally 释放前队列绝不能提前拿锁
    await new Promise(r => setTimeout(r, 20))
    expect(chB.abortController.signal.aborted).toBe(true)
    expect(chB.isPreemptedByQueue()).toBe(true)
    expect(lease.isChannelBActive()).toBe(true)
    expect(queueAcquired).toBe(false)

    // 模拟不可硬取消推理结束进入 finally 单次释放
    finishChannelB()
    await channelBDone
    chB.release()

    const queueRes = await queuePromise
    expect(queueRes.acquired).toBe(true)
    expect(lease.isQueueActive()).toBe(true)
    queueRes.release()
    expect(lease.isQueueActive()).toBe(false)
  })

  it('LocalInferenceLease：乱序 cancel 在 generate 之前到达时不漏锁并直接返回 GENERATION_ABORTED', () => {
    const cancelRes = cancelDirectoryPolicyGeneration('sig-out-of-order', lease)
    expect(cancelRes.cancelled).toBe(true)
    expect(cancelRes.deferred).toBe(true)

    const acquireRes = lease.tryAcquireForChannelB('sig-out-of-order')
    expect(acquireRes.acquired).toBe(false)
    if (!acquireRes.acquired) {
      expect(acquireRes.errorCode).toBe('GENERATION_ABORTED')
    }
    expect(lease.isChannelBActive()).toBe(false)
  })

  it('generateDirectoryPolicyPack：强制 maxTokens <= 512，非法模型输出返回 VALIDATION_FAILED 且 pack === undefined', async () => {
    // 写入 1 条已分析文件，保证目录画像从 DB 命中
    const wsId = (db.prepare('SELECT workspace_id FROM workspaces LIMIT 1').get() as any)
      .workspace_id
    const dirId = (db.prepare('SELECT id FROM workspace_directories LIMIT 1').get() as any).id
    db.prepare(
      `INSERT INTO files (file_fingerprint, smart_name, raw_smart_name, size, extension, file_group) VALUES ('fp1', '合同A.pdf', '合同A', 100, '.pdf', 'document')`
    ).run()
    db.prepare(
      `INSERT INTO workspace_files (file_fingerprint, workspace_id, directory_id, path, name, is_analyzed, file_size, mtime_ms, is_ignored)
       VALUES ('fp1', ?, ?, ?, 'a.pdf', 1, 100, 1700000000000, 0)`
    ).run(wsId, dirId, `${ROOT}\\a.pdf`)

    let observedMaxTokens = 0
    const badRes = await generateDirectoryPolicyPack(ROOT, 'sig-bad', {
      lease,
      invokeModel: async ({ maxTokens }) => {
        observedMaxTokens = maxTokens
        return JSON.stringify({ namingTemplate: '{MOD:YYYY}_{SEQ:3}' }) // 缺核心名
      }
    })
    expect(observedMaxTokens).toBeLessThanOrEqual(CHANNEL_B_MAX_TOKENS)
    expect(badRes.success).toBe(false)
    expect(badRes.errorCode).toBe('VALIDATION_FAILED')
    expect(badRes.pack).toBeUndefined()
    expect(badRes.validation?.fields.namingTemplate.errorCode).toBe('TEMPLATE_MISSING_CORE')

    const goodRes = await generateDirectoryPolicyPack(ROOT, 'sig-good', {
      lease,
      invokeModel: async () =>
        JSON.stringify({
          namingPattern: '[项目]主体_内容描述',
          namingTemplate: '{MOD:YYYY-MM}_{SMART_NAME}',
          analysisStrategy: '重点识别签约方'
        })
    })
    expect(goodRes.success).toBe(true)
    expect(goodRes.pack?.namingPattern).toBe('[项目]主体_内容描述')
    expect(goodRes.pack?.namingTemplate).toBe('{MOD:YYYY-MM}_{SMART_NAME}')
    expect(goodRes.pack?.analysisStrategy).toBe('重点识别签约方')
  })

  it('updateDirectoryContextAnalysis：坏 JSON 自愈重建并记录 warn，字段级原子 patch 不丢未勾选字段', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    try {
      db.prepare(
        `UPDATE workspace_directories SET context_analysis = '{broken-json' WHERE path = ?`
      ).run(ROOT)

      await service.updateDirectoryContextAnalysis(ROOT, {
        namingPattern: '[项目]内容描述'
      })
      expect(warnSpy).toHaveBeenCalled()

      // 仅 patch analysisStrategy，必须保留已保存的 namingPattern
      await service.updateDirectoryContextAnalysis(ROOT, {
        analysisStrategy: '重点提取合同金额'
      })

      const ctx = await service.getDirectoryContext(ROOT)
      expect(ctx?.namingPattern).toBe('[项目]内容描述')
      expect(ctx?.analysisStrategy).toBe('重点提取合同金额')
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('用户手改名保护回归（10 组合穷举）：预览计数 N === 实际更新数，所有 user 标记文件终名逐字节不变', async () => {
    const wsId = (db.prepare('SELECT workspace_id FROM workspaces LIMIT 1').get() as any)
      .workspace_id
    const dirId = (db.prepare('SELECT id FROM workspace_directories LIMIT 1').get() as any).id

    await service.updateDirectoryContextAnalysis(ROOT, {
      namingTemplate: 'PREFIX_{SMART_NAME}'
    })

    // 10 种 (smart_name_source, smart_name_template_source, raw_smart_name, smart_name) 组合：
    // 4 进：(ai, template, raw), (ai, null, raw), (machine, null, raw), (null, null, raw)
    // 6 拒：所有 smart_name_source='user' 或 smart_name_template_source='user' 或 raw/smart 全空
    const cases: Array<{
      fp: string
      source: string | null
      tplSource: string | null
      raw: string | null
      smart: string | null
      shouldUpdate: boolean
    }> = [
      {
        fp: 'c1',
        source: 'ai',
        tplSource: 'template',
        raw: '核心1',
        smart: 'OLD_核心1.pdf',
        shouldUpdate: true
      },
      {
        fp: 'c2',
        source: 'ai',
        tplSource: null,
        raw: '核心2',
        smart: '核心2.pdf',
        shouldUpdate: true
      },
      {
        fp: 'c3',
        source: 'machine',
        tplSource: null,
        raw: '核心3',
        smart: '核心3.pdf',
        shouldUpdate: true
      },
      {
        fp: 'c4',
        source: null,
        tplSource: null,
        raw: '核心4',
        smart: '核心4.pdf',
        shouldUpdate: true
      },
      {
        fp: 'c5',
        source: 'user',
        tplSource: null,
        raw: '手改核心5',
        smart: '手改终名5.pdf',
        shouldUpdate: false
      },
      {
        fp: 'c6',
        source: 'user',
        tplSource: 'template',
        raw: '手改核心6',
        smart: '手改终名6.pdf',
        shouldUpdate: false
      },
      {
        fp: 'c7',
        source: 'user',
        tplSource: 'user',
        raw: '手改核心7',
        smart: '手改终名7.pdf',
        shouldUpdate: false
      },
      {
        fp: 'c8',
        source: 'ai',
        tplSource: 'user',
        raw: '核心8',
        smart: '手改包裹8.pdf',
        shouldUpdate: false
      },
      {
        fp: 'c9',
        source: 'machine',
        tplSource: 'user',
        raw: '核心9',
        smart: '手改包裹9.pdf',
        shouldUpdate: false
      },
      { fp: 'c10', source: 'ai', tplSource: null, raw: null, smart: null, shouldUpdate: false }
    ]

    const insFile = db.prepare(
      `INSERT INTO files (file_fingerprint, smart_name, raw_smart_name, smart_name_source, smart_name_template_source, size, extension, file_group)
       VALUES (?, ?, ?, ?, ?, 100, '.pdf', 'document')`
    )
    const insWf = db.prepare(
      `INSERT INTO workspace_files (file_fingerprint, workspace_id, directory_id, path, name, is_analyzed, file_size, mtime_ms, is_ignored)
       VALUES (?, ?, ?, ?, ?, 1, 100, 1700000000000, 0)`
    )

    for (const c of cases) {
      insFile.run(c.fp, c.smart, c.raw, c.source, c.tplSource)
      insWf.run(c.fp, wsId, dirId, `${ROOT}\\${c.fp}.pdf`, `${c.fp}.pdf`)
    }

    const previewCount = await service.countEligibleNamingTemplateFiles(ROOT)
    expect(previewCount).toBe(4)

    const applyRes = await service.applyNamingTemplateToDirectoryFiles(ROOT)
    expect(applyRes.success).toBe(true)
    expect(applyRes.totalCount).toBe(previewCount)
    expect(applyRes.updatedCount).toBe(4)

    for (const c of cases) {
      const row = db
        .prepare('SELECT smart_name FROM files WHERE file_fingerprint = ?')
        .get(c.fp) as { smart_name: string | null }
      if (c.shouldUpdate) {
        expect(row.smart_name).toBe(`PREFIX_${c.raw}.pdf`)
      } else {
        // 所有 user 标记与空名文件终名逐字节不变
        expect(row.smart_name).toBe(c.smart)
      }
    }
  })
})
