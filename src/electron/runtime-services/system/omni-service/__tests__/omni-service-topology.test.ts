import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: vi.fn(() => os.tmpdir())
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [])
  },
  dialog: {
    showErrorBox: vi.fn()
  },
  shell: {
    openExternal: vi.fn()
  }
}))

const { mockOmniRestartDetailed } = vi.hoisted(() => ({
  mockOmniRestartDetailed: vi.fn(async () => ({ ok: true, outcome: 'restarted' }))
}))

vi.mock('../omni-service-restart', () => ({
  omniRestartDetailed: mockOmniRestartDetailed
}))

import {
  RESOURCE_ID_TO_VAULT_SLOTS,
  buildHotSwapOptionsFromRuntime,
  buildHotSwapSlotsFromMounts,
  computeHotSwapAllowedSlotIds,
  computeHotSwapAllowedSlotIdsFromMounts,
  omniLauncherHandleTopologyChanged,
  omniLauncherHotSwapTopology
} from '../omni-service-topology'

describe('omni-service-topology hot-swap slot mapping & 5-step atomic protocol', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch {
        // ignore cleanup errors
      }
    }
  })

  it('maps perception_nsfw and all managed plugin resource_ids to OmniSessionVault slots', () => {
    expect(RESOURCE_ID_TO_VAULT_SLOTS['nsfw-l3']).toEqual(['text_nsfw_l3'])
    expect(RESOURCE_ID_TO_VAULT_SLOTS['nsfw-mobilenetv2']).toEqual(['vision_nsfw'])
    expect(RESOURCE_ID_TO_VAULT_SLOTS['embeddinggemma-2-onnx']).toEqual([
      'gemma_text',
      'gemma_vision',
      'gemma_multimodal_text'
    ])
    expect(RESOURCE_ID_TO_VAULT_SLOTS['chinese-clip']).toEqual(['vision_clip_zh', 'text_clip_zh'])
    expect(RESOURCE_ID_TO_VAULT_SLOTS['mobile-clip']).toEqual(['vision_clip_en', 'text_clip_en'])
    expect(RESOURCE_ID_TO_VAULT_SLOTS['sensevoice-onnx']).toEqual(['audio_asr'])
    expect(RESOURCE_ID_TO_VAULT_SLOTS['moss-tts']).toEqual(['audio_moss_tts'])
    expect(RESOURCE_ID_TO_VAULT_SLOTS['m5-tts']).toEqual(['audio_m5_tts'])
  })

  it('computes exact diff allowlist when disabling or enabling perception_nsfw', () => {
    const baseMounts = {
      'bekko-a8m': { dir: 'C:\\models\\bekko' },
      'nsfw-mobilenetv2': { dir: 'C:\\models\\nsfw-vis' },
      'nsfw-l3': { dir: 'C:\\models\\nsfw-l3' }
    }
    const disabledMounts = {
      'bekko-a8m': { dir: 'C:\\models\\bekko' }
    }

    const onDisable = computeHotSwapAllowedSlotIdsFromMounts(baseMounts, disabledMounts)
    expect(onDisable.sort()).toEqual(['text_nsfw_l3', 'vision_nsfw'])

    const onEnable = computeHotSwapAllowedSlotIdsFromMounts(disabledMounts, baseMounts)
    expect(onEnable.sort()).toEqual(['text_nsfw_l3', 'vision_nsfw'])
  })

  it('never includes NEVER_TOPOLOGY_EVICT_SLOTS (decision_student_cpu, vision_gemma_aux)', () => {
    const fromMounts = computeHotSwapAllowedSlotIdsFromMounts(
      {
        'decision-model-cpu-onnx-avx2': { dir: 'C:\\models\\dec-v1' },
        'decision-calibration-cpu-onnx': { dir: 'C:\\models\\cal-v1' },
        'nsfw-l3': { dir: 'C:\\models\\nsfw-l3' }
      },
      {}
    )
    expect(fromMounts).toEqual(['text_nsfw_l3'])
    expect(fromMounts).not.toContain('decision_student_cpu')

    const fromRawSlots = computeHotSwapAllowedSlotIds(
      [
        { slotId: 'decision_student_cpu', resolvedPath: 'C:\\models\\dec' },
        { slotId: 'vision_gemma_aux', resolvedPath: 'C:\\models\\aux' },
        { slotId: 'text.nsfw_l3', resolvedPath: 'C:\\models\\nsfw-l3' }
      ],
      []
    )
    expect(fromRawSlots).toEqual(['text_nsfw_l3'])
    expect(fromRawSlots).not.toContain('decision_student_cpu')
    expect(fromRawSlots).not.toContain('vision_gemma_aux')
  })

  it('executes 5-step atomic hot-swap on perception_nsfw disable without restarting Omni', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-hotswap-test-'))
    tempDirs.push(tmpDir)
    const manifestPath = path.join(tmpDir, 'active-mounts.json')

    const oldMounts = {
      'bekko-a8m': { dir: 'C:\\models\\bekko' },
      'nsfw-mobilenetv2': { dir: 'C:\\models\\nsfw-vis' },
      'nsfw-l3': { dir: 'C:\\models\\nsfw-l3' }
    }
    const newMounts = {
      'bekko-a8m': { dir: 'C:\\models\\bekko' }
    }

    const oldRaw = JSON.stringify({ mounts: oldMounts })
    const newRaw = JSON.stringify({ mounts: newMounts })
    fs.writeFileSync(manifestPath, oldRaw, 'utf-8')

    const evictBodies: Array<Record<string, any>> = []
    let memoryCallCount = 0
    let reloadCalled = false

    const host = {
      baseUrl: 'http://127.0.0.1:18080',
      currentMountManifestPath: manifestPath,
      bumpBackgroundRevision: vi.fn(),
      verifyMountManifestStatusAttempt: vi.fn(async () => ({ ok: true })),
      omniFetch: vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
        if (url.endsWith('/v1/runtime/memory')) {
          memoryCallCount += 1
          const isPost = memoryCallCount >= 2
          return {
            ok: true,
            status: 200,
            json: async () => ({
              slots: [
                {
                  slot_id: 'vision_nsfw',
                  epoch: isPost ? 3 : 2,
                  state: isPost ? 'absent' : 'ready'
                },
                {
                  slot_id: 'text_nsfw_l3',
                  epoch: isPost ? 5 : 4,
                  state: isPost ? 'absent' : 'ready'
                }
              ]
            })
          }
        }
        if (url.endsWith('/v1/runtime/evict')) {
          const parsed = JSON.parse(init?.body || '{}')
          evictBodies.push(parsed)
          return {
            ok: true,
            status: 200,
            json: async () => ({ status: 'evicted', slot_id: parsed.slot_id })
          }
        }
        if (url.endsWith('/api/v1/assets/reload')) {
          reloadCalled = true
          return {
            ok: true,
            status: 200,
            json: async () => ({ success: true })
          }
        }
        return { ok: false, status: 404, json: async () => ({}) }
      })
    }

    const res = await omniLauncherHotSwapTopology(host, {
      oldSnapshot: {
        rawJson: oldRaw,
        slots: buildHotSwapSlotsFromMounts(oldMounts),
        sharedDir: 'C:\\models\\_shared'
      },
      candidateSnapshot: {
        rawJson: newRaw,
        slots: buildHotSwapSlotsFromMounts(newMounts),
        sharedDir: 'C:\\models\\_shared'
      },
      expectedResourceIds: ['bekko-a8m']
    })

    expect(res.ok).toBe(true)
    expect(res.hotSwapped).toBe(true)
    expect(res.pidPreserved).toBe(true)
    expect(res.evictedSlots.sort()).toEqual(['text_nsfw_l3', 'vision_nsfw'])
    expect(reloadCalled).toBe(true)
    expect(fs.readFileSync(manifestPath, 'utf-8')).toBe(newRaw)

    expect(evictBodies).toHaveLength(2)
    for (const body of evictBodies) {
      expect(body.force_topology).toBe(true)
      expect([...body.allowed_slot_ids].sort()).toEqual(['text_nsfw_l3', 'vision_nsfw'])
      if (body.slot_id === 'vision_nsfw') {
        expect(body.expected_epoch).toBe(2)
      } else if (body.slot_id === 'text_nsfw_l3') {
        expect(body.expected_epoch).toBe(4)
      }
    }
  })

  it('rolls back manifest atomically if Step 2 evict returns skipped_busy', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-hotswap-rb-'))
    tempDirs.push(tmpDir)
    const manifestPath = path.join(tmpDir, 'active-mounts.json')

    const oldMounts = { 'nsfw-l3': { dir: 'C:\\models\\nsfw-l3' } }
    const newMounts = {}
    const oldRaw = JSON.stringify({ mounts: oldMounts })
    const newRaw = JSON.stringify({ mounts: newMounts })
    fs.writeFileSync(manifestPath, oldRaw, 'utf-8')

    const host = {
      baseUrl: 'http://127.0.0.1:18080',
      currentMountManifestPath: manifestPath,
      omniFetch: vi.fn(async (url: string) => {
        if (url.endsWith('/v1/runtime/memory')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              slots: [{ slot_id: 'text_nsfw_l3', epoch: 1, state: 'ready' }]
            })
          }
        }
        if (url.endsWith('/v1/runtime/evict')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ status: 'skipped_busy', reason: 'strong_refs > 0' })
          }
        }
        if (url.endsWith('/api/v1/assets/reload')) {
          return { ok: true, status: 200, json: async () => ({ success: true }) }
        }
        return { ok: false, status: 404, json: async () => ({}) }
      })
    }

    const res = await omniLauncherHotSwapTopology(host, {
      oldSnapshot: { rawJson: oldRaw, slots: buildHotSwapSlotsFromMounts(oldMounts) },
      candidateSnapshot: { rawJson: newRaw, slots: buildHotSwapSlotsFromMounts(newMounts) }
    })

    expect(res.ok).toBe(false)
    expect(res.hotSwapped).toBe(false)
    expect(res.rolledBack).toBe(true)
    expect(res.fallbackReason).toContain('skipped_busy')
    expect(fs.readFileSync(manifestPath, 'utf-8')).toBe(oldRaw)
  })

  it('auto-derives hotSwap in omniLauncherHandleTopologyChanged when perception_nsfw is disabled without explicit opts.hotSwap', async () => {
    mockOmniRestartDetailed.mockClear()
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-hotswap-auto-'))
    tempDirs.push(tmpDir)
    const sharedDir = path.join(tmpDir, '_shared')
    const bekkoDir = path.join(sharedDir, 'bekko')
    fs.mkdirSync(bekkoDir, { recursive: true })
    const manifestPath = path.join(tmpDir, 'active-mounts.json')

    const oldManifest = {
      version: 1,
      pid: 4242,
      sharedDir,
      strict: true,
      mounts: {
        'bekko-a8m': { dir: bekkoDir, assetDigest: 'sha256:bekko-v2' },
        'nsfw-mobilenetv2': { dir: path.join(sharedDir, 'nsfw-vis') },
        'nsfw-l3': { dir: path.join(sharedDir, 'nsfw-l3') }
      }
    }
    fs.writeFileSync(manifestPath, JSON.stringify(oldManifest, null, 2), 'utf-8')

    const evictSlots: string[] = []
    let memCalls = 0
    let reloadCalls = 0

    const host = {
      managedLifecycleActive: true,
      process: { pid: 4242 },
      baseUrl: 'http://127.0.0.1:18080',
      currentMountManifestPath: manifestPath,
      lastExpectedMounts: ['bekko-a8m', 'nsfw-mobilenetv2', 'nsfw-l3'],
      getConfigValue: () => 'zh-CN',
      getModularResourceService: () => ({
        isRootUnavailable: () => false,
        getPluginsRootDir: () => tmpDir,
        listModules: () => [
          {
            id: 'core_bekko',
            install_state: 'active',
            capability_slot: 'general',
            resources: [{ resource_id: 'bekko-a8m' }]
          }
        ],
        getMountableResourcesSnapshot: () => [
          {
            resourceId: 'bekko-a8m',
            physicalDir: bekkoDir,
            assetDigest: 'sha256:bekko-v2',
            catalogMeta: {
              targetEnvVar: 'BEKKO_DIR',
              envVarType: 'dir',
              requiredFileGroups: [['model.onnx']],
              minPrimaryFileBytes: 1024
            }
          }
        ]
      }),
      bumpBackgroundRevision: vi.fn(),
      verifyMountManifestStatusAttempt: vi.fn(async () => ({ ok: true })),
      omniFetch: vi.fn(async (url: string, init?: { body?: string }) => {
        if (url.endsWith('/v1/runtime/memory')) {
          memCalls += 1
          const isPost = memCalls >= 2
          return {
            ok: true,
            status: 200,
            json: async () => ({
              slots: [
                {
                  slot_id: 'vision_nsfw',
                  epoch: isPost ? 2 : 1,
                  state: isPost ? 'absent' : 'ready'
                },
                {
                  slot_id: 'text_nsfw_l3',
                  epoch: isPost ? 2 : 1,
                  state: isPost ? 'absent' : 'ready'
                }
              ]
            })
          }
        }
        if (url.endsWith('/v1/runtime/evict')) {
          const body = JSON.parse(init?.body || '{}')
          evictSlots.push(body.slot_id)
          return { ok: true, status: 200, json: async () => ({ status: 'evicted' }) }
        }
        if (url.endsWith('/api/v1/assets/reload')) {
          reloadCalls += 1
          return { ok: true, status: 200, json: async () => ({ success: true }) }
        }
        return { ok: false, status: 404, json: async () => ({}) }
      })
    }

    const derived = await buildHotSwapOptionsFromRuntime(host)
    expect(derived).not.toBeNull()
    expect(derived?.expectedResourceIds).toEqual(['bekko-a8m'])
    expect(derived?.candidateSnapshot.slots.find(s => s.slotId === 'text_bekko')?.assetDigest).toBe(
      'sha256:bekko-v2'
    )

    await omniLauncherHandleTopologyChanged(host, {
      moduleId: 'perception_nsfw',
      reason: 'module_change',
      restartPolicy: 'restart'
    })

    expect(mockOmniRestartDetailed).not.toHaveBeenCalled()
    expect(evictSlots.sort()).toEqual(['text_nsfw_l3', 'vision_nsfw'])
    expect(reloadCalls).toBe(1)
    expect(host.lastExpectedMounts).toEqual(['bekko-a8m'])
    const updatedManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'))
    expect(Object.keys(updatedManifest.mounts)).toEqual(['bekko-a8m'])
  })

  it('falls back to omniRestartDetailed when hot-swap derivation throws or sharedDir disappears', async () => {
    mockOmniRestartDetailed.mockClear()
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-hotswap-fallback-'))
    tempDirs.push(tmpDir)
    const manifestPath = path.join(tmpDir, 'active-mounts.json')
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        version: 1,
        sharedDir: path.join(tmpDir, '_shared'),
        mounts: { 'bekko-a8m': { dir: path.join(tmpDir, '_shared', 'bekko') } }
      }),
      'utf-8'
    )

    // 1. sharedDir 丢失（getPluginsRootDir 返回空串）→ buildHotSwapOptionsFromRuntime 返回 null → 退回重启
    const hostMissingShared = {
      managedLifecycleActive: true,
      process: { pid: 5001 },
      currentMountManifestPath: manifestPath,
      getModularResourceService: () => ({
        isRootUnavailable: () => false,
        getPluginsRootDir: () => ''
      })
    }
    expect(await buildHotSwapOptionsFromRuntime(hostMissingShared)).toBeNull()

    // 2. oldManifest.mounts 为 null/数组 或 sharedDir 为非字符串 → 返回 null
    for (const badManifest of [
      { version: 1, sharedDir: path.join(tmpDir, '_shared'), mounts: null },
      { version: 1, sharedDir: path.join(tmpDir, '_shared'), mounts: [] },
      {
        version: 1,
        sharedDir: 12345,
        mounts: { 'bekko-a8m': { dir: path.join(tmpDir, '_shared', 'bekko') } }
      }
    ]) {
      const badPath = path.join(tmpDir, `bad-manifest-${Math.random().toString(36).slice(2)}.json`)
      fs.writeFileSync(badPath, JSON.stringify(badManifest), 'utf-8')
      const badHost = {
        managedLifecycleActive: true,
        process: { pid: 5003 },
        currentMountManifestPath: badPath,
        getModularResourceService: () => ({
          isRootUnavailable: () => false,
          getPluginsRootDir: () => tmpDir
        })
      }
      expect(await buildHotSwapOptionsFromRuntime(badHost)).toBeNull()
    }

    // 3. 推导阶段抛错 → try/catch 捕获并安全退回 omniRestartDetailed
    const throwingSnapshot = vi.fn(() => {
      throw new Error('simulated snapshot failure')
    })
    const hostThrowing = {
      managedLifecycleActive: true,
      process: { pid: 5002 },
      currentMountManifestPath: manifestPath,
      getModularResourceService: () => ({
        isRootUnavailable: () => false,
        getPluginsRootDir: () => tmpDir,
        listModules: () => [],
        getMountableResourcesSnapshot: throwingSnapshot
      })
    }
    await omniLauncherHandleTopologyChanged(hostThrowing, {
      moduleId: 'perception_nsfw',
      reason: 'module_change',
      restartPolicy: 'restart'
    })
    expect(throwingSnapshot).toHaveBeenCalledTimes(1)
    expect(mockOmniRestartDetailed).toHaveBeenCalledTimes(1)
  })
})
