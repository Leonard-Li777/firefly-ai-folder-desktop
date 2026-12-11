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
import * as yauzl from 'yauzl'
import {
  logger,
  LogCategory,
  PluginPathResolver,
  normalizeForCache,
  maskSensitiveInfo,
  aggregateOfflineCompatStates,
  getOfflineImportUserErrorMessage,
  getPlainResourceDisplayName,
  mapDiagnosticToOfflineImportErrorCode,
  BUILTIN_MODULE_CATALOG_META,
  compareSemver,
  type OfflineImportCompatState,
  type OfflineImportOutdatedResource,
  type OfflineImportRejection,
  type OfflineImportUserErrorCode,
  type PendingApplyMeta,
  type PluginAdmissionPurpose,
  type PreflightItemResult,
  type VisualVocabHashPolicy
} from '@firefly/shared'
import {
  isVisualVocabPluginResource,
  isWindowsBusyError,
  renameDirWithRetry,
  stagePendingApplyDirectory,
  verifyStagedVisualVocabDir,
  writeBasicReadyMarkerCleaningLegacy,
  writePluginReadyMarkerWithVisualVocab,
  type VerifyVisualVocabResult
} from '../system/visual-vocab-txn'
import {
  PreflightBatchError,
  buildPreflightBatchRequest,
  runPreflightBatch,
  type PreflightBatchFn
} from './preflight-batch-client'
import { pluginAdmissionMutex, type PluginAdmissionLockToken } from './plugin-admission-mutex'
import { omniService } from '../system/omni-service'
import type { Database } from 'better-sqlite3'
import type { ModularResourceDao } from '../database/dao/modular-resource-dao'
import type { BuiltinModuleView, TopologyChangeNotificationOptions } from '../system/types'
import { safeResolveZipEntry, safeExtractZip } from '../system/file-download-service'
import { computeFileStreamSha256, computeResourceDirSha256 } from './deterministic-hasher'
import { mkdirp } from '../../infra/fs'
import { ResourceIoDispatcher } from './bundle-extractor-dispatcher'

/**
 * 官方 Ed25519 根公钥常量 (SPKI PEM 格式)
 */
export const ROOT_ED25519_PK = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAQ+anExlPLilrSWg/STA/1xXijaBj5DuoPS63yYc5st4=
-----END PUBLIC KEY-----`

/**
 * 单文件解压配额限制 (2GB)
 */
export const MAX_SINGLE_FILE_SIZE_BYTES = 2 * 1024 * 1024 * 1024

/**
 * 签名/兼容校验失败异常（携带收敛 6 态对外动作导向错误码，v1.9 §3.1）
 */
export class OfflinePackageVerificationError extends Error {
  public readonly userErrorCode: OfflineImportUserErrorCode
  public readonly diagnosticCode?: string

  constructor(
    message: string,
    userErrorCode: OfflineImportUserErrorCode = 'PACKAGE_CORRUPT_OR_TAMPERED',
    diagnosticCode?: string
  ) {
    super(maskSensitiveInfo(message))
    this.name = 'OfflinePackageVerificationError'
    this.userErrorCode = userErrorCode
    this.diagnosticCode = diagnosticCode
  }
}

/**
 * 将任意离线导入异常收敛为 6 态 `OfflineImportRejection`（大白话脱敏，零内部代号泄露）
 */
export function toOfflineImportRejection(err: unknown): OfflineImportRejection {
  if (err instanceof OfflinePackageVerificationError) {
    return {
      ok: false,
      userErrorCode: err.userErrorCode,
      userMessage: getOfflineImportUserErrorMessage(err.userErrorCode),
      diagnosticCode: err.diagnosticCode
    }
  }
  if (err instanceof PreflightBatchError) {
    return {
      ok: false,
      userErrorCode: err.userErrorCode,
      userMessage: getOfflineImportUserErrorMessage(err.userErrorCode),
      diagnosticCode: err.diagnosticCode
    }
  }
  const code = (err as { code?: string; userErrorCode?: OfflineImportUserErrorCode } | null)
    ?.userErrorCode
  if (code) {
    return {
      ok: false,
      userErrorCode: code,
      userMessage: getOfflineImportUserErrorMessage(code),
      diagnosticCode: (err as { code?: string })?.code
    }
  }
  const rawCode = (err as { code?: string } | null)?.code
  const mapped = mapDiagnosticToOfflineImportErrorCode(rawCode)
  return {
    ok: false,
    userErrorCode: mapped,
    userMessage: getOfflineImportUserErrorMessage(mapped),
    diagnosticCode: rawCode
  }
}

/**
 * Zip Slip 逃逸安全异常
 */
export class ZipSlipSecurityError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ZipSlipSecurityError'
  }
}

export interface OfflinePackageManifest {
  version: number
  created_at: string
  module: {
    module_id: string
    name: string
    version: string
    capability_slot?: string
    slot_policy?: string
    backend_type?: string
    description?: string
    author?: string
    tags?: string[]
    contributes?: any
  }
  resources: Array<{
    resource_id: string
    asset_name: string
    target_local_path: string
    expected_sha256?: string
    size?: number
  }>
}

/**
 * 使用 Ed25519 签名 manifest（调用方必须显式传入签名私钥，严禁内置默认测试私钥）
 */
export function signManifest(manifestContent: string | Buffer, privateKeyPem: string): string {
  if (!privateKeyPem || !privateKeyPem.trim()) {
    throw new OfflinePackageVerificationError('签名失败：必须显式提供 Ed25519 私钥')
  }
  const data = Buffer.isBuffer(manifestContent)
    ? manifestContent
    : Buffer.from(manifestContent, 'utf-8')
  const sig = crypto.sign(null, data, privateKeyPem)
  return sig.toString('hex')
}

/**
 * 使用 Ed25519 验签 manifest
 */
export function verifyManifestSignature(
  manifestContent: string | Buffer,
  signatureHex: string,
  publicKeyPem: string = ROOT_ED25519_PK
): boolean {
  try {
    const data = Buffer.isBuffer(manifestContent)
      ? manifestContent
      : Buffer.from(manifestContent, 'utf-8')
    const sig = Buffer.from(signatureHex.trim(), 'hex')
    return crypto.verify(null, data, publicKeyPem, sig)
  } catch (err) {
    logger.warn(LogCategory.SYSTEM, '[OfflinePackage] Ed25519 签名验证内部异常:', err)
    return false
  }
}

interface PreparedResourceMaterialization {
  moduleId: string
  moduleVersion: string
  resource: OfflinePackageManifest['resources'][number]
  targetPhysicalPath: string
  preparedPath: string
  backupPath: string
  isVisual: boolean
  verifyRes?: VerifyVisualVocabResult
}

export interface MaterializeAndCommitOptions {
  /** 视觉词表哈希校验策略，离线手动导入默认为 allow_outdated_offline */
  hashPolicy?: VisualVocabHashPolicy
  /** 准入用途，默认 manual-import */
  purpose?: PluginAdmissionPurpose
  /** 测试接缝：批量预检执行器 */
  preflightFn?: PreflightBatchFn
  /** 顶层已持有的互斥锁令牌 */
  lockToken?: PluginAdmissionLockToken
  /** Windows EBUSY 时是否落盘 .pending-apply，默认 true */
  deferOnBusy?: boolean
  /** 写入 .pending-apply 的构建指纹 */
  preflightBuildId?: string
  /** 单个资源成功落盘并提交 DB 后的回调（用于同临界区显式 invalidate） */
  onResourceCommitted?: (resourceId: string) => void
  /** 测试接缝：注入目录重命名函数（用于模拟 Windows EBUSY/EPERM） */
  renameDirFn?: (src: string, dst: string) => Promise<void>
}

export interface MaterializeAndCommitResult {
  compatState: 'current' | 'compatible_outdated'
  outdatedResources: OfflineImportOutdatedResource[]
  deferredApply: boolean
  pendingResourceIds: string[]
}

interface CommittedSwapRecord {
  prepared: PreparedResourceMaterialization
  movedExistingToBackup: boolean
  movedPreparedToTarget: boolean
}

interface ManifestBackupRecord {
  dir: string
  dirExisted: boolean
  prevManifest: Buffer | null
  prevSig: string | null
}

/**
 * Windows 先清后移防 EEXIST 安全回滚：优先 rename 至 .failed-* 腾出正式路径，再恢复旧备份
 */
async function rollbackSwappedTargetPath(
  targetPhysicalPath: string,
  backupPath: string,
  movedPreparedToTarget: boolean,
  movedExistingToBackup: boolean,
  resourceId: string
): Promise<void> {
  if (movedPreparedToTarget && fs.existsSync(targetPhysicalPath)) {
    const failedPath = `${targetPhysicalPath}.failed-${process.pid}-${Date.now()}`
    let cleared = false
    try {
      await renameDirWithRetry(targetPhysicalPath, failedPath)
      cleared = true
      try {
        fs.rmSync(failedPath, { recursive: true, force: true })
      } catch (cleanErr) {
        logger.warn(
          LogCategory.SYSTEM,
          `[OfflinePackage] 清理失败临时目录残留告警 (${resourceId}): ${failedPath}`,
          cleanErr
        )
      }
    } catch {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          fs.rmSync(targetPhysicalPath, { recursive: true, force: true })
          cleared = !fs.existsSync(targetPhysicalPath)
          if (cleared) break
        } catch {
          await new Promise(resolve => setTimeout(resolve, 40 * (attempt + 1)))
        }
      }
    }
    if (!cleared && fs.existsSync(targetPhysicalPath)) {
      logger.error(
        LogCategory.SYSTEM,
        `[OfflinePackage] 回滚清理异常资产未能腾空目标路径 (${resourceId}): ${targetPhysicalPath}`
      )
    }
  }

  if (movedExistingToBackup && fs.existsSync(backupPath)) {
    if (fs.existsSync(targetPhysicalPath)) {
      logger.error(
        LogCategory.SYSTEM,
        `[OfflinePackage] 回滚中止：目标路径非空无法还原旧资产 (${resourceId})，旧备份保留于 ${backupPath}`
      )
      return
    }
    try {
      await renameDirWithRetry(backupPath, targetPhysicalPath)
    } catch (restoreErr) {
      logger.error(
        LogCategory.SYSTEM,
        `[OfflinePackage] 回滚恢复旧资产失败 (${resourceId}, ${backupPath} -> ${targetPhysicalPath}):`,
        restoreErr
      )
    }
  }
}

/**
 * 计算文件的 SHA-256
 */
export function computeFileSha256(filePath: string): string {
  const hash = crypto.createHash('sha256')
  const data = fs.readFileSync(filePath)
  hash.update(data)
  return hash.digest('hex')
}

export interface IOfflinePackageHostService {
  getDao(): ModularResourceDao
  getDb(): Database
  getPluginsRootDir(): string
  resolvePhysicalPath(targetLocalPath: string): string
  getModule(moduleId: string): BuiltinModuleView | null
  notifyRuntimePluginTopologyChanged?(
    reasonOrOpts?: string | TopologyChangeNotificationOptions
  ): Promise<void>
  withSlotMutex?<T>(slot: string, fn: () => Promise<T>): Promise<T>
}

export class OfflinePackageServiceBase {
  protected serviceProvider?: () => IOfflinePackageHostService
  protected serviceInstance?: IOfflinePackageHostService

  constructor(serviceOrProvider?: IOfflinePackageHostService | (() => IOfflinePackageHostService)) {
    if (typeof serviceOrProvider === 'function') {
      this.serviceProvider = serviceOrProvider
    } else if (serviceOrProvider) {
      this.serviceInstance = serviceOrProvider
    }
  }

  protected getService(): IOfflinePackageHostService {
    if (this.serviceInstance) return this.serviceInstance
    if (this.serviceProvider) return this.serviceProvider()
    const { modularResourceService } = require('../system/modular-resource-service')
    return modularResourceService
  }

  /**
   * 导出离线插件包 (.ffp / .zip)
   *
   * 规范要求：
   * 1. 仅对所有绑定的物理资源均处于 completed 状态的模块生效；
   * 2. 原包原签透传：优先复用 modules/_shared/<module_id>/manifest.sig，若为测试环境或没有原版签名可允许传入测试私钥签名。
   */
  async exportOfflinePackage(
    moduleId: string,
    targetFilePath: string,
    options?: {
      signerPrivateKey?: string
    }
  ): Promise<string> {
    const service = this.getService()
    const dao = service.getDao()
    const mod = dao.modules.findByIdSync(moduleId)
    if (!mod) {
      throw new Error(`未找到模块定义: ${moduleId}`)
    }

    const boundResources = dao.resources.findResourcesByModuleSync(moduleId)
    if (boundResources.length === 0) {
      throw new Error(`模块未关联任何物理资源: ${moduleId}`)
    }

    // 检查是否所有绑定的物理资源均处于 completed 状态
    for (const res of boundResources) {
      if (res.download_state !== 'completed') {
        throw new Error(
          `模块绑定的资源尚未完成下载 (${res.resource_id}: ${res.download_state})，无法导出`
        )
      }
      const absPath = service.resolvePhysicalPath(res.target_local_path)
      if (!fs.existsSync(absPath)) {
        throw new Error(`资源物理文件不存在: ${absPath}`)
      }
    }

    const { default: JSZip } = await import('jszip')
    const zip = new JSZip()
    const pluginsRootDir = service.getPluginsRootDir()
    const ssotManifestDir = PluginPathResolver.getModuleManifestDirForRoot(pluginsRootDir, moduleId)
    const legacyManifestDir = path.join(pluginsRootDir, '_shared', moduleId)
    const moduleManifestDir = fs.existsSync(path.join(ssotManifestDir, 'manifest.sig'))
      ? ssotManifestDir
      : legacyManifestDir

    // 构建 Manifest
    const manifest: OfflinePackageManifest = {
      version: 1,
      created_at: new Date().toISOString(),
      module: {
        module_id: mod.id,
        name: (mod as any).name ?? mod.id,
        version: mod.version,
        capability_slot: mod.capability_slot ?? undefined,
        slot_policy: mod.slot_policy ?? undefined,
        backend_type: mod.backend_type ?? undefined,
        description: (mod as any).description ?? undefined,
        author: (mod as any).author_name ?? undefined,
        tags: (mod as any).tags ? JSON.parse((mod as any).tags) : undefined,
        contributes: (mod as any).contributes ?? undefined
      },
      resources: boundResources.map(res => ({
        resource_id: res.resource_id,
        asset_name: res.asset_name,
        target_local_path: res.target_local_path,
        expected_sha256: res.expected_sha256 ?? undefined,
        size: res.expected_bytes ?? undefined
      }))
    }

    const manifestJsonStr = JSON.stringify(manifest, null, 2)
    zip.file('manifest.json', manifestJsonStr)

    // 签名保护：优先复用官方原版 manifest.sig；缺失时仅允许显式传入签名私钥（严禁内置测试私钥伪造签名）
    const originalSigPath = path.join(moduleManifestDir, 'manifest.sig')
    let sigHex = ''
    if (fs.existsSync(originalSigPath)) {
      sigHex = fs.readFileSync(originalSigPath, 'utf8').trim()
    } else if (options?.signerPrivateKey) {
      sigHex = signManifest(manifestJsonStr, options.signerPrivateKey)
    } else {
      throw new OfflinePackageVerificationError(
        `模块 ${moduleId} 缺少官方签名文件 manifest.sig 且未提供签名私钥，禁止导出未授权离线包`
      )
    }
    zip.file('manifest.sig', sigHex)

    // 打包资源文件
    for (const res of boundResources) {
      const absPath = service.resolvePhysicalPath(res.target_local_path)
      const stat = fs.statSync(absPath)
      if (stat.isDirectory()) {
        const addFolderToZip = (folderPath: string, zipSubDir: any) => {
          const files = fs.readdirSync(folderPath)
          for (const f of files) {
            const fullPath = path.join(folderPath, f)
            const fStat = fs.statSync(fullPath)
            if (fStat.isDirectory()) {
              addFolderToZip(fullPath, zipSubDir.folder(f))
            } else {
              zipSubDir.file(f, fs.readFileSync(fullPath))
            }
          }
        }
        const relPath = path.normalize(res.target_local_path).replace(/\\/g, '/')
        addFolderToZip(absPath, zip.folder(relPath))
      } else {
        const relPath = path.normalize(res.target_local_path).replace(/\\/g, '/')
        zip.file(relPath, fs.readFileSync(absPath))
      }
    }

    // 生成 Zip 产物并写入目标路径
    const targetDir = path.dirname(targetFilePath)
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true })
    }

    const buffer = await zip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
      compressionOptions: { level: 6 }
    })
    fs.writeFileSync(targetFilePath, buffer)

    logger.info(LogCategory.SYSTEM, `[OfflinePackage] 导出离线插件包成功: ${targetFilePath}`)
    return targetFilePath
  }

  /**
   * 仅读取 ZIP 中指定的小型元数据条目（不加载资产字节到内存）
   * 支持传入已打开的只读 FileHandle fd，确保 Layer 0a → Layer 1 → Layer 0b 共享单一文件句柄防 TOCTOU。
   */
  protected async inspectArchiveMetadata(archivePathOrFd: string | number): Promise<{
    isFullBundle: boolean
    entryNames: Set<string>
    readSmallEntry: (entryName: string) => Promise<Buffer | null>
  }> {
    const MAX_META_BYTES = 10 * 1024 * 1024
    const entryNames = new Set<string>()
    const openZip = (cb: (err: Error | null, zipfile?: yauzl.ZipFile) => void): void => {
      if (typeof archivePathOrFd === 'number') {
        yauzl.fromFd(archivePathOrFd, { lazyEntries: true, autoClose: false }, cb)
      } else {
        yauzl.open(archivePathOrFd, { lazyEntries: true, autoClose: false }, cb)
      }
    }

    await new Promise<void>((resolve, reject) => {
      openZip((err, zipfile) => {
        if (err || !zipfile) {
          return reject(
            new OfflinePackageVerificationError(
              `无法打开离线包文件: ${err?.message || '未知错误'}`,
              'PACKAGE_CORRUPT_OR_TAMPERED'
            )
          )
        }
        const safeClose = () => {
          if (typeof archivePathOrFd === 'number') return
          try {
            zipfile.close()
          } catch {}
        }
        zipfile.on('entry', entry => {
          if (!entry.fileName.endsWith('/')) {
            entryNames.add(entry.fileName)
          }
          zipfile.readEntry()
        })
        zipfile.on('end', () => {
          safeClose()
          resolve()
        })
        zipfile.on('error', zipErr => {
          safeClose()
          reject(zipErr)
        })
        zipfile.readEntry()
      })
    })

    const readSmallEntry = (targetName: string): Promise<Buffer | null> => {
      if (!entryNames.has(targetName)) return Promise.resolve(null)
      return new Promise((resolve, reject) => {
        openZip((err, zipfile) => {
          if (err || !zipfile) {
            return reject(
              new OfflinePackageVerificationError(
                `读取离线包元数据失败: ${err?.message || '未知错误'}`,
                'PACKAGE_CORRUPT_OR_TAMPERED'
              )
            )
          }
          let found = false
          const safeClose = () => {
            if (typeof archivePathOrFd === 'number') return
            try {
              zipfile.close()
            } catch {}
          }
          zipfile.on('entry', entry => {
            if (entry.fileName !== targetName) {
              zipfile.readEntry()
              return
            }
            found = true
            if (entry.uncompressedSize > MAX_META_BYTES) {
              safeClose()
              return reject(
                new OfflinePackageVerificationError(
                  `清单元数据超出安全上限: ${targetName}`,
                  'PACKAGE_CORRUPT_OR_TAMPERED'
                )
              )
            }
            zipfile.openReadStream(entry, (streamErr, stream) => {
              if (streamErr || !stream) {
                safeClose()
                return reject(streamErr || new Error(`无法读取条目: ${targetName}`))
              }
              const chunks: Buffer[] = []
              let total = 0
              stream.on('data', (chunk: Buffer) => {
                total += chunk.length
                if (total > MAX_META_BYTES) {
                  stream.destroy()
                  safeClose()
                  reject(
                    new OfflinePackageVerificationError(
                      `清单元数据实际体积超出安全上限: ${targetName}`,
                      'PACKAGE_CORRUPT_OR_TAMPERED'
                    )
                  )
                  return
                }
                chunks.push(chunk)
              })
              stream.on('end', () => {
                safeClose()
                resolve(Buffer.concat(chunks))
              })
              stream.on('error', sErr => {
                safeClose()
                reject(sErr)
              })
            })
          })
          zipfile.on('end', () => {
            safeClose()
            if (!found) resolve(null)
          })
          zipfile.on('error', zipErr => {
            safeClose()
            reject(zipErr)
          })
          zipfile.readEntry()
        })
      })
    }

    return {
      isFullBundle: entryNames.has('bundle.manifest.json'),
      entryNames,
      readSmallEntry
    }
  }

  /**
   * 流式将 ZIP 资产解压至 stagingDir（防 Zip-Slip、防解压炸弹、单文件 ≤ 2GB）
   * 支持传入已打开的只读 FileHandle fd，复用 Layer 0a 的句柄以彻底消除 TOCTOU。
   */
  protected async extractArchiveStreamingToStaging(
    archivePathOrFd: string | number,
    stagingDir: string
  ): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const cb = (err: Error | null, zipfile?: yauzl.ZipFile) => {
        if (err || !zipfile) {
          return reject(
            new OfflinePackageVerificationError(
              `无法流式读取离线包: ${err?.message || '未知错误'}`,
              'PACKAGE_CORRUPT_OR_TAMPERED'
            )
          )
        }
        let settled = false
        const fail = (error: Error) => {
          if (settled) return
          settled = true
          if (typeof archivePathOrFd !== 'number') {
            try {
              zipfile.close()
            } catch {}
          }
          reject(error)
        }

        zipfile.on('error', zipErr => fail(zipErr))
        zipfile.on('end', () => {
          if (settled) return
          settled = true
          if (typeof archivePathOrFd !== 'number') {
            try {
              zipfile.close()
            } catch {}
          }
          resolve()
        })

        zipfile.on('entry', entry => {
          if (settled) return
          if (entry.fileName.endsWith('/')) {
            zipfile.readEntry()
            return
          }

          let outPath: string
          try {
            outPath = safeResolveZipEntry(stagingDir, entry.fileName)
          } catch {
            fail(
              new ZipSlipSecurityError(`路径解析超出目标解压目录或非法路径注入: ${entry.fileName}`)
            )
            return
          }

          if (entry.compressedSize > 0 && entry.uncompressedSize > 1024 * 1024) {
            const ratio = entry.uncompressedSize / entry.compressedSize
            if (ratio > 100) {
              fail(new Error(`检测到潜在解压炸弹: ${entry.fileName} (压缩比 ${ratio.toFixed(1)})`))
              return
            }
          }

          if (entry.uncompressedSize > MAX_SINGLE_FILE_SIZE_BYTES) {
            fail(
              new Error(
                `单文件超出 2GB 解压配额限制: ${entry.fileName} (${entry.uncompressedSize} bytes)`
              )
            )
            return
          }

          fs.mkdirSync(path.dirname(outPath), { recursive: true })
          zipfile.openReadStream(entry, (streamErr, readStream) => {
            if (streamErr || !readStream) {
              fail(streamErr || new Error(`无法读取解压流: ${entry.fileName}`))
              return
            }
            const writeStream = fs.createWriteStream(outPath)
            let actualBytes = 0
            readStream.on('data', (chunk: Buffer) => {
              actualBytes += chunk.length
              if (actualBytes > MAX_SINGLE_FILE_SIZE_BYTES) {
                readStream.destroy()
                writeStream.destroy()
                fail(new Error(`单文件流式解压超出 2GB 配额限制: ${entry.fileName}`))
              }
            })
            readStream.on('error', rErr => {
              writeStream.destroy()
              fail(rErr)
            })
            writeStream.on('error', wErr => {
              readStream.destroy()
              fail(wErr)
            })
            writeStream.on('finish', () => {
              if (!settled) zipfile.readEntry()
            })
            readStream.pipe(writeStream)
          })
        })

        zipfile.readEntry()
      }

      if (typeof archivePathOrFd === 'number') {
        yauzl.fromFd(archivePathOrFd, { lazyEntries: true, autoClose: false }, cb)
      } else {
        yauzl.open(archivePathOrFd, { lazyEntries: true, autoClose: false }, cb)
      }
    })
  }

  /**
   * 阶段 A（仅暂存提取，零正式路径写入）：提取资源、核验 SHA-256、搬入隔离 .staging-* 路径
   * 视觉词表与 .ffpc 兼容预检统一由 materializeAndCommitBatch 批量发起单次 runPreflightBatch。
   */
  protected async prepareResourceMaterialization(
    service: IOfflinePackageHostService,
    stagingDir: string,
    moduleId: string,
    moduleVersion: string,
    res: OfflinePackageManifest['resources'][number],
    cleanupPreparedPaths: string[]
  ): Promise<PreparedResourceMaterialization> {
    const safeAssetName = res.asset_name
      ? res.asset_name.replace(/\\/g, '/').replace(/^\/+/, '')
      : ''
    let extractedResPath: string | null = null

    if (safeAssetName) {
      try {
        const candidateAssetPath = safeResolveZipEntry(
          path.join(stagingDir, 'modules', moduleId, 'assets'),
          safeAssetName
        )
        if (fs.existsSync(candidateAssetPath)) {
          extractedResPath = candidateAssetPath
        }
      } catch {
        throw new ZipSlipSecurityError(`检测到潜在的资产文件名逃逸路径: ${res.asset_name}`)
      }
    }

    if (!extractedResPath) {
      const fallbackPath = safeResolveZipEntry(stagingDir, res.target_local_path)
      if (fs.existsSync(fallbackPath)) {
        extractedResPath = fallbackPath
      }
    }

    if (!extractedResPath) {
      throw new OfflinePackageVerificationError(
        `离线包中缺失资源声明的物理文件: ${res.target_local_path}`,
        'PACKAGE_CORRUPT_OR_TAMPERED'
      )
    }

    const expectedSha = res.expected_sha256?.trim().toLowerCase()
    const stat = fs.statSync(extractedResPath)
    if (expectedSha) {
      const actualSha = stat.isFile()
        ? (await computeFileStreamSha256(extractedResPath)).toLowerCase()
        : (await computeResourceDirSha256(extractedResPath, res.resource_id)).toLowerCase()
      if (actualSha !== expectedSha) {
        throw new OfflinePackageVerificationError(
          `资源 SHA-256 校验失败: ${res.resource_id} (期望: ${expectedSha}, 实际: ${actualSha})`,
          'PACKAGE_CORRUPT_OR_TAMPERED'
        )
      }
    }

    const targetPhysicalPath = service.resolvePhysicalPath(res.target_local_path)
    const targetParentDir = path.dirname(targetPhysicalPath)
    await mkdirp(targetParentDir)

    const lowerSource = extractedResPath.toLowerCase()
    const lowerTarget = targetPhysicalPath.toLowerCase()
    const isNestedZipToDir =
      stat.isFile() && lowerSource.endsWith('.zip') && !lowerTarget.endsWith('.zip')
    const uniqSuffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const baseName = path.basename(targetPhysicalPath)
    const preparedPath = path.join(targetParentDir, `.staging-${baseName}-${uniqSuffix}`)
    const backupPath = path.join(targetParentDir, `.backup-${baseName}-${uniqSuffix}`)

    cleanupPreparedPaths.push(preparedPath)

    if (isNestedZipToDir) {
      await safeExtractZip(extractedResPath, preparedPath)
    } else {
      try {
        await renameDirWithRetry(extractedResPath, preparedPath)
      } catch {
        await ResourceIoDispatcher.run({
          type: 'MOVE_DIR',
          sourcePath: extractedResPath,
          targetPath: preparedPath,
          overwrite: true
        })
      }
    }

    return {
      moduleId,
      moduleVersion,
      resource: res,
      targetPhysicalPath,
      preparedPath,
      backupPath,
      isVisual: isVisualVocabPluginResource(res.resource_id)
    }
  }

  /**
   * 两阶段全包/单包原子物化与提交：
   * 1. Prepare 全包去重资源（失败则零破坏退出，只清临时 staging）；
   * 1.5 单次批量 preflightBatch 校验（Layer 2 资产级门禁 + 视觉词表滑窗）；
   * 2. 互斥锁内原子切换 + 清单备份覆盖 + DB 事务（遇 Windows EBUSY 走 .pending-apply 且不改 DB）；
   * 3. 全部成功后统一清理 `.backup-*` 并回调 `onResourceCommitted(resourceId)`。
   */
  protected async materializeAndCommitBatch(
    service: IOfflinePackageHostService,
    stagingDir: string,
    modules: Array<{
      moduleId: string
      moduleVersion?: string
      rawManifestBytes: Buffer
      sigHex: string
      resources: OfflinePackageManifest['resources']
    }>,
    commitDbTx: () => void,
    options?: MaterializeAndCommitOptions
  ): Promise<MaterializeAndCommitResult> {
    const pluginsRootDir = service.getPluginsRootDir()
    const hashPolicy: VisualVocabHashPolicy = options?.hashPolicy ?? 'allow_outdated_offline'
    const purpose: PluginAdmissionPurpose = options?.purpose ?? 'manual-import'
    const deferOnBusy = options?.deferOnBusy !== false
    const doRename = options?.renameDirFn ?? renameDirWithRetry

    const cleanupPreparedPaths: string[] = []
    const preparedTasks: PreparedResourceMaterialization[] = []
    const committedSwaps: CommittedSwapRecord[] = []
    const manifestBackups: ManifestBackupRecord[] = []

    try {
      // Phase 1：全量资源身份/路径碰撞预检 + 去重暂存（零正式路径写入）
      const seenResourceDecls = new Map<string, { targetKey: string; expectedSha: string }>()
      const seenTargetPaths = new Map<string, string>()
      for (const mod of modules) {
        const modVersion = mod.moduleVersion ?? '1.0.0'
        for (const res of mod.resources) {
          const resolvedTarget = service.resolvePhysicalPath(res.target_local_path)
          const targetKey = normalizeForCache(resolvedTarget)
          const expectedSha = (res.expected_sha256 ?? '').trim().toLowerCase()

          const prevDecl = seenResourceDecls.get(res.resource_id)
          if (prevDecl) {
            if (prevDecl.targetKey !== targetKey || prevDecl.expectedSha !== expectedSha) {
              throw new OfflinePackageVerificationError(
                `离线包资源声明冲突: ${res.resource_id} 在多个模块中的目标路径或校验摘要不一致`,
                'PACKAGE_CORRUPT_OR_TAMPERED'
              )
            }
            continue
          }

          const occupiedByResourceId = seenTargetPaths.get(targetKey)
          if (occupiedByResourceId && occupiedByResourceId !== res.resource_id) {
            throw new OfflinePackageVerificationError(
              `离线包资源路径碰撞: ${res.resource_id} 与 ${occupiedByResourceId} 指向同一目标路径 (${res.target_local_path})`,
              'PACKAGE_CORRUPT_OR_TAMPERED'
            )
          }

          seenResourceDecls.set(res.resource_id, { targetKey, expectedSha })
          seenTargetPaths.set(targetKey, res.resource_id)

          const prepared = await this.prepareResourceMaterialization(
            service,
            stagingDir,
            mod.moduleId,
            modVersion,
            res,
            cleanupPreparedPaths
          )
          preparedTasks.push(prepared)
        }
      }

      // Phase 1.5：Layer 2 单次批量预检（仅统计本次导入涉及的资源）
      const statesToAggregate: OfflineImportCompatState[] = []
      const outdatedByRes = new Map<string, OfflineImportOutdatedResource>()
      const pushOutdated = (
        resourceId: string,
        reason: 'plugin_version_behind' | 'visual_vocab_behind'
      ) => {
        const existing = outdatedByRes.get(resourceId)
        if (existing) {
          if (!existing.reasons.includes(reason)) {
            existing.reasons.push(reason)
          }
          return
        }
        outdatedByRes.set(resourceId, {
          resourceId,
          displayName: getPlainResourceDisplayName(resourceId),
          reasons: [reason]
        })
      }

      // Phase 2：单互斥锁保护 批量预检 + 整批原子切换 + 清单写入 + 数据库事务 + 异常逆序回滚
      let deferredApply = false
      const pendingResourceIds: string[] = []
      let outdatedResources: OfflineImportOutdatedResource[] = []
      let finalCompatState: OfflineImportCompatState = 'current'

      const executePhase2Commit = async (lockToken: PluginAdmissionLockToken) => {
        pluginAdmissionMutex.assertValidLockToken(lockToken)

        // 全量资源统一走一次 runPreflightBatch 批量预检（锁内串行防 TOCTOU，不跳过非视觉资源）
        if (preparedTasks.length > 0) {
          const batchReq = buildPreflightBatchRequest(
            preparedTasks.map(t => ({
              resourceId: t.resource.resource_id,
              dir: t.preparedPath
            })),
            hashPolicy
          )
          const exePath = omniService?.resolveOmniExecutable?.() ?? undefined
          const batchRes = await runPreflightBatch(batchReq, {
            preferredExecutable: exePath,
            preflightFn: options?.preflightFn
          })
          const resultById = new Map<string, PreflightItemResult>(
            batchRes.results.map(r => [r.resourceId, r])
          )

          for (const task of preparedTasks) {
            const itemRes = resultById.get(task.resource.resource_id)
            if (!itemRes) {
              throw new OfflinePackageVerificationError(
                `[LOCAL_RUNTIME_UNAVAILABLE] ${getOfflineImportUserErrorMessage('LOCAL_RUNTIME_UNAVAILABLE')}`,
                'LOCAL_RUNTIME_UNAVAILABLE',
                'PREFLIGHT_MISSING_RESOURCE_RESULT'
              )
            }
            if (itemRes.compatState === 'request_invalid') {
              throw new OfflinePackageVerificationError(
                `[LOCAL_RUNTIME_UNAVAILABLE] ${getOfflineImportUserErrorMessage('LOCAL_RUNTIME_UNAVAILABLE')}`,
                'LOCAL_RUNTIME_UNAVAILABLE',
                itemRes.diagnosticCode ?? 'PREFLIGHT_REQUEST_INVALID'
              )
            }
            statesToAggregate.push(itemRes.compatState)
            if (itemRes.compatState === 'incompatible') {
              const diagCode = itemRes.diagnosticCode ?? 'PREFLIGHT_INCOMPATIBLE'
              const userErrorCode = mapDiagnosticToOfflineImportErrorCode(diagCode)
              throw new OfflinePackageVerificationError(
                `[${userErrorCode}] ${getOfflineImportUserErrorMessage(userErrorCode)}`,
                userErrorCode,
                diagCode
              )
            }
            if (itemRes.compatState === 'compatible_outdated') {
              const vocabOutdated =
                itemRes.diagnosticCode === 'VISUAL_VOCAB_OUTDATED' || task.isVisual
              pushOutdated(
                task.resource.resource_id,
                vocabOutdated ? 'visual_vocab_behind' : 'plugin_version_behind'
              )
            }
            if (task.isVisual) {
              const verified = await verifyStagedVisualVocabDir({
                dirPath: task.preparedPath,
                resourceId: task.resource.resource_id,
                callerTag: 'OfflinePackage',
                exePath,
                hashPolicy,
                preflightResult: itemRes
              })
              task.isVisual = verified.isVisual
              task.verifyRes = verified.isVisual ? verified.verifyRes : undefined
            }
          }
        }

        // 结合内置模块目录 version 检查是否存在插件版本滞后（仅限本次导入资源）
        for (const task of preparedTasks) {
          const modCatalogMeta = (BUILTIN_MODULE_CATALOG_META as Record<string, any>)[task.moduleId]
          if (
            modCatalogMeta?.version &&
            task.moduleVersion &&
            compareSemver(task.moduleVersion, modCatalogMeta.version) < 0
          ) {
            statesToAggregate.push('compatible_outdated')
            pushOutdated(task.resource.resource_id, 'plugin_version_behind')
          }
        }

        outdatedResources = Array.from(outdatedByRes.values())
        finalCompatState = aggregateOfflineCompatStates(statesToAggregate)
        if (finalCompatState === 'incompatible') {
          throw new OfflinePackageVerificationError(
            `[REDOWNLOAD_PACKAGE_REQUIRED] ${getOfflineImportUserErrorMessage('REDOWNLOAD_PACKAGE_REQUIRED')}`,
            'REDOWNLOAD_PACKAGE_REQUIRED'
          )
        }

        try {
          for (const task of preparedTasks) {
            const swapRecord: CommittedSwapRecord = {
              prepared: task,
              movedExistingToBackup: false,
              movedPreparedToTarget: false
            }

            try {
              if (fs.existsSync(task.targetPhysicalPath)) {
                await doRename(task.targetPhysicalPath, task.backupPath)
                swapRecord.movedExistingToBackup = true
              }

              await doRename(task.preparedPath, task.targetPhysicalPath)
              swapRecord.movedPreparedToTarget = true
              committedSwaps.push(swapRecord)
            } catch (swapErr) {
              // 遇 Windows 文件占用 EBUSY/EPERM：走 .pending-apply 延迟生效，且绝不提前改 DB
              if (deferOnBusy && isWindowsBusyError(swapErr)) {
                if (swapRecord.movedExistingToBackup && !swapRecord.movedPreparedToTarget) {
                  try {
                    await doRename(task.backupPath, task.targetPhysicalPath)
                  } catch {}
                }
                const meta: PendingApplyMeta = {
                  resourceId: task.resource.resource_id,
                  targetVersion: task.moduleVersion,
                  preflightBuildId: options?.preflightBuildId ?? 'unknown',
                  hashPolicy,
                  purpose,
                  createdAt: new Date().toISOString(),
                  moduleVersions: [{ moduleId: task.moduleId, version: task.moduleVersion }]
                }
                await stagePendingApplyDirectory({
                  stagingDir: task.preparedPath,
                  destDir: task.targetPhysicalPath,
                  meta
                })
                deferredApply = true
                pendingResourceIds.push(task.resource.resource_id)
                continue
              }
              committedSwaps.push(swapRecord)
              throw swapErr
            }

            if (
              fs.existsSync(task.targetPhysicalPath) &&
              fs.statSync(task.targetPhysicalPath).isDirectory()
            ) {
              const baseName = path.basename(task.targetPhysicalPath)
              if (!task.isVisual) {
                await writePluginReadyMarkerWithVisualVocab(task.targetPhysicalPath, {
                  resourceId: task.resource.resource_id,
                  sharedSubDir: baseName
                })
              } else if (task.verifyRes?.ok) {
                await writePluginReadyMarkerWithVisualVocab(task.targetPhysicalPath, {
                  resourceId: task.resource.resource_id,
                  sharedSubDir: baseName,
                  verifyRes: task.verifyRes
                })
              } else {
                await writeBasicReadyMarkerCleaningLegacy(task.targetPhysicalPath, {
                  resourceId: task.resource.resource_id,
                  sharedSubDir: baseName
                })
              }
            }
          }

          if (deferredApply) {
            // 只要本批存在延迟落盘资源：将此前已换入的同批新目录也安全转存到 .pending-apply，再恢复旧目录，跳过 DB 提交，等冷启动 Step 2 原子补齐
            for (let i = committedSwaps.length - 1; i >= 0; i--) {
              const swap = committedSwaps[i]
              if (swap.movedPreparedToTarget && fs.existsSync(swap.prepared.targetPhysicalPath)) {
                const restageMeta: PendingApplyMeta = {
                  resourceId: swap.prepared.resource.resource_id,
                  targetVersion: swap.prepared.moduleVersion,
                  preflightBuildId: options?.preflightBuildId ?? 'unknown',
                  hashPolicy,
                  purpose,
                  createdAt: new Date().toISOString(),
                  moduleVersions: [
                    { moduleId: swap.prepared.moduleId, version: swap.prepared.moduleVersion }
                  ]
                }
                await stagePendingApplyDirectory({
                  stagingDir: swap.prepared.targetPhysicalPath,
                  destDir: swap.prepared.targetPhysicalPath,
                  meta: restageMeta
                })
                pendingResourceIds.push(swap.prepared.resource.resource_id)
                swap.movedPreparedToTarget = false
              }
              if (swap.movedExistingToBackup && fs.existsSync(swap.prepared.backupPath)) {
                await doRename(swap.prepared.backupPath, swap.prepared.targetPhysicalPath)
                swap.movedExistingToBackup = false
              }
            }
            logger.info(
              LogCategory.SYSTEM,
              `[OfflinePackage] 目标目录占用，整批已暂存至 .pending-apply 待下次重启应用（不提前修改 DB）: ${pendingResourceIds.join(', ')}`
            )
            return
          }

          // 备份并写入所有模块清单到 SSOT 目录 `_module_manifests/<moduleId>/`
          for (const mod of modules) {
            const finalManifestDir = PluginPathResolver.getModuleManifestDirForRoot(
              pluginsRootDir,
              mod.moduleId
            )
            const dirExisted = fs.existsSync(finalManifestDir)
            const manifestFile = path.join(finalManifestDir, 'manifest.json')
            const sigFile = path.join(finalManifestDir, 'manifest.sig')
            const prevManifest = fs.existsSync(manifestFile) ? fs.readFileSync(manifestFile) : null
            const prevSig = fs.existsSync(sigFile) ? fs.readFileSync(sigFile, 'utf8') : null
            manifestBackups.push({ dir: finalManifestDir, dirExisted, prevManifest, prevSig })

            if (!dirExisted) {
              fs.mkdirSync(finalManifestDir, { recursive: true })
            }
            fs.writeFileSync(manifestFile, mod.rawManifestBytes)
            fs.writeFileSync(sigFile, mod.sigHex, 'utf8')
          }

          // 提交 SQLite 事务
          commitDbTx()

          // 同临界区内显式失效受影响资源的兼容快照缓存
          for (const task of preparedTasks) {
            try {
              options?.onResourceCommitted?.(task.resource.resource_id)
            } catch {}
          }

          // 全部（物理 + 清单 + DB）提交成功后清理旧备份
          for (const swap of committedSwaps) {
            if (swap.movedExistingToBackup && fs.existsSync(swap.prepared.backupPath)) {
              try {
                fs.rmSync(swap.prepared.backupPath, { recursive: true, force: true })
              } catch (cleanBackupErr) {
                logger.warn(
                  LogCategory.SYSTEM,
                  `[OfflinePackage] 清理旧资产备份失败（不影响当前运行）: ${swap.prepared.backupPath}`,
                  cleanBackupErr
                )
              }
            }
          }
        } catch (commitErr) {
          logger.error(
            LogCategory.SYSTEM,
            '[OfflinePackage] 批量物化或落库失败，开始全批逆序回滚:',
            commitErr
          )
          for (let i = manifestBackups.length - 1; i >= 0; i--) {
            const mb = manifestBackups[i]
            try {
              const manifestFile = path.join(mb.dir, 'manifest.json')
              const sigFile = path.join(mb.dir, 'manifest.sig')
              if (mb.prevManifest !== null) {
                fs.writeFileSync(manifestFile, mb.prevManifest)
              } else if (fs.existsSync(manifestFile)) {
                fs.rmSync(manifestFile, { force: true })
              }
              if (mb.prevSig !== null) {
                fs.writeFileSync(sigFile, mb.prevSig, 'utf8')
              } else if (fs.existsSync(sigFile)) {
                fs.rmSync(sigFile, { force: true })
              }
              if (!mb.dirExisted && fs.existsSync(mb.dir) && fs.readdirSync(mb.dir).length === 0) {
                fs.rmdirSync(mb.dir)
              }
            } catch (manifestErr) {
              logger.warn(
                LogCategory.SYSTEM,
                `[OfflinePackage] 回滚恢复模块清单失败: ${mb.dir}`,
                manifestErr
              )
            }
          }
          for (let i = committedSwaps.length - 1; i >= 0; i--) {
            const swap = committedSwaps[i]
            await rollbackSwappedTargetPath(
              swap.prepared.targetPhysicalPath,
              swap.prepared.backupPath,
              swap.movedPreparedToTarget,
              swap.movedExistingToBackup,
              swap.prepared.resource.resource_id
            )
          }
          throw commitErr
        }
      }

      const runWithLock = async () => {
        if (options?.lockToken) {
          await executePhase2Commit(options.lockToken)
        } else {
          await pluginAdmissionMutex.runExclusive(purpose, executePhase2Commit)
        }
      }

      if (typeof (service as any).withSlotMutex === 'function') {
        await (service as any).withSlotMutex('__offline_bundle_import__', runWithLock)
      } else {
        await runWithLock()
      }

      return {
        compatState: finalCompatState,
        outdatedResources,
        deferredApply,
        pendingResourceIds
      }
    } finally {
      for (const p of cleanupPreparedPaths) {
        if (fs.existsSync(p)) {
          try {
            fs.rmSync(p, { recursive: true, force: true })
          } catch {
            // ignore cleanup error
          }
        }
      }
    }
  }
}
