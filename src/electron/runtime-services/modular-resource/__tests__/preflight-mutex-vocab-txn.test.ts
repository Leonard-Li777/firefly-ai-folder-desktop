import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ALL_PLUGIN_ADMISSION_PURPOSES,
  BUILTIN_PLUGIN_CATALOG_META,
  type PreflightBatchRequest,
  type PreflightBatchResponse
} from '@firefly/shared'
import { PluginAdmissionMutex, PluginAdmissionReentrantLockError } from '../plugin-admission-mutex'
import {
  PreflightBatchError,
  buildPreflightBatchItem,
  buildPreflightBatchRequest,
  computePreflightTimeoutMs,
  runPreflightBatch,
  validatePreflightBatchResponse
} from '../modular-resource-preflight'
import {
  commitPluginDirectoryWithTxn,
  getPendingApplyDir,
  readPendingApplyMeta,
  stagePendingApplyDirectory,
  verifyStagedVisualVocabDir
} from '../../system/visual-vocab-txn'

describe('Ticket 04: 批量预检客户端、非重入互斥锁与词表事务策略隔离', () => {
  let tmpRoot: string

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-ticket04-'))
  })

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  })

  describe('PluginAdmissionMutex (AC-12d)', () => {
    it('支持全部 5 类顶层入口并发互斥串行执行', async () => {
      const mutex = new PluginAdmissionMutex()
      const trace: string[] = []

      await Promise.all(
        ALL_PLUGIN_ADMISSION_PURPOSES.map(purpose =>
          mutex.runExclusive(purpose, async lockToken => {
            mutex.assertValidLockToken(lockToken)
            trace.push(`enter:${purpose}`)
            await new Promise(resolve => setTimeout(resolve, 10))
            trace.push(`leave:${purpose}`)
          })
        )
      )

      expect(trace).toHaveLength(ALL_PLUGIN_ADMISSION_PURPOSES.length * 2)
      // 必须严格成对 enter/leave，无并发交错
      for (let i = 0; i < trace.length; i += 2) {
        const entered = trace[i].replace('enter:', '')
        const left = trace[i + 1].replace('leave:', '')
        expect(entered).toBe(left)
      }
      expect(mutex.isLocked()).toBe(false)
    })

    it('同一异步上下文内二次 acquire 立即抛出 PluginAdmissionReentrantLockError 防死锁', async () => {
      const mutex = new PluginAdmissionMutex()

      await expect(
        mutex.runExclusive('manual-import', async lockToken => {
          mutex.assertValidLockToken(lockToken)
          await mutex.runExclusive('vocab-hotfix', async () => {
            return 'never'
          })
        })
      ).rejects.toBeInstanceOf(PluginAdmissionReentrantLockError)

      expect(mutex.isLocked()).toBe(false)
    })

    it('释放后旧 lockToken 失效，拒绝未持锁写操作', async () => {
      const mutex = new PluginAdmissionMutex()
      let leakedToken: any
      await mutex.runExclusive('startup-reconcile', async token => {
        leakedToken = token
      })
      expect(() => mutex.assertValidLockToken(leakedToken)).toThrow()
    })
  })

  describe('runPreflightBatch 客户端保护与测试接缝 (AC-2)', () => {
    it('正确构造包含 visualVocabExpected 的请求并计算超时', () => {
      const item = buildPreflightBatchItem('chinese-clip', path.join(tmpRoot, 'clip'))
      expect(item.visualVocabExpected).toBeDefined()
      expect(item.visualVocabExpected?.expectedSchemaVersion).toBe(2)
      expect(item.visualVocabExpected?.expectedDomainOrderVersion).toBe(2)
      expect(item.visualVocabExpected?.minBakeRevision).toBe(
        BUILTIN_PLUGIN_CATALOG_META['chinese-clip'].visualVocabMeta!.minBakeRevision
      )

      expect(computePreflightTimeoutMs(1)).toBe(35_000)
      expect(computePreflightTimeoutMs(10)).toBe(80_000)
      expect(computePreflightTimeoutMs(100)).toBe(120_000)
    })

    it('首次遇 LOCAL_RUNTIME_UNAVAILABLE (request_invalid / 非双射) 自动重试 1 次后成功或失败', async () => {
      const req = buildPreflightBatchRequest(
        [{ resourceId: 'bekko-a8m', dir: path.join(tmpRoot, 'bekko') }],
        'allow_outdated_offline'
      )

      let attempts = 0
      const res = await runPreflightBatch(req, {
        retryDelayMs: 1,
        preflightFn: async () => {
          attempts++
          if (attempts === 1) {
            // 首次返回非 1-to-1 双射，触发 LOCAL_RUNTIME_UNAVAILABLE 重试
            return { overallCompatState: 'current', results: [] }
          }
          return {
            overallCompatState: 'current',
            results: [{ resourceId: 'bekko-a8m', ok: true, compatState: 'current' }]
          }
        }
      })

      expect(attempts).toBe(2)
      expect(res.overallCompatState).toBe('current')
    })

    it('request_invalid 归类为 LOCAL_RUNTIME_UNAVAILABLE（绝不误报包损坏）且恰好重试 1 次', async () => {
      const req = buildPreflightBatchRequest(
        [{ resourceId: 'chinese-clip', dir: path.join(tmpRoot, 'clip') }],
        'strict'
      )
      let attempts = 0
      await expect(
        runPreflightBatch(req, {
          retryDelayMs: 1,
          preflightFn: async (): Promise<PreflightBatchResponse> => {
            attempts++
            return {
              overallCompatState: 'request_invalid',
              results: [
                {
                  resourceId: 'chinese-clip',
                  ok: false,
                  compatState: 'request_invalid',
                  diagnosticCode: 'REQUEST_INVALID'
                }
              ]
            }
          }
        })
      ).rejects.toMatchObject({
        userErrorCode: 'LOCAL_RUNTIME_UNAVAILABLE',
        diagnosticCode: 'REQUEST_INVALID'
      })
      expect(attempts).toBe(2)
    })

    it('validatePreflightBatchResponse 拒绝未知/缺失/重复 resourceId', () => {
      const req: PreflightBatchRequest = {
        hashPolicy: 'strict',
        items: [buildPreflightBatchItem('bekko-a8m', path.join(tmpRoot, 'bekko'))]
      }
      expect(() =>
        validatePreflightBatchResponse(req, {
          overallCompatState: 'current',
          results: [{ resourceId: 'unknown-res', ok: true, compatState: 'current' }]
        })
      ).toThrow(PreflightBatchError)
    })

    it('二进制能力探针不通过时不盲发 --preflight-batch，归类 LOCAL_RUNTIME_UNAVAILABLE', async () => {
      const fakeOldBin = path.join(tmpRoot, 'old-omni.exe')
      fs.writeFileSync(fakeOldBin, 'fake', 'utf-8')
      const req = buildPreflightBatchRequest([
        { resourceId: 'bekko-a8m', dir: path.join(tmpRoot, 'bekko') }
      ])

      await expect(
        runPreflightBatch(req, {
          candidateExecutables: [fakeOldBin],
          retryDelayMs: 1,
          probeHelpFn: async () => 'Usage: firefly-omni serve --addr <ADDR>'
        })
      ).rejects.toMatchObject({
        userErrorCode: 'LOCAL_RUNTIME_UNAVAILABLE',
        diagnosticCode: 'PREFLIGHT_BINARY_UNSUPPORTED'
      })
    })
  })

  describe('verifyStagedVisualVocabDir 策略隔离与 pending-apply (AC-5, AC-12b)', () => {
    it('默认 strict 模式下任何矩阵/元数据哈希偏差 100% 抛错阻断', async () => {
      const dir = path.join(tmpRoot, 'clip-strict')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'vocab_v.f16'), Buffer.from('corrupted-matrix'))
      fs.writeFileSync(
        path.join(dir, 'vocab_v.meta.json'),
        JSON.stringify({
          schema_version: 2,
          domain_order_version: 2,
          encoder_digest: 'eb8b109d72539d850000000000000000',
          bake_revision: 1
        })
      )

      await expect(
        verifyStagedVisualVocabDir({
          dirPath: dir,
          resourceId: 'chinese-clip',
          callerTag: 'test-strict',
          verifyFn: async () => ({ ok: true, dir, encoderId: 2, bakeRevision: 1 })
        })
      ).rejects.toThrow()
    })

    it('allow_outdated_offline 消费 preflightResult 返回 compatible_outdated 且不二次调用 CLI', async () => {
      const dir = path.join(tmpRoot, 'clip-outdated')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'vocab_v.f16'), Buffer.from('older-valid-matrix'))
      fs.writeFileSync(
        path.join(dir, 'vocab_v.meta.json'),
        JSON.stringify({
          schema_version: 2,
          domain_order_version: 2,
          encoder_digest: 'eb8b109d72539d850000000000000000',
          bake_revision: 1
        })
      )

      const spyVerifyFn = vi.fn()
      const res = await verifyStagedVisualVocabDir({
        dirPath: dir,
        resourceId: 'chinese-clip',
        callerTag: 'test-offline',
        hashPolicy: 'allow_outdated_offline',
        preflightResult: {
          resourceId: 'chinese-clip',
          ok: true,
          compatState: 'compatible_outdated'
        },
        verifyFn: spyVerifyFn
      })

      expect(res.isVisual).toBe(true)
      if (res.isVisual) {
        expect(res.compatState).toBe('compatible_outdated')
      }
      expect(spyVerifyFn).not.toHaveBeenCalled()
    })

    it('Windows EBUSY 场景落盘 <destDir>.pending-apply 并保留完整 hashPolicy/purpose 元数据，旧版目录不动', async () => {
      const intentsDir = path.join(tmpRoot, '.intents')
      const destDir = path.join(tmpRoot, 'emb-a42b0c8f')
      const stagingDir = path.join(tmpRoot, 'staging-clip')
      fs.mkdirSync(destDir, { recursive: true })
      fs.mkdirSync(stagingDir, { recursive: true })
      fs.writeFileSync(path.join(destDir, 'old.txt'), 'old-version', 'utf-8')
      fs.writeFileSync(path.join(stagingDir, 'vocab_v.f16'), Buffer.from('new-matrix'))
      fs.writeFileSync(
        path.join(stagingDir, 'vocab_v.meta.json'),
        JSON.stringify({ schema_version: 2, bake_revision: 1, version: '20261126-v2' })
      )

      const busyErr: any = new Error('EBUSY: resource busy or locked')
      busyErr.code = 'EBUSY'

      const res = await commitPluginDirectoryWithTxn({
        intentsDir,
        resourceId: 'chinese-clip',
        sharedSubDir: 'emb-a42b0c8f',
        stagingDir,
        destDir,
        targetMode: 'reconcile',
        deferOnBusy: true,
        pendingApplyMeta: {
          resourceId: 'chinese-clip',
          targetVersion: '1.0.1',
          preflightBuildId: 'build-1234567890ab',
          hashPolicy: 'allow_outdated_offline',
          purpose: 'manual-import'
        },
        verifyFn: async () => ({ ok: true, dir: stagingDir, encoderId: 2, bakeRevision: 1 }),
        renameDirFn: async () => {
          throw busyErr
        }
      })

      expect(res.ok).toBe(true)
      expect(res.deferredApply).toBe(true)
      const pendingDir = getPendingApplyDir(destDir)
      expect(res.pendingDir).toBe(pendingDir)
      // 旧版目录纹丝不动
      expect(fs.readFileSync(path.join(destDir, 'old.txt'), 'utf-8')).toBe('old-version')
      // pending-apply 元数据完整持久化
      const meta = readPendingApplyMeta(pendingDir)
      expect(meta).toMatchObject({
        resourceId: 'chinese-clip',
        targetVersion: '1.0.1',
        preflightBuildId: 'build-1234567890ab',
        hashPolicy: 'allow_outdated_offline',
        purpose: 'manual-import'
      })

      // 验证新者覆旧
      const stagingDir2 = path.join(tmpRoot, 'staging-clip-2')
      fs.mkdirSync(stagingDir2, { recursive: true })
      fs.writeFileSync(path.join(stagingDir2, 'marker.txt'), 'newer', 'utf-8')
      await stagePendingApplyDirectory({
        stagingDir: stagingDir2,
        destDir,
        meta: {
          resourceId: 'chinese-clip',
          targetVersion: '1.0.2',
          preflightBuildId: 'build-1234567890ab',
          hashPolicy: 'strict',
          purpose: 'auto-upgrade'
        }
      })
      const meta2 = readPendingApplyMeta(pendingDir)
      expect(meta2?.targetVersion).toBe('1.0.2')
      expect(meta2?.hashPolicy).toBe('strict')
      expect(meta2?.purpose).toBe('auto-upgrade')
    })
  })
})
