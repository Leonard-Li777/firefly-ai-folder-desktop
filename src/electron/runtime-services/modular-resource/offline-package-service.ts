/**
 * 客户端原生离线插件包 (.ffp / .zip) 验签与导入导出服务
 *
 * 核心安全机制：
 * 1. 导出：原包原签透传导出 (Sign-Preserving Export)，不持有官方私钥，仅对已完成下载的官方内置模块生效；
 * 2. 导入：Sign-Then-Extract 严格离线流水线
 *    - 中央目录只读解析：在不解压全局文件前提下流式读取 manifest.json 与 manifest.sig；
 *    - 官方根公钥验签：使用 ROOT_ED25519_PK 强校验 Ed25519 签名，验签失败直接终止；
 *    - 两层防逃逸解压：Zip-Slip 目录逃逸断言与单文件 2GB 解压配额限制；
 *    - 落地流式校验：解压物理资产逐一核对 manifest 声明的 SHA-256；
 *    - 状态持久化：主库单事务内写入 resource_downloads 与 builtin_modules。
 */

import * as fs from 'fs'
import * as path from 'path'
import * as crypto from 'crypto'
import {
  logger,
  LogCategory,
  PluginPathResolver,
  SecurityViolationError,
  normalizeCapabilitySlot,
  DESKTOP_PLUGIN_CONTRACT_RANGE,
  evaluatePluginCompatibility
} from '@firefly/shared'
import { omniService } from '../system/omni-service'
import type { BuiltinModuleView } from '../system/modular-resource-service'
import { ModularResourceDao } from '../database/dao/modular-resource-dao'
import { fileDownloadService, safeResolveZipEntry } from '../system/file-download-service'
import { existsAsync, mkdirp } from '../../infra/fs'
import { ResourceIoDispatcher } from './bundle-extractor-dispatcher'
import type { BundleManifest } from './offline-bundle-exporter'
import {
  OfflinePackageServiceBase,
  ROOT_ED25519_PK,
  MAX_SINGLE_FILE_SIZE_BYTES,
  OfflinePackageVerificationError,
  ZipSlipSecurityError,
  verifyManifestSignature
} from './offline-package-base'
import type { OfflinePackageManifest, IOfflinePackageHostService } from './offline-package-base'

export {
  ROOT_ED25519_PK,
  MAX_SINGLE_FILE_SIZE_BYTES,
  OfflinePackageVerificationError,
  ZipSlipSecurityError,
  signManifest,
  verifyManifestSignature,
  computeFileSha256
} from './offline-package-base'
export type { OfflinePackageManifest, IOfflinePackageHostService } from './offline-package-base'

export class OfflinePackageService extends OfflinePackageServiceBase {
  private static instance: OfflinePackageService | null = null

  static getInstance(service?: IOfflinePackageHostService): OfflinePackageService {
    if (!OfflinePackageService.instance) {
      OfflinePackageService.instance = new OfflinePackageService(service)
    }
    return OfflinePackageService.instance
  }

  /**
   * 标准化解析单模块 manifest.json（兼容 { module: { module_id } } 与扁平 { id } 结构）
   */
  private parseNormalizedModuleManifest(
    rawBytes: Buffer,
    expectedModuleId?: string
  ): {
    moduleId: string
    name: string
    version: string
    capability_slot?: string
    slot_policy?: string
    backend_type?: string
    resources: OfflinePackageManifest['resources']
  } {
    const parsed = JSON.parse(rawBytes.toString('utf-8')) as Record<string, any>
    const modBlock = parsed.module && typeof parsed.module === 'object' ? parsed.module : parsed
    const moduleId = String(modBlock.module_id ?? modBlock.id ?? '').trim()
    if (!moduleId) {
      throw new Error('manifest.json 中未定义 module_id')
    }
    if (expectedModuleId && moduleId !== expectedModuleId) {
      throw new OfflinePackageVerificationError(
        `模块身份不匹配：预期 ${expectedModuleId}，清单声明为 ${moduleId}`
      )
    }
    return {
      moduleId,
      name: String(modBlock.name ?? moduleId),
      version: String(modBlock.version ?? '1.0.0'),
      capability_slot: modBlock.capability_slot,
      slot_policy: modBlock.slot_policy,
      backend_type: modBlock.backend_type,
      resources: Array.isArray(parsed.resources) ? parsed.resources : []
    }
  }

  /**
   * 导入全量离线总包 (bundle.manifest.json + modules/<id>/...)
   */
  private async importFullOfflineBundle(
    archivePath: string,
    readSmallEntry: (entryName: string) => Promise<Buffer | null>,
    options?: {
      rootPublicKey?: string
      preferredEngineId?: string
      autoActivateModuleIds?: string[]
      onProgress?: (event: {
        stage: 'verifying' | 'extracting' | 'committing' | 'completed'
        fileName: string
        percentage: number
      }) => void
    }
  ): Promise<BuiltinModuleView> {
    const fileName = path.basename(archivePath)
    const emitProgress = (
      stage: 'verifying' | 'extracting' | 'committing' | 'completed',
      percentage: number
    ) => {
      try {
        options?.onProgress?.({ stage, fileName, percentage })
      } catch {}
    }

    emitProgress('verifying', 15)
    const bundleManifestBuf = await readSmallEntry('bundle.manifest.json')
    if (!bundleManifestBuf) {
      throw new Error('离线总包损坏：缺少 bundle.manifest.json')
    }

    const bundleManifest = JSON.parse(bundleManifestBuf.toString('utf-8')) as BundleManifest
    if (
      bundleManifest.bundle_type !== 'full_offline_bundle' ||
      !Array.isArray(bundleManifest.modules) ||
      bundleManifest.modules.length === 0
    ) {
      throw new Error('离线总包格式无效：bundle.manifest.json 缺少有效的 modules 清单')
    }

    const pubKey = options?.rootPublicKey ?? ROOT_ED25519_PK
    const seenModuleIds = new Set<string>()
    const service = this.getService()
    const pluginsRootDir = service.getPluginsRootDir()

    const verifiedModules: Array<{
      rawManifestBytes: Buffer
      sigHex: string
      meta: ReturnType<OfflinePackageService['parseNormalizedModuleManifest']>
    }> = []

    // 阶段 1：Sign-Then-Extract —— 在写入任何资产前先对全量模块清单执行 Ed25519 验签与路径安全校验
    for (const item of bundleManifest.modules) {
      const modId = String(item.module_id || '').trim()
      if (!modId || seenModuleIds.has(modId)) {
        throw new Error(`离线总包清单存在非法或重复模块 ID: ${item.module_id}`)
      }
      seenModuleIds.add(modId)

      const rawManifestBytes = await readSmallEntry(`modules/${modId}/manifest.json`)
      const sigBuf = await readSmallEntry(`modules/${modId}/manifest.sig`)
      if (!rawManifestBytes || !sigBuf) {
        throw new Error(`离线总包损坏：模块 ${modId} 缺少 manifest.json 或 manifest.sig`)
      }

      if (item.manifest_sha256) {
        const actualManifestSha = crypto
          .createHash('sha256')
          .update(rawManifestBytes)
          .digest('hex')
          .toLowerCase()
        if (actualManifestSha !== item.manifest_sha256.trim().toLowerCase()) {
          throw new OfflinePackageVerificationError(
            `离线总包损坏：模块 ${modId} 清单哈希与索引声明不一致`
          )
        }
      }

      const sigHex = sigBuf.toString('utf-8').trim()
      if (!verifyManifestSignature(rawManifestBytes, sigHex, pubKey)) {
        throw new OfflinePackageVerificationError(
          `官方公钥验签失败：模块 ${modId} 的离线安装包已被篡改或非官方授权签名`
        )
      }

      // v2.5 §3.5 离线总包导入单向兼容闸门（签名载荷内校验，Fail-Closed Forward）
      const rawParsed = JSON.parse(rawManifestBytes.toString('utf-8')) as Record<string, unknown>
      const rawMod = (rawParsed.module || rawParsed) as Record<string, unknown>
      const runtimeDesktopVer =
        process.env.FIREFLY_DESKTOP_VERSION ||
        (require('electron')?.app?.getVersion?.() as string | undefined) ||
        '4.0.2'
      const modCompat = evaluatePluginCompatibility(
        runtimeDesktopVer,
        DESKTOP_PLUGIN_CONTRACT_RANGE,
        {
          manifest_version: (rawParsed.manifest_version ?? rawParsed.version_schema ?? 1) as number,
          min_desktop_version: (rawMod.min_desktop_version ?? rawParsed.min_desktop_version) as
            string | undefined,
          plugin_contract_version: (rawMod.plugin_contract_version ??
            rawParsed.plugin_contract_version) as number | undefined
        },
        'runtime'
      )
      if (!modCompat.compatible) {
        throw new OfflinePackageVerificationError(
          `[${modCompat.code}] 当前软件版本过低，请先更新软件后再导入此离线资源包 (${modId})`
        )
      }

      const meta = this.parseNormalizedModuleManifest(rawManifestBytes, modId)
      for (const res of meta.resources) {
        try {
          safeResolveZipEntry(process.cwd(), res.target_local_path)
          PluginPathResolver.resolvePhysicalPathForRoot(pluginsRootDir, res.target_local_path)
        } catch (err) {
          if (err instanceof SecurityViolationError || err instanceof ZipSlipSecurityError) {
            throw new ZipSlipSecurityError(
              `检测到潜在的 Zip-Slip 目录逃逸路径: ${res.target_local_path}`
            )
          }
          throw new ZipSlipSecurityError(
            `检测到潜在的 Zip-Slip 目录逃逸路径: ${res.target_local_path}`
          )
        }
      }

      verifiedModules.push({ rawManifestBytes, sigHex, meta })
    }

    const stagingDir = path.join(
      pluginsRootDir,
      '_staging',
      `bundle.import-${Date.now()}-${Math.random().toString(36).substring(7)}`
    )

    try {
      await mkdirp(stagingDir)

      // 阶段 2：流式解压至临时暂存目录
      emitProgress('extracting', 40)
      await this.extractArchiveStreamingToStaging(archivePath, stagingDir)

      // 阶段 3 & 4：全包暂存校验 -> 原子切换与清单写入 -> 数据库单事务提交（任一步失败全批逆序回滚）
      emitProgress('committing', 75)
      let autoActivatedSlotModuleId: string | null = null
      let primaryBaseEngineId: string | null = null

      const precomputedResourceBytes = new Map<string, number>()
      for (const { meta } of verifiedModules) {
        for (const res of meta.resources) {
          if (precomputedResourceBytes.has(res.resource_id)) continue
          const absPath = service.resolvePhysicalPath(res.target_local_path)
          if (await existsAsync(absPath)) {
            const sizeRes = await ResourceIoDispatcher.run({
              type: 'COMPUTE_PATH_BYTES',
              targetPath: absPath
            })
            precomputedResourceBytes.set(res.resource_id, sizeRes.bytes ?? res.size ?? 0)
          } else {
            precomputedResourceBytes.set(res.resource_id, res.size ?? 0)
          }
        }
      }

      // 在实际提交回调执行时同步解析 db 并绑定同库 DAO，彻底消除跨 await 遭遇无库暂存库交接关闭的竞态
      const commitDbTx = () => {
        const db = service.getDb()
        const dao =
          typeof (db as any)?.prepare === 'function' ? new ModularResourceDao(db) : service.getDao()
        const tx = db.transaction(() => {
          const upsertedResources = new Set<string>()
          for (const { meta } of verifiedModules) {
            for (const res of meta.resources) {
              if (upsertedResources.has(res.resource_id)) continue
              upsertedResources.add(res.resource_id)
              const bytes = precomputedResourceBytes.get(res.resource_id) ?? res.size ?? 0
              dao.resources.createOrGetTaskSync({
                resource_id: res.resource_id,
                asset_name: res.asset_name,
                target_local_path: res.target_local_path,
                active_source_key: 'auto',
                download_state: 'completed',
                expected_bytes: bytes,
                expected_sha256: res.expected_sha256 ?? ''
              })
              dao.resources.markVerifiedSync(res.resource_id, true, res.expected_sha256)
            }
          }

          // 检查当前是否已有激活的基础语义引擎（统一归一化别名槽位防止击穿 ux_exclusive_active_slot）
          const activeBaseEmbedding = dao.modules.findActiveBySlotSync('base_embedding')

          // 预先选出本次导入中应激活的基础检索引擎（避免同槽位双活触发 ux_exclusive_active_slot）
          const baseCandidates = verifiedModules.filter(({ meta }) => {
            const existingMod = dao.modules.findByIdSync(meta.moduleId)
            const slot = normalizeCapabilitySlot(
              meta.capability_slot ?? existingMod?.capability_slot ?? 'general'
            )
            return slot === 'base_embedding'
          })

          let chosenAutoActivateId: string | null = null
          if (baseCandidates.length > 0) {
            const preferred = options?.preferredEngineId
              ? baseCandidates.find(c => c.meta.moduleId === options.preferredEngineId)
              : undefined
            const fallbackDefault =
              baseCandidates.find(c => c.meta.moduleId === 'engine_gemma_unified') ??
              baseCandidates[0]
            primaryBaseEngineId = (preferred ?? fallbackDefault).meta.moduleId

            if (!activeBaseEmbedding) {
              chosenAutoActivateId = primaryBaseEngineId
            } else {
              primaryBaseEngineId = activeBaseEmbedding.id
            }
          }

          for (const { meta } of verifiedModules) {
            const existingMod = dao.modules.findByIdSync(meta.moduleId)
            const slot = normalizeCapabilitySlot(
              meta.capability_slot ?? existingMod?.capability_slot ?? 'general'
            )
            const policy = meta.slot_policy ?? existingMod?.slot_policy ?? 'multi_active'
            const backend = (meta.backend_type ?? existingMod?.backend_type ?? 'builtin') as any

            let targetInstallState =
              existingMod?.install_state === 'active' ? 'active' : 'installed_inactive'
            const shouldAutoActivate =
              chosenAutoActivateId === meta.moduleId ||
              Boolean(options?.autoActivateModuleIds?.includes(meta.moduleId))
            if (shouldAutoActivate) {
              targetInstallState = 'active'
              if (chosenAutoActivateId === meta.moduleId) {
                autoActivatedSlotModuleId = meta.moduleId
              }
            }

            dao.modules.upsertModuleSync({
              id: meta.moduleId,
              version: meta.version,
              capability_slot: slot as any,
              slot_policy: policy as any,
              backend_type: backend,
              install_state: targetInstallState as any,
              user_config: existingMod?.user_config ?? null,
              user_consent: existingMod?.user_consent ?? 0
            })

            for (const res of meta.resources) {
              dao.resources.bindResourceToModuleSync(meta.moduleId, res.resource_id)
            }
          }
        })
        tx()
      }

      await this.materializeAndCommitBatch(
        service,
        stagingDir,
        verifiedModules.map(({ rawManifestBytes, sigHex, meta }) => ({
          moduleId: meta.moduleId,
          rawManifestBytes,
          sigHex,
          resources: meta.resources
        })),
        commitDbTx
      )

      if (autoActivatedSlotModuleId) {
        await service.notifyRuntimePluginTopologyChanged?.({
          moduleId: autoActivatedSlotModuleId,
          reason: 'offline_bundle_import',
          restartPolicy: 'ensure-running'
        })
      } else {
        await omniService?.reloadVisualAssets?.().catch(() => {})
      }

      const returnModuleId = primaryBaseEngineId ?? verifiedModules[0].meta.moduleId
      emitProgress('completed', 100)
      logger.info(
        LogCategory.SYSTEM,
        `[OfflinePackage] 离线总包导入成功 (共 ${verifiedModules.length} 个模块, 主返回=${returnModuleId})`
      )
      return service.getModule(returnModuleId)!
    } finally {
      if (await existsAsync(stagingDir)) {
        try {
          await ResourceIoDispatcher.run({ type: 'REMOVE_DIR', targetPath: stagingDir })
        } catch {}
      }
    }
  }

  /**
   * 导入离线插件包 / 离线总包 (.ffp / .zip)
   *
   * 严格遵循 Sign-Then-Extract 流水线：
   * 1. 掐断在线下载流；
   * 2. 识别全量离线总包 (bundle.manifest.json) 或单模块包，读取清单与 manifest.sig 并执行 Ed25519 验签；
   * 3. Zip-Slip 路径逃逸断言与 2GB 配额检查；
   * 4. 解压至临时目录并比对各资源 SHA-256；
   * 5. 原子移动并单事务持久化入库。
   */
  async importOfflinePackage(
    archivePath: string,
    options?: {
      rootPublicKey?: string
      preferredEngineId?: string
      autoActivateModuleIds?: string[]
      onProgress?: (event: {
        stage: 'verifying' | 'extracting' | 'committing' | 'completed'
        fileName: string
        percentage: number
      }) => void
    }
  ): Promise<BuiltinModuleView> {
    if (!fs.existsSync(archivePath)) {
      throw new Error(`离线插件包文件不存在: ${archivePath}`)
    }

    const fileName = path.basename(archivePath)
    const emitProgress = (
      stage: 'verifying' | 'extracting' | 'committing' | 'completed',
      percentage: number
    ) => {
      try {
        options?.onProgress?.({ stage, fileName, percentage })
      } catch {}
    }

    // 阶段 0：离线导入互斥，掐断后台在途下载网络流
    try {
      fileDownloadService.abortAll()
    } catch {}

    emitProgress('verifying', 15)

    const inspected = await this.inspectArchiveMetadata(archivePath)
    if (inspected.isFullBundle) {
      return await this.importFullOfflineBundle(archivePath, inspected.readSmallEntry, options)
    }

    const fileBuffer = fs.readFileSync(archivePath)
    const { default: JSZip } = await import('jszip')
    const zip = await JSZip.loadAsync(fileBuffer, {
      decodeFileName: (bytes: string[] | Buffer | Uint8Array) =>
        Array.isArray(bytes)
          ? Buffer.from(
              bytes.map(b => (typeof b === 'number' ? (b as number) : parseInt(b, 10)))
            ).toString('utf-8')
          : Buffer.from(bytes).toString('utf-8')
    })

    // 阶段 1：中央目录只读解析
    const manifestFile = zip.file('manifest.json')
    const sigFile = zip.file('manifest.sig')
    if (!manifestFile || !sigFile) {
      throw new Error(
        '离线插件包损坏：缺少 bundle.manifest.json 或 manifest.json / manifest.sig 元数据文件'
      )
    }

    const manifestBuffer = await manifestFile.async('nodebuffer')
    const sigHex = (await sigFile.async('nodebuffer')).toString('utf-8').trim()

    // 阶段 2：官方根公钥验签 (Ed25519)
    const pubKey = options?.rootPublicKey ?? ROOT_ED25519_PK
    const isValid = verifyManifestSignature(manifestBuffer, sigHex, pubKey)
    if (!isValid) {
      throw new OfflinePackageVerificationError(
        '官方公钥验签失败：离线安装包已被篡改或非官方授权签名'
      )
    }

    // v2.5 §3.5 单插件包导入单向兼容闸门（Fail-Closed Forward）
    const rawSingleParsed = JSON.parse(manifestBuffer.toString('utf-8')) as Record<string, unknown>
    const rawSingleMod = (rawSingleParsed.module || rawSingleParsed) as Record<string, unknown>
    const singleDesktopVer =
      process.env.FIREFLY_DESKTOP_VERSION ||
      (require('electron')?.app?.getVersion?.() as string | undefined) ||
      '4.0.2'
    const singleCompat = evaluatePluginCompatibility(
      singleDesktopVer,
      DESKTOP_PLUGIN_CONTRACT_RANGE,
      {
        manifest_version: (rawSingleParsed.manifest_version ??
          rawSingleParsed.version_schema ??
          1) as number,
        min_desktop_version: (rawSingleMod.min_desktop_version ??
          rawSingleParsed.min_desktop_version) as string | undefined,
        plugin_contract_version: (rawSingleMod.plugin_contract_version ??
          rawSingleParsed.plugin_contract_version) as number | undefined
      },
      'runtime'
    )
    if (!singleCompat.compatible) {
      throw new OfflinePackageVerificationError(
        `[${singleCompat.code}] 当前软件版本过低，请先更新软件后再导入此插件包`
      )
    }

    const manifestMeta = this.parseNormalizedModuleManifest(manifestBuffer)
    const moduleId = manifestMeta.moduleId

    // Zip-Slip 前置校验：统一调用 safeResolveZipEntry 校验 manifest.resources 中声明的 target_local_path
    for (const res of manifestMeta.resources) {
      try {
        safeResolveZipEntry(process.cwd(), res.target_local_path)
      } catch {
        throw new ZipSlipSecurityError(
          `检测到潜在的 Zip-Slip 目录逃逸路径: ${res.target_local_path}`
        )
      }
    }

    const service = this.getService()
    const pluginsRootDir = service.getPluginsRootDir()
    const stagingDir = path.join(
      pluginsRootDir,
      '_staging',
      `${moduleId}.import-${Date.now()}-${Math.random().toString(36).substring(7)}`
    )

    try {
      fs.mkdirSync(stagingDir, { recursive: true })

      // 阶段 3：两层防逃逸解压与 2GB 限制
      emitProgress('extracting', 40)
      const entries = Object.keys(zip.files)
      for (const entryName of entries) {
        const entry = zip.files[entryName]
        if (entry.dir) continue

        // 统一使用 safeResolveZipEntry 进行安全路径解析与防逃逸拦截
        let outPath: string
        try {
          outPath = safeResolveZipEntry(stagingDir, entryName)
        } catch {
          throw new ZipSlipSecurityError(`路径解析超出目标解压目录或非法路径注入: ${entryName}`)
        }

        // 解压单文件大小配额检查
        const entryBuffer = await entry.async('nodebuffer')
        if (entryBuffer.length > MAX_SINGLE_FILE_SIZE_BYTES) {
          throw new Error(`单文件超出 2GB 解压配额限制: ${entryName} (${entryBuffer.length} bytes)`)
        }

        const entryDir = path.dirname(outPath)
        if (!fs.existsSync(entryDir)) {
          fs.mkdirSync(entryDir, { recursive: true })
        }
        fs.writeFileSync(outPath, entryBuffer)
      }

      // 阶段 4, 5 & 6：暂存校验 -> 原子切换与清单写入 -> 数据库单事务持久化（任一步失败逆序回滚）
      emitProgress('committing', 75)
      let autoActivatedSlotModuleId: string | null = null

      const precomputedSingleBytes = new Map<string, number>()
      for (const res of manifestMeta.resources) {
        const absPath = service.resolvePhysicalPath(res.target_local_path)
        if (await existsAsync(absPath)) {
          const sizeRes = await ResourceIoDispatcher.run({
            type: 'COMPUTE_PATH_BYTES',
            targetPath: absPath
          })
          precomputedSingleBytes.set(res.resource_id, sizeRes.bytes ?? res.size ?? 0)
        } else {
          precomputedSingleBytes.set(res.resource_id, res.size ?? 0)
        }
      }

      // 在实际提交回调执行时同步解析 db 并绑定同库 DAO，彻底消除跨 await 遭遇无库暂存库交接关闭的竞态
      const commitDbTx = () => {
        const db = service.getDb()
        const dao =
          typeof (db as any)?.prepare === 'function' ? new ModularResourceDao(db) : service.getDao()
        const tx = db.transaction(() => {
          // 1. 写入/更新 resource_downloads
          for (const res of manifestMeta.resources) {
            const bytes = precomputedSingleBytes.get(res.resource_id) ?? res.size ?? 0
            dao.resources.createOrGetTaskSync({
              resource_id: res.resource_id,
              asset_name: res.asset_name,
              target_local_path: res.target_local_path,
              active_source_key: 'auto',
              download_state: 'completed',
              expected_bytes: bytes,
              expected_sha256: res.expected_sha256 ?? ''
            })
            dao.resources.markVerifiedSync(res.resource_id, true, res.expected_sha256)
          }

          // 2. 写入/更新 builtin_modules（入口强制归一化能力槽位，防止别名击穿 ux_exclusive_active_slot）
          const existingMod = dao.modules.findByIdSync(moduleId)
          const slot = normalizeCapabilitySlot(
            manifestMeta.capability_slot ?? existingMod?.capability_slot ?? 'general'
          )
          const policy = manifestMeta.slot_policy ?? existingMod?.slot_policy ?? 'multi_active'
          const backend = (manifestMeta.backend_type ??
            existingMod?.backend_type ??
            'builtin') as any

          // 决定初始安装状态：
          // 若为 base_embedding 且当前系统没有任何已激活的基础引擎，则自动激活
          let targetInstallState =
            existingMod?.install_state === 'active' ? 'active' : 'installed_inactive'
          if (slot === 'base_embedding') {
            const activeEngine = dao.modules.findActiveBySlotSync('base_embedding')
            if (!activeEngine) {
              targetInstallState = 'active'
              autoActivatedSlotModuleId = moduleId
            }
          }

          dao.modules.upsertModuleSync({
            id: moduleId,
            version: manifestMeta.version,
            capability_slot: slot as any,
            slot_policy: policy as any,
            backend_type: backend,
            install_state: targetInstallState as any,
            user_config: existingMod?.user_config ?? null,
            user_consent: existingMod?.user_consent ?? 0
          })

          // 3. 关联 module_resource_downloads (两表记录均已就绪，满足外键约束)
          for (const res of manifestMeta.resources) {
            dao.resources.bindResourceToModuleSync(moduleId, res.resource_id)
          }
        })
        tx()
      }

      await this.materializeAndCommitBatch(
        service,
        stagingDir,
        [
          {
            moduleId,
            rawManifestBytes: manifestBuffer,
            sigHex,
            resources: manifestMeta.resources
          }
        ],
        commitDbTx
      )

      if (autoActivatedSlotModuleId) {
        await service.notifyRuntimePluginTopologyChanged?.({
          moduleId: autoActivatedSlotModuleId,
          reason: 'offline_bundle_import',
          restartPolicy: 'ensure-running'
        })
      } else {
        await omniService?.reloadVisualAssets?.().catch(() => {})
      }

      emitProgress('completed', 100)
      logger.info(LogCategory.SYSTEM, `[OfflinePackage] 离线插件包导入成功: ${moduleId}`)
      return service.getModule(moduleId)!
    } finally {
      // 清理临时 staging 目录
      if (await existsAsync(stagingDir)) {
        try {
          await ResourceIoDispatcher.run({ type: 'REMOVE_DIR', targetPath: stagingDir })
        } catch {}
      }
    }
  }
}

export const offlinePackageService = OfflinePackageService.getInstance()
