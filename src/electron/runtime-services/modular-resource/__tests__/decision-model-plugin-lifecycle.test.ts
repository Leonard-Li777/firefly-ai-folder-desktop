/**
 * Ticket 03: decision_model_cpu_onnx 插件生命周期、校准热更、CPUID 三门禁、安全卸载与 UI 种子单测
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import {
  BUILTIN_MODULE_CATALOG_META,
  BUILTIN_PLUGIN_CATALOG_META,
  CHILD_MODEL_ENV_KEYS_TO_PURGE,
  DESKTOP_PLUGIN_CONTRACT_RANGE,
  computeDirectoryReadyDigest,
  isValidReadyMarkerPayload,
  writeReadyMarker
} from '@firefly/shared'
import { DEFAULT_CATALOG_SEEDS } from '../../system/catalog-seeds'
import {
  DECISION_CALIBRATION_SUBRESOURCE_ID,
  DECISION_MODULE_ID,
  DECISION_VARIANT_RESOURCE_IDS,
  DecisionCalibrationHotUpdater,
  assertDecisionVariantCpuCompatible,
  currentCpuSupports,
  handleDecisionVariantSwitch,
  hasDecisionReadyMarkerFile,
  isForbiddenPrivateResourceUrl,
  readDecisionReadyMarker,
  resolveDecisionResourceIdForVariant,
  unloadDecisionModelSafely,
  verifyDecisionOfflineBundleSignature
} from '../decision-plugin-lifecycle'
import { mrInstallerDownloadAndInstallSingleResource } from '../modular-resource-installer'
import { mrBarrierRunFastReadyBarrier } from '../modular-resource-barrier'
import { mrStateExecuteUpdateModuleState } from '../modular-resource-state-executor'
import type { VerifiedDownloadResult } from '../../system/file-download-service'

function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex')
}

describe('Ticket 03: decision_model_cpu_onnx plugin lifecycle', () => {
  let tmpRoot: string

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-decision-plugin-'))
  })

  afterEach(() => {
    vi.restoreAllMocks()
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    } catch {}
  })

  describe('1. Catalog & Seed Registration (zero private repo, IN-04)', () => {
    it('registers decision_model_cpu_onnx in BUILTIN_MODULE_CATALOG_META & DEFAULT_CATALOG_SEEDS', () => {
      const meta = BUILTIN_MODULE_CATALOG_META[DECISION_MODULE_ID]
      expect(meta).toBeDefined()
      expect(meta.version).toBe('1.0.0')
      expect(meta.catalogVersion).toBeGreaterThanOrEqual(1)
      expect(meta.category).toBe('ai-engine')
      expect(meta.capabilitySlot).toBe('tool')
      expect(meta.slotPolicy).toBe('multi_active')
      expect(meta.backendType).toBe('omni_onnx')
      expect(meta.availability).toBe('approved')
      expect(meta.resourceIds).toContain(DECISION_VARIANT_RESOURCE_IDS.avx2)
      expect(meta.resourceIds).toContain(DECISION_CALIBRATION_SUBRESOURCE_ID)

      expect(DESKTOP_PLUGIN_CONTRACT_RANGE).toBeTruthy()
      expect(CHILD_MODEL_ENV_KEYS_TO_PURGE).toContain('OMNI_DECISION_MODEL_PATH')
      expect(CHILD_MODEL_ENV_KEYS_TO_PURGE).toContain('OMNI_DECISION_CALIBRATION_PATH')

      const seed = DEFAULT_CATALOG_SEEDS.find(s => s.id === DECISION_MODULE_ID)
      expect(seed).toBeDefined()
      expect(seed?.slot_policy).toBe('multi_active')
      expect(seed?.backend_type).toBe('omni_onnx')
      expect(seed?.catalog_version).toBe(meta.catalogVersion)
    })

    it('uses public firefly-resources URLs and never references firefly-resources-private', () => {
      const resourceIds = [
        DECISION_VARIANT_RESOURCE_IDS.avx2,
        DECISION_VARIANT_RESOURCE_IDS.vnni,
        DECISION_VARIANT_RESOURCE_IDS.arm64,
        DECISION_CALIBRATION_SUBRESOURCE_ID
      ] as const

      for (const id of resourceIds) {
        const resMeta = BUILTIN_PLUGIN_CATALOG_META[id]
        expect(resMeta).toBeDefined()
        const serialized = JSON.stringify(resMeta)
        expect(serialized).not.toContain('firefly-resources-private')
        expect(isForbiddenPrivateResourceUrl(serialized)).toBe(false)
      }
      expect(
        isForbiddenPrivateResourceUrl(
          'https://github.com/Leonard-Li777/firefly-resources-private/releases/download/v1/model.tar.zst'
        )
      ).toBe(true)
    })
  })

  describe('2. EdgeOne R2 -> public firefly-resources Releases failover', () => {
    it('fails over from EdgeOne R2 mirror to public GitHub Releases on checksum mismatch', async () => {
      const archiveDir = path.join(tmpRoot, 'archives')
      const targetDir = path.join(tmpRoot, 'modules', '_shared', DECISION_VARIANT_RESOURCE_IDS.avx2)
      fs.mkdirSync(archiveDir, { recursive: true })
      fs.mkdirSync(targetDir, { recursive: true })

      const r2Url =
        'https://download.iocn.cn/firefly-resources/decision-model-cpu-onnx-avx2.bin?v=1'
      const publicReleaseUrl =
        'https://github.com/Leonard-Li777/firefly-resources/releases/download/resources/decision-model-cpu-onnx-avx2.bin'
      const archivePath = path.join(archiveDir, 'decision-model-cpu-onnx-avx2.bin')

      const downloadWithFixedBlocks = vi.fn().mockResolvedValue({
        success: false,
        actualSha256: 'b'.repeat(64),
        finalBytes: 0,
        isResumed: false,
        errorCode: 'CHECKSUM_MISMATCH',
        errorMessage: 'CHECKSUM_MISMATCH: r2 corrupted',
        failedUrl: r2Url
      } satisfies VerifiedDownloadResult)

      const triedUrls: string[] = []
      const downloadWithVerification = vi.fn().mockImplementation(async (opts: { url: string }) => {
        triedUrls.push(opts.url)
        fs.writeFileSync(archivePath, Buffer.from('ok-payload'))
        return {
          success: true,
          actualSha256: 'a'.repeat(64),
          finalBytes: 10,
          isResumed: false
        } satisfies VerifiedDownloadResult
      })

      const host = {
        getDao: () => ({
          resources: {
            markVerifiedSync: vi.fn(),
            updateHeadersSync: vi.fn()
          }
        }),
        resolveDownloadArchivePath: () => archivePath,
        resolvePhysicalPath: () => targetDir,
        getBaseDir: () => tmpRoot,
        getPluginsRootDir: () => path.join(tmpRoot, 'modules'),
        flushProgress: vi.fn(),
        recordDownloadProgress: vi.fn(),
        sourceRouter: undefined,
        transport: undefined,
        repairPendingResources: new Set<string>(),
        fastReadySnapshot: new Map<string, any>(),
        downloadService: {
          downloadWithFixedBlocks,
          downloadWithVerification
        }
      }

      const task: any = {
        resource_id: DECISION_VARIANT_RESOURCE_IDS.avx2,
        asset_name: 'decision-model-cpu-onnx-avx2.bin',
        target_local_path: `modules/_shared/${DECISION_VARIANT_RESOURCE_IDS.avx2}`,
        active_source_key: 'auto',
        active_url: r2Url,
        expected_bytes: 8 * 1024 * 1024,
        expected_sha256: 'a'.repeat(64),
        downloaded_bytes: 0,
        etag: null
      }
      const spec: any = {
        resource_id: DECISION_VARIANT_RESOURCE_IDS.avx2,
        asset_name: 'decision-model-cpu-onnx-avx2.bin',
        target_local_path: `modules/_shared/${DECISION_VARIANT_RESOURCE_IDS.avx2}`,
        active_url: r2Url,
        urls: [r2Url, publicReleaseUrl],
        expected_bytes: 8 * 1024 * 1024,
        expected_sha256: 'a'.repeat(64)
      }

      const result = await mrInstallerDownloadAndInstallSingleResource(
        host,
        DECISION_MODULE_ID,
        task,
        spec
      )
      expect(result).toBeUndefined()
      expect(downloadWithFixedBlocks).toHaveBeenCalledTimes(1)
      expect(triedUrls[0]).toBe(publicReleaseUrl)
      expect(triedUrls).not.toContain(r2Url)
    })
  })

  describe('3. ReadyMarkerV1 atomic commit & decision metadata validation', () => {
    it('writes and validates ReadyMarkerV1 with quantVariant, arch, modelAssetHash, calibrationSha256', async () => {
      const modelDir = path.join(tmpRoot, 'decision-avx2')
      fs.mkdirSync(modelDir, { recursive: true })
      fs.writeFileSync(path.join(modelDir, 'model.onnx'), 'onnx-bytes', 'utf8')

      const digest = await computeDirectoryReadyDigest(modelDir)
      const modelAssetHash = sha256Hex('onnx-bytes')
      const calibrationSha256 = sha256Hex('{"thresholds":[]}')

      await writeReadyMarker(modelDir, {
        resourceId: DECISION_VARIANT_RESOURCE_IDS.avx2,
        sharedSubDir: DECISION_VARIANT_RESOURCE_IDS.avx2,
        digestResult: digest,
        quantVariant: 'selective_int8',
        arch: 'x86_64',
        modelAssetHash,
        calibrationSha256
      })

      expect(hasDecisionReadyMarkerFile(modelDir)).toBe(true)
      const readBack = await readDecisionReadyMarker(modelDir)
      expect(readBack).not.toBeNull()
      expect(readBack?.quantVariant).toBe('selective_int8')
      expect(readBack?.arch).toBe('x86_64')
      expect(readBack?.modelAssetHash).toBe(modelAssetHash)
      expect(readBack?.calibrationSha256).toBe(calibrationSha256)

      // Invalid quantVariant must be rejected
      expect(
        isValidReadyMarkerPayload({
          ...(readBack as any),
          quantVariant: 'invalid_quant'
        })
      ).toBe(false)
    })
  })

  describe('4. Independent calibration sub-resource hot-update', () => {
    it('keeps main weights .ready.json immutable and updates calibration sub-resource atomically', async () => {
      const mainWeightsDir = path.join(tmpRoot, 'main-weights')
      const calibrationDir = path.join(tmpRoot, 'calibration-sub')
      fs.mkdirSync(mainWeightsDir, { recursive: true })
      fs.writeFileSync(path.join(mainWeightsDir, 'model.onnx'), 'main-weights', 'utf8')

      const mainDigest = await computeDirectoryReadyDigest(mainWeightsDir)
      await writeReadyMarker(mainWeightsDir, {
        resourceId: DECISION_VARIANT_RESOURCE_IDS.avx2,
        sharedSubDir: DECISION_VARIANT_RESOURCE_IDS.avx2,
        digestResult: mainDigest,
        quantVariant: 'selective_int8',
        arch: 'x86_64'
      })
      const mainMarkerBefore = fs.readFileSync(path.join(mainWeightsDir, '.ready.json'), 'utf8')

      const calBody = JSON.stringify({ temperature: 1.07 })
      const calHash = sha256Hex(calBody)
      const onAtomicActivate = vi.fn()
      const updater = new DecisionCalibrationHotUpdater()

      const res = await updater.hotUpdate({
        modelAssetHash: sha256Hex('main-weights'),
        calibrationSha256: calHash,
        calibrationDir,
        fetchCalibrationJson: async () => ({ status: 200, body: calBody }),
        onAtomicActivate
      })

      expect(res.status).toBe('updated')
      expect(res.activeCalibrationHash).toBe(calHash)
      expect(res.attempts).toBe(1)
      expect(onAtomicActivate).toHaveBeenCalledWith(calHash, calBody)

      // Main weights .ready.json untouched
      const mainMarkerAfter = fs.readFileSync(path.join(mainWeightsDir, '.ready.json'), 'utf8')
      expect(mainMarkerAfter).toBe(mainMarkerBefore)

      // Calibration sub-resource has its own .ready.json
      const calMarker = await readDecisionReadyMarker(calibrationDir)
      expect(calMarker?.resourceId).toBe(DECISION_CALIBRATION_SUBRESOURCE_ID)
      expect(calMarker?.calibrationSha256).toBe(calHash)
    })

    it('dedupes singleflight, caps refetch at 1, falls back on 404 (Keep=2/N-2), or circuit-breaks', async () => {
      const calibrationDir = path.join(tmpRoot, 'calibration-404')
      const updater = new DecisionCalibrationHotUpdater()
      const onAtomicActivate = vi.fn()

      const prevBody = '{"temperature":1.0}'
      const prevHash = sha256Hex(prevBody)
      updater.seedVerifiedCalibration('m1', prevHash, prevBody)

      const fetchMock = vi.fn().mockResolvedValue({ status: 404 })
      const [r1, r2] = await Promise.all([
        updater.hotUpdate({
          modelAssetHash: 'm1',
          calibrationSha256: 'missing-hash',
          calibrationDir,
          fetchCalibrationJson: fetchMock,
          onAtomicActivate
        }),
        updater.hotUpdate({
          modelAssetHash: 'm1',
          calibrationSha256: 'missing-hash',
          calibrationDir,
          fetchCalibrationJson: fetchMock,
          onAtomicActivate
        })
      ])

      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(r1.status).toBe('fallback_previous')
      expect(r2.status).toBe('fallback_previous')
      expect(r1.activeCalibrationHash).toBe(prevHash)
      expect(onAtomicActivate).toHaveBeenCalledWith(prevHash, prevBody)

      // Second call for same key must not re-fetch
      const r3 = await updater.hotUpdate({
        modelAssetHash: 'm1',
        calibrationSha256: 'missing-hash',
        calibrationDir,
        fetchCalibrationJson: fetchMock,
        onAtomicActivate
      })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(r3.status).toBe('fallback_previous')

      // Model with no previous verified calibration enters circuit-broken state
      const r4 = await updater.hotUpdate({
        modelAssetHash: 'm-no-fallback',
        calibrationSha256: 'missing-hash-2',
        calibrationDir,
        fetchCalibrationJson: async () => ({ status: 404 }),
        onAtomicActivate
      })
      expect(r4.status).toBe('circuit_broken')
      expect(updater.isCircuitBroken('m-no-fallback')).toBe(true)
    })
  })

  describe('5. Offline bundle Sign-Then-Extract Ed25519 verification', () => {
    it('accepts valid Ed25519 signature and rejects tampered manifest', () => {
      const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
      const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
      const manifestBytes = Buffer.from(
        JSON.stringify({ module_id: DECISION_MODULE_ID, quant_variant: 'selective_int8' })
      )
      const sigHex = crypto.sign(null, manifestBytes, privateKey).toString('hex')

      expect(
        verifyDecisionOfflineBundleSignature({
          manifestBytes,
          signatureHex: sigHex,
          publicKeyPem: pubPem
        })
      ).toEqual({ valid: true })

      const tampered = Buffer.from(
        JSON.stringify({ module_id: DECISION_MODULE_ID, quant_variant: 'vnni_int8_blockwise' })
      )
      expect(
        verifyDecisionOfflineBundleSignature({
          manifestBytes: tampered,
          signatureHex: sigHex,
          publicKeyPem: pubPem
        })
      ).toEqual({ valid: false, reason: 'SIGNATURE_INVALID' })
    })
  })

  describe('6. Three-point currentCpuSupports / CPUID gates', () => {
    it('enforces CPUID across online_install, offline_import, and startup_load', () => {
      const noAvx2 = { arch: 'x86_64', avx2: false, avx512Vnni: false, avxVnni: false }
      const avx2Only = { arch: 'x86_64', avx2: true, avx512Vnni: false, avxVnni: false }
      const vnniCpu = { arch: 'x86_64', avx2: true, avx512Vnni: true, avxVnni: false }
      const arm64Cpu = { arch: 'arm64', avx2: false, avx512Vnni: false, avxVnni: false }

      expect(currentCpuSupports('selective_int8', 'x86_64', noAvx2)).toBe(false)
      expect(currentCpuSupports('selective_int8', 'x86_64', avx2Only)).toBe(true)
      expect(currentCpuSupports('vnni_int8_blockwise', 'x86_64', avx2Only)).toBe(false)
      expect(currentCpuSupports('vnni_int8_blockwise', 'x86_64', vnniCpu)).toBe(true)
      expect(currentCpuSupports('selective_int8', 'arm64', arm64Cpu)).toBe(true)
      expect(currentCpuSupports('vnni_int8_blockwise', 'arm64', arm64Cpu)).toBe(false)

      for (const phase of ['online_install', 'offline_import', 'startup_load'] as const) {
        const fail = assertDecisionVariantCpuCompatible(
          phase,
          { quant_variant: 'vnni_int8_blockwise', arch: 'x86_64' },
          avx2Only
        )
        expect(fail.ok).toBe(false)
        expect(fail.status).toBe('pending_repair')
        expect(fail.tier).toBe('tier3_deterministic_fallback')

        const pass = assertDecisionVariantCpuCompatible(
          phase,
          { quant_variant: 'vnni_int8_blockwise', arch: 'x86_64' },
          vnniCpu
        )
        expect(pass.ok).toBe(true)
        expect(pass.status).toBe('compatible')
        expect(pass.tier).toBe('tier2_cpu_onnx')
      }

      expect(resolveDecisionResourceIdForVariant('vnni_int8_blockwise', 'x64')).toBe(
        DECISION_VARIANT_RESOURCE_IDS.vnni
      )
      expect(resolveDecisionResourceIdForVariant('selective_int8', 'x64')).toBe(
        DECISION_VARIANT_RESOURCE_IDS.avx2
      )
      expect(resolveDecisionResourceIdForVariant('selective_int8', 'arm64')).toBe(
        DECISION_VARIANT_RESOURCE_IDS.arm64
      )
    })

    it('marks decision resource pending_repair in mrBarrierRunFastReadyBarrier when CPU unsupported', async () => {
      const resourceId = DECISION_VARIANT_RESOURCE_IDS.vnni
      const sharedSubDir = BUILTIN_PLUGIN_CATALOG_META[resourceId].sharedSubDir
      const physicalDir = path.join(tmpRoot, 'modules', '_shared', sharedSubDir)
      fs.mkdirSync(physicalDir, { recursive: true })
      fs.writeFileSync(
        path.join(physicalDir, 'manifest.json'),
        JSON.stringify({ pad: 'x'.repeat(1200) }),
        'utf8'
      )
      fs.writeFileSync(path.join(physicalDir, 'model.onnx'), Buffer.alloc(2048, 1))
      fs.writeFileSync(
        path.join(physicalDir, 'tokenizer.json'),
        JSON.stringify({ pad: 'x'.repeat(1200) }),
        'utf8'
      )
      fs.writeFileSync(
        path.join(physicalDir, 'calibration.json'),
        JSON.stringify({ pad: 'x'.repeat(1200) }),
        'utf8'
      )
      const digest = await computeDirectoryReadyDigest(physicalDir)

      await writeReadyMarker(physicalDir, {
        resourceId,
        sharedSubDir,
        digestResult: digest,
        quantVariant: 'vnni_int8_blockwise',
        arch: 'x86_64'
      })

      const host = {
        fastReadySnapshot: new Map<string, any>(),
        repairPendingResources: new Set<string>(),
        unknownResources: new Set<string>(),
        cpuFeatures: { arch: 'x86_64', avx2: true, avx512Vnni: false, avxVnni: false },
        getPluginsRootDir: () => path.join(tmpRoot, 'modules'),
        getDao: () => ({
          modules: {
            findActiveSync: () => [{ id: DECISION_MODULE_ID, install_state: 'active' }]
          },
          resources: {
            findResourcesByModuleSync: () => [
              {
                resource_id: resourceId,
                target_local_path: `modules/_shared/${sharedSubDir}`,
                download_state: 'verified',
                state: 'verified',
                expected_sha256: 'a'.repeat(64)
              }
            ],
            getByModuleIdSync: () => [],
            findByModuleIdSync: () => [],
            findAllSync: () => [
              {
                resource_id: resourceId,
                target_local_path: `modules/_shared/${sharedSubDir}`,
                state: 'verified',
                expected_sha256: 'a'.repeat(64)
              }
            ],
            getAllTasksSync: () => [
              {
                resource_id: resourceId,
                target_local_path: `modules/_shared/${sharedSubDir}`,
                state: 'verified',
                expected_sha256: 'a'.repeat(64)
              }
            ]
          }
        }),
        resolvePhysicalPath: () => physicalDir,
        isResourceValid: vi.fn().mockResolvedValue(true)
      }

      await mrBarrierRunFastReadyBarrier(host)
      const entry = host.fastReadySnapshot.get(resourceId)
      expect(entry).toBeDefined()
      expect(entry.status).toBe('pending_repair')
      expect(entry.reason).toContain('startup_load:vnni_int8_blockwise')
    })
  })

  describe('7. Safe unload, deactivate, variant switch & pending_delete fallback', () => {
    it('executes cancel -> unload -> clearLRU -> delete in strict order', async () => {
      const order: string[] = []
      const res = await unloadDecisionModelSafely({
        cancelInFlightTasks: () => {
          order.push('cancel')
        },
        requestOmniUnload: async () => {
          order.push('unload')
          return true
        },
        clearLruCache: () => {
          order.push('clear_lru')
        },
        targetDirsToDelete: ['/tmp/dir-a'],
        safeDeleteWithTombstone: async dir => {
          order.push(`delete:${dir}`)
          return true
        },
        stopOmniProcessForUninstall: async () => {
          order.push('stop_omni')
          return true
        }
      })

      expect(order).toEqual(['cancel', 'unload', 'clear_lru', 'delete:/tmp/dir-a'])
      expect(res.unloadedViaApi).toBe(true)
      expect(res.omniStoppedFallback).toBe(false)
      expect(res.deletedDirs).toEqual(['/tmp/dir-a'])
      expect(res.pendingDeleteDirs).toEqual([])
      expect(res.timedOut).toBe(false)
    })

    it('falls back to stopOmniProcessForUninstall and pending_delete on unload timeout / EBUSY', async () => {
      const stopOmni = vi.fn().mockResolvedValue(true)
      const res = await unloadDecisionModelSafely({
        requestOmniUnload: () => new Promise<boolean>(() => {}),
        unloadTimeoutMs: 25,
        targetDirsToDelete: ['/tmp/locked-dir'],
        stopOmniProcessForUninstall: stopOmni,
        safeDeleteWithTombstone: async () => false
      })

      expect(res.timedOut).toBe(true)
      expect(res.unloadedViaApi).toBe(false)
      expect(stopOmni).toHaveBeenCalledTimes(1)
      expect(res.omniStoppedFallback).toBe(true)
      expect(res.pendingDeleteDirs).toEqual(['/tmp/locked-dir'])
      expect(res.deletedDirs).toEqual([])
    })

    it('handles variant switch and module deactivate via mrStateExecuteUpdateModuleState', async () => {
      const order: string[] = []
      const revalidate = vi.fn(async (id: string) => {
        order.push(`revalidate:${id}`)
      })
      const switchRes = await handleDecisionVariantSwitch({
        nextVariant: 'vnni_int8_blockwise',
        arch: 'x86_64',
        clearLruCache: () => {
          order.push('clear_lru')
        },
        revalidateCalibration: revalidate
      })
      expect(switchRes.nextResourceId).toBe(DECISION_VARIANT_RESOURCE_IDS.vnni)
      expect(order).toEqual(['clear_lru', `revalidate:${DECISION_VARIANT_RESOURCE_IDS.vnni}`])

      const deactivateOrder: string[] = []
      const mockDao = {
        modules: {
          findByIdSync: () => ({
            id: DECISION_MODULE_ID,
            install_state: 'installed_inactive',
            capability_slot: 'tool',
            slot_policy: 'multi_active',
            backend_type: 'omni_onnx',
            selected_variant: 'selective_int8',
            user_consent: 1,
            availability: 'approved'
          }),
          getByIdSync: () => ({
            id: DECISION_MODULE_ID,
            install_state: 'active',
            capability_slot: 'tool',
            slot_policy: 'multi_active',
            backend_type: 'omni_onnx',
            selected_variant: 'selective_int8',
            user_consent: 1,
            availability: 'approved'
          }),
          updateVariantSync: vi.fn(() => deactivateOrder.push('update_variant')),
          deactivateModuleSync: vi.fn(() => deactivateOrder.push('db_deactivate')),
          getAllSync: () => []
        },
        resources: {
          getByModuleIdSync: () => [],
          getAllTasksSync: () => []
        }
      }
      const host = {
        getDao: () => mockDao,
        processManager: {
          stopProcess: vi.fn(async () => {
            deactivateOrder.push('stop_process')
          })
        },
        cancelDecisionInFlightTasks: vi.fn(() => {
          deactivateOrder.push('cancel_inflight')
        }),
        requestDecisionUnload: vi.fn(async () => {
          deactivateOrder.push('omni_unload')
          return true
        }),
        clearDecisionLruCache: vi.fn(() => {
          deactivateOrder.push('clear_lru')
        }),
        revalidateDecisionCalibration: vi.fn(async () => {
          deactivateOrder.push('revalidate_cal')
        }),
        notifyRuntimePluginTopologyChanged: vi.fn(async () => {}),
        invalidateUsedBytesCache: vi.fn(),
        buildModuleView: vi.fn((rec: any) => rec),
        emitModulesUpdated: vi.fn()
      }

      const existingRecord: any = {
        id: DECISION_MODULE_ID,
        install_state: 'active',
        capability_slot: 'tool',
        slot_policy: 'multi_active',
        backend_type: 'omni_onnx',
        selected_variant: 'selective_int8',
        user_consent: 1,
        availability: 'approved'
      }
      await mrStateExecuteUpdateModuleState(
        host,
        DECISION_MODULE_ID,
        {
          active: false,
          selectedVariant: 'selective_int8'
        },
        existingRecord
      )

      expect(deactivateOrder).toContain('update_variant')
      expect(deactivateOrder).toContain('clear_lru')
      expect(deactivateOrder).toContain('revalidate_cal')
      expect(deactivateOrder).toContain('db_deactivate')
      expect(deactivateOrder).toContain('cancel_inflight')
      expect(deactivateOrder).toContain('omni_unload')
      expect(deactivateOrder).toContain('stop_process')
    })
  })

  describe('Ticket 07: Expand-Contract Catalog & 3-Tuple Multi-Bucket Calibration Hot-Update', () => {
    it('supports Expand-Contract dual requiredFileGroups while keeping model.onnx first and availability approved', () => {
      const avx2 = BUILTIN_PLUGIN_CATALOG_META['decision-model-cpu-onnx-avx2']
      const vnni = BUILTIN_PLUGIN_CATALOG_META['decision-model-cpu-onnx-vnni']
      const arm64 = BUILTIN_PLUGIN_CATALOG_META['decision-model-cpu-onnx-arm64']
      const cal = BUILTIN_PLUGIN_CATALOG_META['decision-calibration-cpu-onnx']

      for (const variant of [avx2, vnni, arm64]) {
        expect(variant.requiredFileGroups).toEqual([
          [
            'model.onnx',
            'manifest.json',
            'tokenizer.json',
            'calibration.json',
            'calibrations.json'
          ],
          ['model.onnx', 'manifest.json', 'tokenizer.json', 'calibration.json']
        ])
        expect(variant.requiredFileGroups[0][0]).toBe('model.onnx')
        expect(variant.requiredFileGroups[1][0]).toBe('model.onnx')
        expect(variant.minPrimaryFileBytes).toBe(1024)
      }

      expect(cal.requiredFileGroups).toEqual([
        ['calibration.json', 'calibrations.json'],
        ['calibration.json']
      ])

      const decisionModule = BUILTIN_MODULE_CATALOG_META[DECISION_MODULE_ID]
      expect(decisionModule?.availability).toBe('approved')
      for (const variant of [avx2, vnni, arm64, cal]) {
        expect(variant.expectedSha256).toMatch(/^[a-f0-9]{64}$/)
        expect(variant.expectedSha256).not.toBe('0'.repeat(64))
        expect(variant.expectedBytes).toBeGreaterThan(0)
      }
    })

    it('atomically swaps calibration.json + calibrations.json on 3-tuple key and rolls back on tamper or 8-tuple mismatch', async () => {
      const calDir = fs.mkdtempSync(path.join(os.tmpdir(), 'decision-cal-3tuple-'))
      try {
        const modelHash = 'model-hash-3tuple-v1'
        const tokSha = 'tok-sha-3tuple-v1'
        const makeBucket = (lang: string, primitive: 'choice' | 'noul', temp: number) => ({
          model_asset_hash: modelHash,
          tokenizer_sha256: tokSha,
          quant_variant: 'selective_int8',
          template_version: 'decision-tpl-v1',
          language: lang,
          primitive,
          bucket_spec: primitive === 'choice' ? 'k_2_12' : 'binary',
          schema_version: 1,
          calibration_version: 1,
          temperature: temp,
          bias_oos: primitive === 'choice' ? 0.1 : null,
          reject_threshold: 0.35,
          accept_threshold: 0.85
        })

        const v1Cal = JSON.stringify(makeBucket('zh', 'choice', 1.1))
        const v1CalSha = crypto.createHash('sha256').update(v1Cal, 'utf8').digest('hex')
        const v1Cals = JSON.stringify([
          makeBucket('zh', 'choice', 1.1),
          makeBucket('en', 'choice', 1.2),
          makeBucket('zh', 'noul', 1.3),
          makeBucket('en', 'noul', 1.4)
        ])
        const v1CalsSha = crypto.createHash('sha256').update(v1Cals, 'utf8').digest('hex')

        const updater = new DecisionCalibrationHotUpdater()
        const activated: Array<{ cal: string; cals?: string }> = []

        // 1. 首次 3 元热更成功并原子落盘 calibration.json + calibrations.json
        const res1 = await updater.hotUpdate({
          modelAssetHash: modelHash,
          calibrationSha256: v1CalSha,
          calibrationsSha256: v1CalsSha,
          calibrationDir: calDir,
          expectedBinding: {
            tokenizerSha256: tokSha,
            quantVariant: 'selective_int8',
            templateVersion: 'decision-tpl-v1',
            schemaVersion: 1
          },
          fetchCalibrationJson: async () => ({ status: 200, body: v1Cal }),
          fetchCalibrationsJson: async () => ({ status: 200, body: v1Cals }),
          onAtomicActivate: (calHash, _calBody, calsHash) => {
            activated.push({ cal: calHash, cals: calsHash })
          }
        })
        expect(res1.status).toBe('updated')
        expect(res1.activeCalibrationHash).toBe(v1CalSha)
        expect(res1.activeCalibrationsHash).toBe(v1CalsSha)
        expect(fs.existsSync(path.join(calDir, 'calibration.json'))).toBe(true)
        expect(fs.existsSync(path.join(calDir, 'calibrations.json'))).toBe(true)
        expect(activated).toEqual([{ cal: v1CalSha, cals: v1CalsSha }])

        // 2. calibrations.json SHA-256 篡改 -> 回退旧版本，不破坏磁盘
        const badCals = JSON.stringify([makeBucket('zh', 'choice', 9.9)])
        const expectedV2CalsSha = crypto
          .createHash('sha256')
          .update('expected-v2', 'utf8')
          .digest('hex')
        const res2 = await updater.hotUpdate({
          modelAssetHash: modelHash,
          calibrationSha256: v1CalSha,
          calibrationsSha256: expectedV2CalsSha,
          calibrationDir: calDir,
          fetchCalibrationJson: async () => ({ status: 200, body: v1Cal }),
          fetchCalibrationsJson: async () => ({ status: 200, body: badCals }),
          onAtomicActivate: (calHash, _calBody, calsHash) => {
            activated.push({ cal: calHash, cals: calsHash })
          }
        })
        expect(res2.status).toBe('fallback_previous')
        expect(res2.reason).toBe('calibrations_sha256_mismatch')
        expect(res2.activeCalibrationHash).toBe(v1CalSha)
        expect(res2.activeCalibrationsHash).toBe(v1CalsSha)

        // 3. calibrations.json 8 元绑定失配（bucket_spec 为非法 "2-12"）-> 回退旧版本
        const badSpecBucket = { ...makeBucket('zh', 'choice', 1.15), bucket_spec: '2-12' }
        const badSpecCals = JSON.stringify([badSpecBucket])
        const badSpecCalsSha = crypto.createHash('sha256').update(badSpecCals, 'utf8').digest('hex')
        const res3 = await updater.hotUpdate({
          modelAssetHash: modelHash,
          calibrationSha256: v1CalSha,
          calibrationsSha256: badSpecCalsSha,
          calibrationDir: calDir,
          fetchCalibrationJson: async () => ({ status: 200, body: v1Cal }),
          fetchCalibrationsJson: async () => ({ status: 200, body: badSpecCals }),
          onAtomicActivate: (calHash, _calBody, calsHash) => {
            activated.push({ cal: calHash, cals: calsHash })
          }
        })
        expect(res3.status).toBe('fallback_previous')
        expect(res3.reason).toBe('calibration_8tuple_mismatch:bucket_spec')
        expect(res3.activeCalibrationsHash).toBe(v1CalsSha)
        expect(fs.readFileSync(path.join(calDir, 'calibrations.json'), 'utf8')).toBe(v1Cals)
      } finally {
        fs.rmSync(calDir, { recursive: true, force: true })
      }
    })
  })
})
