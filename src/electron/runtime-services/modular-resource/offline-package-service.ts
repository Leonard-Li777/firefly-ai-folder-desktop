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
import type JSZip from 'jszip'
import * as yauzl from 'yauzl'
import {
  logger,
  LogCategory,
  PluginPathResolver,
  SecurityViolationError,
  normalizeCapabilitySlot,
  normalizeForCache,
  DESKTOP_PLUGIN_CONTRACT_RANGE,
  evaluatePluginCompatibility
} from '@firefly/shared'
import {
  isVisualVocabPluginResource,
  renameDirWithRetry,
  verifyStagedVisualVocabDir,
  writeBasicReadyMarkerCleaningLegacy,
  writePluginReadyMarkerWithVisualVocab,
  type VerifyVisualVocabResult
} from '../system/visual-vocab-txn'
import { omniService } from '../system/omni-service'
import type { ModularResourceService, BuiltinModuleView } from '../system/modular-resource-service'
import { ModularResourceDao } from '../database/dao/modular-resource-dao'
import {
  fileDownloadService,
  safeResolveZipEntry,
  safeExtractZip
} from '../system/file-download-service'
import { computeFileStreamSha256, computeResourceDirSha256 } from './deterministic-hasher'
import { existsAsync, mkdirp, statOrNull } from '../../infra/fs'
import { ResourceIoDispatcher } from './bundle-extractor-dispatcher'
import type { BundleManifest } from './offline-bundle-exporter'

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
 * 签名校验失败异常
 */
export class OfflinePackageVerificationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OfflinePackageVerificationError'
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
  resource: OfflinePackageManifest['resources'][number]
  targetPhysicalPath: string
  preparedPath: string
  backupPath: string
  isVisual: boolean
  verifyRes?: VerifyVisualVocabResult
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

export class OfflinePackageService {
  private static instance: OfflinePackageService | null = null
  private serviceProvider?: () => ModularResourceService
  private serviceInstance?: ModularResourceService

  constructor(serviceOrProvider?: ModularResourceService | (() => ModularResourceService)) {
    if (typeof serviceOrProvider === 'function') {
      this.serviceProvider = serviceOrProvider
    } else if (serviceOrProvider) {
      this.serviceInstance = serviceOrProvider
    }
  }

  static getInstance(service?: ModularResourceService): OfflinePackageService {
    if (!OfflinePackageService.instance) {
      OfflinePackageService.instance = new OfflinePackageService(service)
    }
    return OfflinePackageService.instance
  }

  private getService(): ModularResourceService {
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
   */
  private async inspectArchiveMetadata(archivePath: string): Promise<{
    isFullBundle: boolean
    entryNames: Set<string>
    readSmallEntry: (entryName: string) => Promise<Buffer | null>
  }> {
    const MAX_META_BYTES = 10 * 1024 * 1024
    const entryNames = new Set<string>()
    await new Promise<void>((resolve, reject) => {
      yauzl.open(archivePath, { lazyEntries: true, autoClose: true }, (err, zipfile) => {
        if (err || !zipfile) {
          return reject(new Error(`无法打开离线包文件: ${err?.message || '未知错误'}`))
        }
        zipfile.on('entry', entry => {
          if (!entry.fileName.endsWith('/')) {
            entryNames.add(entry.fileName)
          }
          zipfile.readEntry()
        })
        zipfile.on('end', () => resolve())
        zipfile.on('error', zipErr => reject(zipErr))
        zipfile.readEntry()
      })
    })

    const readSmallEntry = (targetName: string): Promise<Buffer | null> => {
      if (!entryNames.has(targetName)) return Promise.resolve(null)
      return new Promise((resolve, reject) => {
        yauzl.open(archivePath, { lazyEntries: true, autoClose: false }, (err, zipfile) => {
          if (err || !zipfile) {
            return reject(new Error(`读取离线包元数据失败: ${err?.message || '未知错误'}`))
          }
          let found = false
          const safeClose = () => {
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
              return reject(new Error(`清单元数据超出安全上限: ${targetName}`))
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
                  reject(new Error(`清单元数据实际体积超出安全上限: ${targetName}`))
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
   */
  private async extractArchiveStreamingToStaging(
    archivePath: string,
    stagingDir: string
  ): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      yauzl.open(archivePath, { lazyEntries: true, autoClose: false }, (err, zipfile) => {
        if (err || !zipfile) {
          return reject(new Error(`无法流式读取离线包: ${err?.message || '未知错误'}`))
        }
        let settled = false
        const fail = (error: Error) => {
          if (settled) return
          settled = true
          try {
            zipfile.close()
          } catch {}
          reject(error)
        }

        zipfile.on('error', zipErr => fail(zipErr))
        zipfile.on('end', () => {
          if (settled) return
          settled = true
          try {
            zipfile.close()
          } catch {}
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
      })
    })
  }

  /**
   * 阶段 A（仅暂存校验，零正式路径写入）：提取资源、核验 SHA-256、搬入隔离 .staging-* 路径并前置校验视觉词表
   */
  private async prepareResourceMaterialization(
    service: ModularResourceService,
    stagingDir: string,
    moduleId: string,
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
      throw new Error(`离线包中缺失资源声明的物理文件: ${res.target_local_path}`)
    }

    const expectedSha = res.expected_sha256?.trim().toLowerCase()
    const stat = fs.statSync(extractedResPath)
    if (expectedSha) {
      const actualSha = stat.isFile()
        ? (await computeFileStreamSha256(extractedResPath)).toLowerCase()
        : (await computeResourceDirSha256(extractedResPath, res.resource_id)).toLowerCase()
      if (actualSha !== expectedSha) {
        throw new Error(
          `资源 SHA-256 校验失败: ${res.resource_id} (期望: ${expectedSha}, 实际: ${actualSha})`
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
    const isDirectoryTarget = isNestedZipToDir || stat.isDirectory()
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

    let isVisual = false
    let verifyRes: VerifyVisualVocabResult | undefined
    if (isDirectoryTarget || isVisualVocabPluginResource(res.resource_id)) {
      const verified = await verifyStagedVisualVocabDir({
        dirPath: preparedPath,
        resourceId: res.resource_id,
        callerTag: 'OfflinePackage',
        exePath: omniService?.resolveOmniExecutable?.()
      })
      isVisual = verified.isVisual
      verifyRes = verified.verifyRes
    }

    return {
      resource: res,
      targetPhysicalPath,
      preparedPath,
      backupPath,
      isVisual,
      verifyRes
    }
  }

  /**
   * 两阶段全包/单包原子物化与提交：
   * 1. Prepare & Verify 全包去重资源（失败则零破坏退出，只清临时 staging）；
   * 2. Atomic Swap + 清单备份覆盖 + DB 事务；任一环节失败逆序回滚已切换目录与清单；
   * 3. 全部成功后统一清理 `.backup-*`。
   */
  private async materializeAndCommitBatch(
    service: ModularResourceService,
    stagingDir: string,
    modules: Array<{
      moduleId: string
      rawManifestBytes: Buffer
      sigHex: string
      resources: OfflinePackageManifest['resources']
    }>,
    commitDbTx: () => void
  ): Promise<void> {
    const pluginsRootDir = service.getPluginsRootDir()
    const cleanupPreparedPaths: string[] = []
    const preparedTasks: PreparedResourceMaterialization[] = []
    const committedSwaps: CommittedSwapRecord[] = []
    const manifestBackups: ManifestBackupRecord[] = []

    try {
      // Phase 1：全量资源身份/路径碰撞预检 + 去重暂存 + 前置校验（零正式路径写入）
      const seenResourceDecls = new Map<string, { targetKey: string; expectedSha: string }>()
      const seenTargetPaths = new Map<string, string>()
      for (const mod of modules) {
        for (const res of mod.resources) {
          const resolvedTarget = service.resolvePhysicalPath(res.target_local_path)
          const targetKey = normalizeForCache(resolvedTarget)
          const expectedSha = (res.expected_sha256 ?? '').trim().toLowerCase()

          const prevDecl = seenResourceDecls.get(res.resource_id)
          if (prevDecl) {
            if (prevDecl.targetKey !== targetKey || prevDecl.expectedSha !== expectedSha) {
              throw new Error(
                `离线包资源声明冲突: ${res.resource_id} 在多个模块中的目标路径或校验摘要不一致`
              )
            }
            continue
          }

          const occupiedByResourceId = seenTargetPaths.get(targetKey)
          if (occupiedByResourceId && occupiedByResourceId !== res.resource_id) {
            throw new Error(
              `离线包资源路径碰撞: ${res.resource_id} 与 ${occupiedByResourceId} 指向同一目标路径 (${res.target_local_path})`
            )
          }

          seenResourceDecls.set(res.resource_id, { targetKey, expectedSha })
          seenTargetPaths.set(targetKey, res.resource_id)

          const prepared = await this.prepareResourceMaterialization(
            service,
            stagingDir,
            mod.moduleId,
            res,
            cleanupPreparedPaths
          )
          preparedTasks.push(prepared)
        }
      }

      // Phase 2：单锁保护整批原子切换 + 清单写入 + 数据库事务 + 异常逆序回滚（防止无锁竞态与撕裂）
      const executePhase2Commit = async () => {
        try {
          for (const task of preparedTasks) {
            const swapRecord: CommittedSwapRecord = {
              prepared: task,
              movedExistingToBackup: false,
              movedPreparedToTarget: false
            }
            committedSwaps.push(swapRecord)

            if (fs.existsSync(task.targetPhysicalPath)) {
              await renameDirWithRetry(task.targetPhysicalPath, task.backupPath)
              swapRecord.movedExistingToBackup = true
            }

            await renameDirWithRetry(task.preparedPath, task.targetPhysicalPath)
            swapRecord.movedPreparedToTarget = true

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

      if (typeof (service as any).withSlotMutex === 'function') {
        await (service as any).withSlotMutex('__offline_bundle_import__', executePhase2Commit)
      } else {
        await executePhase2Commit()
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
