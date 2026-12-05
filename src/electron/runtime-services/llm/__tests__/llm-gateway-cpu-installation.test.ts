/**
 * llm-gateway-cpu-installation.test.ts
 *
 * 验证 probeCpuInstallation (经 getSnapshot().installation.cpu 暴露) 的安装态口径：
 * - ai_engine_cpu 槽位模块 install_state = 'active'          → 'installed'
 * - ai_engine_cpu 槽位模块 install_state = 'installed_inactive' → 'installed'（修复项）
 * - ai_engine_cpu 槽位无任何已安装模块                          → 'not_installed'
 *
 * 背景：插件中心把 active 与 installed_inactive 都视为「已安装」；
 * 设置页快照原仅认 active，导致已安装（未启用）的轻量CPU引擎在
 * 「生成式引擎」tab 被误显示为「未安装」。本测试锁定修复后的口径一致性。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import Database from 'better-sqlite3'
import { BUILTIN_PLUGIN_CATALOG_META } from '@firefly/shared'

vi.mock('electron', () => {
  const app = {
    getPath: () => os.tmpdir(),
    isReady: () => true,
    whenReady: () => Promise.resolve()
  }
  return {
    default: { app },
    app
  }
})

vi.mock('electron-conf', () => {
  return {
    default: class MockConf {
      get() {
        return null
      }
      set() {}
      onDidChange() {
        return () => {}
      }
    },
    Conf: class MockConf {
      get() {
        return null
      }
      set() {}
      onDidChange() {
        return () => {}
      }
    }
  }
})

vi.mock('../../engine-bridge/engine-bridge-service', () => ({
  engineBridgeService: {
    shutdown: vi.fn().mockResolvedValue(undefined),
    subscribe: vi.fn(() => () => {}),
    getSnapshot: vi.fn().mockReturnValue({ connected: false, status: 'stopped' })
  }
}))

import { modularResourceService } from '../../system/modular-resource-service'
import { GENESIS_V1_SCHEMA } from '../../database/database'
import { LlmGatewayService } from '../llm-gateway-service'

const PLUGINS_ROOT = path.join(os.tmpdir(), 'cpu-install-shared')

function seedCpuModule(db: Database.Database, installState: string): void {
  db.prepare(
    `INSERT OR REPLACE INTO builtin_modules
       (id, kind, version, catalog_version, category, author_code, availability,
        total_bytes, install_state, capability_slot, slot_policy, backend_type, user_consent)
     VALUES ('pocket-cpu-int8-onnx', 'builtin-module', '1.0.0', 1, 'ai-engine', 'official',
             'approved', 250000000, ?, 'ai_engine_cpu', 'exclusive_optional', 'omni_onnx', 1)`
  ).run(installState)
}

/** 构造合法的 _shared 资源目录（.ready.json + >=10MB 主权重），
 *  使 probeCpuInstallation 通过资产校验、稳定返回 installed。 */
function buildReadyCpuAssets(): void {
  const meta = BUILTIN_PLUGIN_CATALOG_META['pocket-cpu-int8-onnx']
  const cpuDir = path.join(PLUGINS_ROOT, '_shared', meta.sharedSubDir)
  fs.mkdirSync(cpuDir, { recursive: true })
  // requiredFileGroups: [['current.json'], ['model_quantized.onnx', 'tokenizer.json']]
  fs.writeFileSync(path.join(cpuDir, 'model_quantized.onnx'), Buffer.alloc(11_000_000))
  fs.writeFileSync(path.join(cpuDir, 'tokenizer.json'), Buffer.from('{}'))
  fs.writeFileSync(
    path.join(cpuDir, '.ready.json'),
    JSON.stringify({
      version: 1,
      algo: 'sha256-v1',
      resourceId: 'pocket-cpu-int8-onnx',
      sharedSubDir: meta.sharedSubDir,
      digest: 'a'.repeat(64),
      fileCount: 2,
      totalBytes: 11_000_002,
      generatedAt: new Date().toISOString()
    })
  )
}

describe('LlmGatewayService.probeCpuInstallation 安装态口径 (TC-SSOT-21~23)', () => {
  let testDb: Database.Database

  beforeEach(() => {
    testDb = new Database(':memory:')
    testDb.exec(GENESIS_V1_SCHEMA)
    modularResourceService.configureRuntimeDependencies({ getDb: () => testDb })
    modularResourceService.setPluginsRootDirForTesting(PLUGINS_ROOT)
    buildReadyCpuAssets()
    // 关键：网关经此接缝拿到与测试 import 相同的 modularResourceService 单例，
    // 否则生产 CJS require 与 ESM import 实例不一致、DB 注入不生效。
    LlmGatewayService.getInstance().setModularResourceResolverForTesting(
      () => modularResourceService
    )
  })

  afterEach(() => {
    LlmGatewayService.getInstance().setModularResourceResolverForTesting(null)
    modularResourceService.cleanupForTesting()
    modularResourceService.setPluginsRootDirForTesting(null)
    try {
      testDb.close()
    } catch {}
    try {
      fs.rmSync(PLUGINS_ROOT, { recursive: true, force: true })
    } catch {}
  })

  it('TC-SSOT-21: active 状态判定为 installed', () => {
    seedCpuModule(testDb, 'active')
    const snap = LlmGatewayService.getInstance().getSnapshot()
    expect(snap.installation.cpu).toBe('installed')
  })

  it('TC-SSOT-22: installed_inactive 状态判定为 installed（修复项，与插件中心口径一致）', () => {
    seedCpuModule(testDb, 'installed_inactive')
    const snap = LlmGatewayService.getInstance().getSnapshot()
    expect(snap.installation.cpu).toBe('installed')
  })

  it('TC-SSOT-23: 无已安装 CPU 模块判定为 not_installed', () => {
    const snap = LlmGatewayService.getInstance().getSnapshot()
    expect(snap.installation.cpu).toBe('not_installed')
  })

  it('TC-SSOT-24: setDesiredMode("cpu") 自动激活已安装的 pocket-cpu-int8-onnx', async () => {
    seedCpuModule(testDb, 'installed_inactive')
    await LlmGatewayService.getInstance().setDesiredMode('cpu')
    const row = testDb
      .prepare('SELECT install_state FROM builtin_modules WHERE id = ?')
      .get('pocket-cpu-int8-onnx') as { install_state: string }
    expect(row?.install_state).toBe('active')
  })

  it('TC-SSOT-25: setDesiredMode("local") 自动将活跃的 pocket-cpu-int8-onnx 置为停用', async () => {
    seedCpuModule(testDb, 'active')
    await LlmGatewayService.getInstance().setDesiredMode('local')
    const row = testDb
      .prepare('SELECT install_state FROM builtin_modules WHERE id = ?')
      .get('pocket-cpu-int8-onnx') as { install_state: string }
    expect(row?.install_state).toBe('installed_inactive')
  })

  it('TC-PREHEAT-01: preheat 成功时状态转为 ready 且 cpuLastError 为 null', async () => {
    seedCpuModule(testDb, 'active')
    await LlmGatewayService.getInstance().setDesiredMode('cpu')

    const originalFetch = global.fetch
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ ok: true })
    } as any)

    try {
      await LlmGatewayService.getInstance().preheat({ wait: true })
      const snap = LlmGatewayService.getInstance().getSnapshot()
      expect(snap.runtime.cpu).toBe('ready')
      expect(snap.cpuLastError).toBeNull()
      expect(global.fetch).toHaveBeenCalled()
    } finally {
      global.fetch = originalFetch
    }
  })

  it('TC-PREHEAT-02: preheat 遇到未安装资产时 cpuLastError 明确输出原因而不是 null', async () => {
    // 不注入 CPU 模块资产，直接设为 cpu 模式
    await LlmGatewayService.getInstance().setDesiredMode('cpu')
    await LlmGatewayService.getInstance().preheat({ wait: true })
    const snap = LlmGatewayService.getInstance().getSnapshot()
    expect(snap.runtime.cpu).toBe('failed')
    expect(snap.cpuLastError).toBe('模型资产未安装')
  })

  it('TC-PREHEAT-03: preheat 自动调用 ensureRunning 拉起 Omni 底座服务', async () => {
    seedCpuModule(testDb, 'active')
    await LlmGatewayService.getInstance().setDesiredMode('cpu')

    let ensureRunningCalled = false
    const mockOmni = {
      ensureRunning: vi.fn().mockImplementation(async () => {
        ensureRunningCalled = true
        return true
      }),
      getBaseUrl: () => 'http://127.0.0.1:38200',
      getOmniToken: () => 'mock-token'
    } as any

    LlmGatewayService.getInstance().setOmniServiceResolverForTesting(() => mockOmni)

    const originalFetch = global.fetch
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ ok: true })
    } as any)

    try {
      await LlmGatewayService.getInstance().preheat({ wait: true })
      expect(ensureRunningCalled).toBe(true)
      const snap = LlmGatewayService.getInstance().getSnapshot()
      expect(snap.runtime.cpu).toBe('ready')
      expect(snap.cpuLastError).toBeNull()
    } finally {
      global.fetch = originalFetch
      LlmGatewayService.getInstance().setOmniServiceResolverForTesting(null)
    }
  })

  it('TC-PREHEAT-04: 底座服务 ensureRunning 失败时 preheat 准确上报启动失败', async () => {
    seedCpuModule(testDb, 'active')
    await LlmGatewayService.getInstance().setDesiredMode('cpu')

    const mockOmni = {
      ensureRunning: vi.fn().mockResolvedValue(false),
      getBaseUrl: () => 'http://127.0.0.1:38200',
      getOmniToken: () => 'mock-token'
    } as any

    LlmGatewayService.getInstance().setOmniServiceResolverForTesting(() => mockOmni)

    try {
      await LlmGatewayService.getInstance().preheat({ wait: true })
      const snap = LlmGatewayService.getInstance().getSnapshot()
      expect(snap.runtime.cpu).toBe('failed')
      expect(snap.cpuLastError).toBe('底座引擎服务启动失败')
    } finally {
      LlmGatewayService.getInstance().setOmniServiceResolverForTesting(null)
    }
  })

  it('TC-PREHEAT-05: preheat 遇到网络瞬态 fetch failed 时自动重试并最终成功', async () => {
    seedCpuModule(testDb, 'active')
    await LlmGatewayService.getInstance().setDesiredMode('cpu')

    const mockOmni = {
      ensureRunning: vi.fn().mockResolvedValue(true),
      getBaseUrl: () => 'http://127.0.0.1:38200',
      getOmniToken: () => 'mock-token'
    } as any

    LlmGatewayService.getInstance().setOmniServiceResolverForTesting(() => mockOmni)

    const originalFetch = global.fetch
    let callCount = 0
    global.fetch = vi.fn().mockImplementation(async (url: any) => {
      if (String(url).includes('/v1/engines/cpu/session')) {
        callCount++
        if (callCount === 1) {
          throw new TypeError('fetch failed')
        }
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true })
      } as any
    })

    try {
      await LlmGatewayService.getInstance().preheat({ wait: true })
      expect(callCount).toBe(2) // 验证经历了 1 次瞬态失败后的重试
      const snap = LlmGatewayService.getInstance().getSnapshot()
      expect(snap.runtime.cpu).toBe('ready')
      expect(snap.cpuLastError).toBeNull()
    } finally {
      global.fetch = originalFetch
      LlmGatewayService.getInstance().setOmniServiceResolverForTesting(null)
    }
  })

  it('TC-DESIRED-MODE-01: setDesiredMode("cpu") 当物理资产已就绪但模块状态未激活时，自动激活模块', async () => {
    const drainSpy = vi.spyOn(LlmGatewayService.getInstance(), 'drain').mockResolvedValue(undefined)
    const updateSpy = vi
      .spyOn(modularResourceService, 'updateModuleState')
      .mockResolvedValue({ success: true } as any)
    try {
      // 先切到 local 确保 desiredMode 改变
      await LlmGatewayService.getInstance().setDesiredMode('local')
      updateSpy.mockClear()
      // 模块在 DB 中为 not_installed（或 installed_inactive）
      seedCpuModule(testDb, 'installed_inactive')

      await LlmGatewayService.getInstance().setDesiredMode('cpu')

      expect(updateSpy).toHaveBeenCalledWith('pocket-cpu-int8-onnx', { active: true })
    } finally {
      updateSpy.mockRestore()
      drainSpy.mockRestore()
    }
  })

  it('TC-UNICODE-01: executeCpuChat 自动清洗 prompt 中的孤立代理对与 NUL 字符', async () => {
    seedCpuModule(testDb, 'active')
    await LlmGatewayService.getInstance().setDesiredMode('cpu')

    const originalFetch = global.fetch
    let capturedBody: any = null
    global.fetch = vi.fn().mockImplementation(async (_url, init) => {
      capturedBody = JSON.parse(init.body as string)
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              message: { content: '{"name":"测试文件名"}' },
              finish_reason: 'stop'
            }
          ]
        })
      } as any
    })

    try {
      const mockTaskSpec = {
        taskId: 'short-name',
        allowedModes: ['cpu', 'local', 'cloud'],
        systemPrompt: () => 'System \uD83D Prompt', // 孤立高位代理
        userPrompt: () => 'User\0Prompt \uDC00 End', // NUL 与孤立低位代理
        postValidate: async (raw: string) => JSON.parse(raw)
      } as any

      const res = await (LlmGatewayService.getInstance() as any).executeCpuChat(
        mockTaskSpec,
        {},
        { timeoutMs: 5000 }
      )
      expect(res).toEqual({ name: '测试文件名' })
      expect(capturedBody).not.toBeNull()
      // 验证发送出去的 messages 已经清洗：孤立代理对转为了 \uFFFD，\0 被剥离
      expect(capturedBody.messages[0].content).toBe('System \uFFFD Prompt')
      expect(capturedBody.messages[1].content).toBe('UserPrompt \uFFFD End')
      // 验证 JSON 字符串不含非法的 \\ud83d 逃逸
      expect(JSON.stringify(capturedBody)).not.toContain('\\ud83d')
      expect(JSON.stringify(capturedBody)).not.toContain('\\udc00')
    } finally {
      global.fetch = originalFetch
    }
  })
})
