/**
 * 通用离线翻译插件模型下载与生命周期管理服务（HY-MT3-1.8B）
 *
 * 与 WeMM 影音深度增强模型保持一致的下载与校验范式：
 * - 模型直接由桌面端插件中心下载至 `{modelsDir}/_translation/hy-mt3-1.8b/`，无需在 firefly-ai-engine 中单独下载；
 * - 目录以 `_` 前缀隔离，避免被 `collect_all_ggufs` 扫描泄漏到通用对话大模型列表，同时可由 `find_model_file` 直接按相对/绝对路径加载；
 * - 严格支持 ModelScope 与 HuggingFace（含 hf-mirror 镜像）双源自动故障转移，全文件 SHA-256 校验 + 边车断点续传 + 原子目录提交。
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { logger, LogCategory } from '@firefly/shared'
import {
  fileDownloadService,
  checkDiskSpace,
  streamVerifySha256,
  type ChunkDownloadOptions,
  type VerifiedDownloadResult,
  type DiskSpaceCheckResult
} from '../system/file-download-service'
import {
  WEMM_MAX_REDIRECTS,
  WEMM_MODEL_DOWNLOAD_BLOCK_SIZE,
  validateModelDownloadUrl,
  validateModelsDir,
  readVerifiedSidecar,
  writeVerifiedSidecarAtomic
} from './av-enhance-setup-lock'

export const TRANSLATION_PLUGIN_MODULE_ID = 'video_ai_bilingual_subtitle' as const
export const TRANSLATION_HYMT3_SUBDIR = '_translation/hy-mt3-1.8b' as const
export const TRANSLATION_HYMT3_GGUF_FILENAME = 'Hy-MT3-1.8B-Q4_K_M.gguf' as const
export const TRANSLATION_HYMT3_RELATIVE_MODEL_ID =
  `${TRANSLATION_HYMT3_SUBDIR}/${TRANSLATION_HYMT3_GGUF_FILENAME}` as const

export interface TranslationModelFileSpec {
  readonly name: string
  readonly size: number
  readonly sha256: string
  readonly hfRepo: string
  readonly hfRevision: string
  readonly modelscopeRepo: string
  readonly modelscopeRevision: string
}

/**
 * 经 HuggingFace 与 ModelScope 实时校验通过的 HY-MT3-1.8B Q4_K_M 完整资产清单（双源比特级一致）
 */
export const TRANSLATION_HYMT3_FILES: readonly TranslationModelFileSpec[] = Object.freeze([
  {
    name: TRANSLATION_HYMT3_GGUF_FILENAME,
    size: 1_348_432_160,
    sha256: 'bae6e591103654ff43ef0de7d1492f6e6df1f955505f6bb2cc52e86fc399a942',
    hfRepo: 'tencent/Hy-MT3-1.8B-GGUF',
    hfRevision: 'main',
    modelscopeRepo: 'Tencent-Hunyuan/Hy-MT3-1.8B-GGUF',
    modelscopeRevision: 'master'
  },
  {
    name: 'chat_template.jinja',
    size: 654,
    sha256: 'b7491ec0e9c869dfce20f2176758099bf248d979dd05530ede99deb21698acee',
    hfRepo: 'tencent/Hy-MT3-1.8B',
    hfRevision: 'main',
    modelscopeRepo: 'Tencent-Hunyuan/Hy-MT3-1.8B',
    modelscopeRevision: 'master'
  },
  {
    name: 'tokenizer.json',
    size: 9_527_287,
    sha256: 'b475bbef1b0b2fd57dcb865332b546475bd1ede2deb3bb91bafd0c047a8a530a',
    hfRepo: 'tencent/Hy-MT3-1.8B',
    hfRevision: 'main',
    modelscopeRepo: 'Tencent-Hunyuan/Hy-MT3-1.8B',
    modelscopeRevision: 'master'
  },
  {
    name: 'tokenizer_config.json',
    size: 165_815,
    sha256: '53bd8581b601a8ee9caefeb988207de50b3fc0b733295bdf5ad68dec4cc0b07c',
    hfRepo: 'tencent/Hy-MT3-1.8B',
    hfRevision: 'main',
    modelscopeRepo: 'Tencent-Hunyuan/Hy-MT3-1.8B',
    modelscopeRevision: 'master'
  }
])

export const TRANSLATION_HYMT3_TOTAL_BYTES = TRANSLATION_HYMT3_FILES.reduce(
  (sum, file) => sum + file.size,
  0
)

export interface TranslationInstalledModelPaths {
  readonly modelDir: string
  readonly modelPath: string
  readonly chatTemplatePath: string
  readonly tokenizerPath: string
  readonly tokenizerConfigPath: string
  readonly relativeModelId: string
}

export interface TranslationModelDownloadProgress {
  readonly percentage: number
  readonly downloadedBytes: number
  readonly totalBytes: number
  readonly speedBytesPerSec: number
  readonly currentFile: string
}

export interface TranslationModelSetupDeps {
  resolveModelsDir?: () => Promise<string>
  resolveAppRegion?: () => 'cn' | 'global'
  downloadChunked?: (options: ChunkDownloadOptions) => Promise<VerifiedDownloadResult>
  checkDiskSpaceFn?: (targetPath: string, requiredBytes: number) => DiskSpaceCheckResult
  files?: readonly TranslationModelFileSpec[]
}

/**
 * 构建 ModelScope + HuggingFace（含 hf-mirror）双源候选下载地址。
 * - cn 区域优先 ModelScope -> hf-mirror -> HuggingFace；
 * - global 区域优先 HuggingFace -> ModelScope -> hf-mirror。
 */
export function buildTranslationCandidateUrls(
  file: TranslationModelFileSpec,
  region: 'cn' | 'global'
): string[] {
  const msUrl = `https://modelscope.cn/models/${file.modelscopeRepo}/resolve/${file.modelscopeRevision}/${file.name}`
  const hfMirrorUrl = `https://hf-mirror.com/${file.hfRepo}/resolve/${file.hfRevision}/${file.name}`
  const hfOfficialUrl = `https://huggingface.co/${file.hfRepo}/resolve/${file.hfRevision}/${file.name}`
  return region === 'cn' ? [msUrl, hfMirrorUrl, hfOfficialUrl] : [hfOfficialUrl, msUrl, hfMirrorUrl]
}

export function resolveTranslationModelDir(modelsDir: string): string {
  return path.join(modelsDir, '_translation', 'hy-mt3-1.8b')
}

/**
 * 同步校验翻译模型目录是否已完整落盘（检查 4 个核心文件存在且字节数严格一致）
 */
export function isTranslationModelInstalledSync(
  modelsDir: string,
  files: readonly TranslationModelFileSpec[] = TRANSLATION_HYMT3_FILES
): boolean {
  if (!modelsDir) return false
  const modelDir = resolveTranslationModelDir(modelsDir)
  for (const file of files) {
    const filePath = path.join(modelDir, file.name)
    try {
      const stat = fs.statSync(filePath)
      if (!stat.isFile() || stat.size !== file.size) {
        return false
      }
    } catch {
      return false
    }
  }
  return true
}

export function resolveInstalledTranslationModelPaths(
  modelsDir: string,
  files: readonly TranslationModelFileSpec[] = TRANSLATION_HYMT3_FILES
): TranslationInstalledModelPaths | null {
  if (!isTranslationModelInstalledSync(modelsDir, files)) {
    return null
  }
  const modelDir = resolveTranslationModelDir(modelsDir)
  return {
    modelDir,
    modelPath: path.join(modelDir, TRANSLATION_HYMT3_GGUF_FILENAME),
    chatTemplatePath: path.join(modelDir, 'chat_template.jinja'),
    tokenizerPath: path.join(modelDir, 'tokenizer.json'),
    tokenizerConfigPath: path.join(modelDir, 'tokenizer_config.json'),
    relativeModelId: TRANSLATION_HYMT3_RELATIVE_MODEL_ID
  }
}

export interface TranslationModelsDirResolution {
  modelsDir: string
  source: 'engine_profile' | 'stored_install_path' | 'userdata_fallback'
  /** 是否拿到权威模型目录（引擎实时返回或已落库并经磁盘校验通过的 install_path） */
  authoritative: boolean
}

export function resolveModelsDirFromStoredInstallPath(
  installPath: string | null | undefined,
  files: readonly TranslationModelFileSpec[] = TRANSLATION_HYMT3_FILES
): string | null {
  if (!installPath || !path.isAbsolute(installPath)) {
    return null
  }
  const normalizedInstallPath = path.resolve(installPath)
  const parent1 = path.dirname(normalizedInstallPath)
  const candidateModelsDir = path.dirname(parent1)
  if (!candidateModelsDir || !path.isAbsolute(candidateModelsDir)) {
    return null
  }
  // 拒绝到达文件系统根/驱动器根（path.dirname(root) === root）
  if (path.dirname(candidateModelsDir) === candidateModelsDir) {
    return null
  }
  // 反向校验目录层级与 _translation/hy-mt3-1.8b 结构一致，防止路径穿越或层级错位
  if (path.resolve(resolveTranslationModelDir(candidateModelsDir)) !== normalizedInstallPath) {
    return null
  }
  return isTranslationModelInstalledSync(candidateModelsDir, files) ? candidateModelsDir : null
}

async function defaultResolveModelsDirDetailed(
  files: readonly TranslationModelFileSpec[] = TRANSLATION_HYMT3_FILES
): Promise<TranslationModelsDirResolution> {
  try {
    const { engineBridgeService } = await import('../engine-bridge')
    const profileRes = await engineBridgeService.fetchWemmProfile()
    if (
      profileRes?.ok &&
      profileRes.data?.modelsDir &&
      path.isAbsolute(profileRes.data.modelsDir)
    ) {
      return {
        modelsDir: profileRes.data.modelsDir,
        source: 'engine_profile',
        authoritative: true
      }
    }
    logger.warn(
      LogCategory.SYSTEM,
      `[TranslationModelSetup] 查询引擎 modelsDir 未就绪 (ok=${Boolean(profileRes?.ok)}, status=${profileRes?.status ?? 0})，尝试回退已落库 install_path`
    )
  } catch (err) {
    logger.warn(
      LogCategory.SYSTEM,
      `[TranslationModelSetup] 查询引擎 modelsDir 失败，尝试回退已落库 install_path: ${
        err instanceof Error ? err.message : String(err)
      }`
    )
  }

  try {
    const { modularResourceService } = await import('../system/modular-resource-service')
    const mod = modularResourceService?.getModule?.(TRANSLATION_PLUGIN_MODULE_ID)
    const storedModelsDir = resolveModelsDirFromStoredInstallPath(mod?.install_path, files)
    if (storedModelsDir) {
      logger.info(
        LogCategory.SYSTEM,
        `[TranslationModelSetup] 引擎未就绪，已复用已落库 install_path 对应的模型目录: ${storedModelsDir}`
      )
      return {
        modelsDir: storedModelsDir,
        source: 'stored_install_path',
        authoritative: true
      }
    }
  } catch (err) {
    logger.warn(
      LogCategory.SYSTEM,
      `[TranslationModelSetup] 读取已落库翻译插件 install_path 失败，继续回退默认目录: ${
        err instanceof Error ? err.message : String(err)
      }`
    )
  }

  let fallbackErr: unknown
  try {
    const electron = await import('electron')
    const userData = electron.app?.getPath?.('userData')
    if (userData) {
      const fallbackDir = path.join(userData, 'models')
      logger.warn(
        LogCategory.SYSTEM,
        `[TranslationModelSetup] 引擎未就绪且无有效已落库 install_path，回退非权威默认目录: ${fallbackDir}`
      )
      return {
        modelsDir: fallbackDir,
        source: 'userdata_fallback',
        authoritative: false
      }
    }
  } catch (err) {
    fallbackErr = err
    logger.warn(
      LogCategory.SYSTEM,
      `[TranslationModelSetup] 读取 Electron userData 兜底目录失败: ${
        err instanceof Error ? err.message : String(err)
      }`
    )
  }

  throw new Error('ERR_MODELS_DIR_UNAVAILABLE', fallbackErr ? { cause: fallbackErr } : undefined)
}

async function defaultResolveModelsDir(): Promise<string> {
  const resolved = await defaultResolveModelsDirDetailed()
  return resolved.modelsDir
}

function defaultResolveAppRegion(): 'cn' | 'global' {
  const envRegion = String(process.env.FIREFLY_REGION || process.env.APP_REGION || '')
    .trim()
    .toLowerCase()
  if (envRegion === 'cn' || envRegion === 'zh' || envRegion === 'china') {
    return 'cn'
  }
  if (envRegion === 'global' || envRegion === 'overseas') {
    return 'global'
  }
  const locale = Intl.DateTimeFormat().resolvedOptions().locale.toLowerCase()
  return locale.startsWith('zh') ? 'cn' : 'global'
}

export class TranslationModelSetupService {
  private readonly hasCustomModelsDirResolver: boolean
  private readonly resolveModelsDir: () => Promise<string>
  private readonly resolveAppRegion: () => 'cn' | 'global'
  private readonly downloadChunked: (
    options: ChunkDownloadOptions
  ) => Promise<VerifiedDownloadResult>
  private readonly checkDiskSpaceFn: (
    targetPath: string,
    requiredBytes: number
  ) => DiskSpaceCheckResult
  private readonly files: readonly TranslationModelFileSpec[]

  constructor(deps?: TranslationModelSetupDeps) {
    this.hasCustomModelsDirResolver = Boolean(deps?.resolveModelsDir)
    this.resolveModelsDir = deps?.resolveModelsDir ?? defaultResolveModelsDir
    this.resolveAppRegion = deps?.resolveAppRegion ?? defaultResolveAppRegion
    this.downloadChunked =
      deps?.downloadChunked ?? (opts => fileDownloadService.downloadWithFixedBlocks(opts))
    this.checkDiskSpaceFn =
      deps?.checkDiskSpaceFn ??
      ((targetPath, requiredBytes) =>
        checkDiskSpace(targetPath, {
          archiveBytes: requiredBytes,
          maxUncompressedBytes: requiredBytes
        }))
    this.files = deps?.files ?? TRANSLATION_HYMT3_FILES
  }

  public async resolveModelsDirDetailed(): Promise<TranslationModelsDirResolution> {
    if (this.hasCustomModelsDirResolver) {
      return {
        modelsDir: await this.resolveModelsDir(),
        source: 'engine_profile',
        authoritative: true
      }
    }
    return defaultResolveModelsDirDetailed(this.files)
  }

  public async getModelsDir(): Promise<string> {
    const resolved = await this.resolveModelsDirDetailed()
    return resolved.modelsDir
  }

  public async install(options?: {
    modelsDir?: string
    signal?: AbortSignal
    onProgress?: (progress: TranslationModelDownloadProgress) => void
  }): Promise<TranslationInstalledModelPaths> {
    const signal = options?.signal
    const throwIfAborted = (): void => {
      if (signal?.aborted) {
        throw new Error('ERR_CANCELLED')
      }
    }

    throwIfAborted()
    const modelsDir = options?.modelsDir ?? (await this.resolveModelsDir())
    if (!(await validateModelsDir(modelsDir))) {
      throw new Error('ERR_MODELS_DIR_INVALID')
    }

    const totalBytes = this.files.reduce((sum, f) => sum + f.size, 0)
    const existing = resolveInstalledTranslationModelPaths(modelsDir, this.files)
    if (existing) {
      options?.onProgress?.({
        percentage: 100,
        downloadedBytes: totalBytes,
        totalBytes,
        speedBytesPerSec: 0,
        currentFile: TRANSLATION_HYMT3_GGUF_FILENAME
      })
      return existing
    }

    const translationRootDir = path.join(modelsDir, '_translation')
    const finalDir = resolveTranslationModelDir(modelsDir)
    const stagingDir = path.join(translationRootDir, '.staging-hy-mt3-1.8b')

    await fs.promises.mkdir(translationRootDir, { recursive: true })
    const diskCheck = this.checkDiskSpaceFn(translationRootDir, Math.ceil(totalBytes * 1.1))
    if (!diskCheck.sufficient) {
      throw new Error('ERR_DISK_SPACE_INSUFFICIENT')
    }

    await fs.promises.mkdir(stagingDir, { recursive: true })

    const region = this.resolveAppRegion()
    let completedBytes = 0

    for (const fileEntry of this.files) {
      throwIfAborted()
      const destFilePath = path.join(stagingDir, fileEntry.name)

      // 命中已校验边车则秒跳，实现中断后断点续传
      const verifiedBytes = await readVerifiedSidecar(destFilePath, fileEntry.sha256)
      if (verifiedBytes === fileEntry.size) {
        completedBytes += fileEntry.size
        options?.onProgress?.({
          percentage: Math.min(99, Math.round((completedBytes / Math.max(1, totalBytes)) * 100)),
          downloadedBytes: completedBytes,
          totalBytes,
          speedBytesPerSec: 0,
          currentFile: fileEntry.name
        })
        continue
      }

      const candidateUrls = buildTranslationCandidateUrls(fileEntry, region)
      let downloadedOk = false
      let lastErrorMsg = 'ERR_DOWNLOAD_FAILED'

      for (let idx = 0; idx < candidateUrls.length; idx++) {
        throwIfAborted()
        const url = candidateUrls[idx]
        if (!validateModelDownloadUrl(url)) {
          throw new Error(`ERR_INVALID_MODEL_URL: ${url}`)
        }

        let dlRes: VerifiedDownloadResult
        try {
          dlRes = await this.downloadChunked({
            taskId: `translation-hymt3-${fileEntry.name}`,
            urls: [url],
            destPath: destFilePath,
            expectedBytes: fileEntry.size,
            expectedSha256: fileEntry.sha256,
            blockSize: WEMM_MODEL_DOWNLOAD_BLOCK_SIZE,
            maxRedirects: WEMM_MAX_REDIRECTS,
            httpsOnly: true,
            signal,
            onProgress: p => {
              const curBytes = Math.min(totalBytes, completedBytes + p.receivedBytes)
              options?.onProgress?.({
                percentage: Math.min(99, Math.round((curBytes / Math.max(1, totalBytes)) * 100)),
                downloadedBytes: curBytes,
                totalBytes,
                speedBytesPerSec: p.speed ?? 0,
                currentFile: fileEntry.name
              })
            }
          })
        } catch (err: any) {
          throwIfAborted()
          const msg = err instanceof Error ? err.message : String(err ?? '')
          if (msg.includes('407') || err?.errorCode === 'HTTP_407') {
            throw new Error('ERR_PROXY_AUTH_REQUIRED')
          }
          lastErrorMsg = msg || 'ERR_DOWNLOAD_FAILED'
          if (idx + 1 < candidateUrls.length) {
            logger.warn(
              LogCategory.SYSTEM,
              `[TranslationModelSetup] 下载源失败 (${fileEntry.name})，自动切换备用源: ${lastErrorMsg}`
            )
            continue
          }
          break
        }

        throwIfAborted()
        if (dlRes.success) {
          const shaCheck = await streamVerifySha256(destFilePath, fileEntry.sha256)
          if (!shaCheck.valid) {
            lastErrorMsg = 'ERR_CHECKSUM_MISMATCH'
            await fs.promises.unlink(destFilePath).catch(() => {})
            if (idx + 1 < candidateUrls.length) {
              logger.warn(
                LogCategory.SYSTEM,
                `[TranslationModelSetup] 校验失败 (${fileEntry.name})，自动切换备用源重试`
              )
              continue
            }
            break
          }
          await writeVerifiedSidecarAtomic(destFilePath, fileEntry.sha256)
          downloadedOk = true
          break
        }

        lastErrorMsg = dlRes.errorMessage || dlRes.errorCode || 'ERR_DOWNLOAD_FAILED'
        if (dlRes.errorCode === 'HTTP_407' || lastErrorMsg.includes('407')) {
          throw new Error('ERR_PROXY_AUTH_REQUIRED')
        }
        if (idx + 1 < candidateUrls.length) {
          logger.warn(
            LogCategory.SYSTEM,
            `[TranslationModelSetup] 首选源下载失败 (${fileEntry.name}: ${lastErrorMsg})，切换下一个候选源`
          )
        }
      }

      if (!downloadedOk) {
        throw new Error(lastErrorMsg)
      }

      completedBytes += fileEntry.size
      options?.onProgress?.({
        percentage: Math.min(99, Math.round((completedBytes / Math.max(1, totalBytes)) * 100)),
        downloadedBytes: completedBytes,
        totalBytes,
        speedBytesPerSec: 0,
        currentFile: fileEntry.name
      })
    }

    // 原子切换：清理旧目录后将 staging 晋升至最终目录
    throwIfAborted()
    if (fs.existsSync(finalDir)) {
      await fs.promises.rm(finalDir, { recursive: true, force: true })
    }
    await fs.promises.rename(stagingDir, finalDir)

    const installed = resolveInstalledTranslationModelPaths(modelsDir, this.files)
    if (!installed) {
      throw new Error('ERR_INSTALL_VERIFICATION_FAILED')
    }

    options?.onProgress?.({
      percentage: 100,
      downloadedBytes: totalBytes,
      totalBytes,
      speedBytesPerSec: 0,
      currentFile: TRANSLATION_HYMT3_GGUF_FILENAME
    })
    return installed
  }

  public async uninstall(modelsDirOverride?: string): Promise<void> {
    const modelsDir = modelsDirOverride ?? (await this.resolveModelsDir())
    if (!(await validateModelsDir(modelsDir))) {
      return
    }
    const translationRootDir = path.join(modelsDir, '_translation')
    const finalDir = resolveTranslationModelDir(modelsDir)
    const stagingDir = path.join(translationRootDir, '.staging-hy-mt3-1.8b')
    await fs.promises.rm(finalDir, { recursive: true, force: true }).catch(() => {})
    await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => {})
  }
}

let defaultTranslationSetupService: TranslationModelSetupService | null = null

export function getTranslationModelSetupService(): TranslationModelSetupService {
  if (!defaultTranslationSetupService) {
    defaultTranslationSetupService = new TranslationModelSetupService()
  }
  return defaultTranslationSetupService
}
