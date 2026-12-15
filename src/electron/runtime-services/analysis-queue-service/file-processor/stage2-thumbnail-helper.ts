import fs from 'node:fs'
import path from 'node:path'
import { LogCategory, logger, isDecodableImage } from '@firefly/shared'
import type { AnydocAsset } from '../../system/anydoc-service'
import { thumbnailService } from '../../filesystem/thumbnail-service'

/**
 * 统一缩略图绝对路径解析：
 * - 兼容全局 CAS 绝对路径（原样返回，避免 Windows 下二次 path.join 拼出非法路径）
 * - 兼容工作区相对路径（root 缺失或空串时安全返回 undefined 不抛错）
 */
export function resolveThumbnailAbsolutePath(
  rootWorkspaceDirPath: string | undefined,
  thumbnailPath: string | undefined
): string | undefined {
  if (!thumbnailPath || !thumbnailPath.trim()) {
    return undefined
  }
  const trimmed = thumbnailPath.trim()
  if (path.isAbsolute(trimmed) || /^[a-zA-Z]:[\\/]/.test(trimmed)) {
    return trimmed
  }
  if (!rootWorkspaceDirPath || !rootWorkspaceDirPath.trim()) {
    return undefined
  }
  return path.join(rootWorkspaceDirPath, trimmed)
}

export async function resolveStage2ThumbTask(params: {
  itemName: string
  filePath: string
  fileFingerprint: string
  enhancedSmartName: string
  effectiveVirtualPath: string
  isImage: boolean
  isNativeImage: boolean
  enableOfficeCover: boolean
  existingThumbnailPath?: string
  existingThumbCheck: { exists: boolean; absolutePath: string }
  rootWorkspaceDir: { path: string }
  existingWorkspaceFile: any
}): Promise<string | undefined> {
  const {
    itemName,
    filePath,
    fileFingerprint,
    enhancedSmartName,
    effectiveVirtualPath,
    isImage,
    isNativeImage,
    enableOfficeCover,
    existingThumbnailPath,
    existingThumbCheck,
    rootWorkspaceDir,
    existingWorkspaceFile
  } = params

  if (existingThumbnailPath) return existingThumbnailPath

  // 物理磁盘优先复用检查：若全局 CAS 或历史目录已存在该文件指纹的缩略图，直接复用，不重复生成
  if (existingThumbCheck.exists) {
    return existingThumbCheck.absolutePath
  }

  if (isNativeImage) {
    // 浏览器原生格式：直接引用原图
    return path.relative(rootWorkspaceDir.path, filePath)
  }

  // 仅对 Sharp/NativeImage 可解码的图片格式做原尺寸转码；dwg/dxf/RAW 等 CAD 矢量与相机 RAW 格式无法被图像解码器读取，交给下方通用兜底路径
  if (isImage && isDecodableImage(effectiveVirtualPath)) {
    try {
      const thumbResult = await thumbnailService.getOrGenerateOriginalTranscodedImage(
        filePath,
        fileFingerprint,
        enhancedSmartName,
        rootWorkspaceDir?.path
      )
      return thumbResult.success ? thumbResult.absolutePath : undefined
    } catch (thumbErr) {
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        `[FileProcessor] 生成缩略图失败 (${itemName}):`,
        thumbErr
      )
      return undefined
    }
  }

  // PDF/Office/视频/多媒体等：统一通过 Omni 微服务获取封面缩略图，落盘至全局 CAS 目录
  if (fileFingerprint) {
    try {
      const outPath = await thumbnailService.ensureThumbnailPathForFingerprint(fileFingerprint)
      const success = await (thumbnailService as any).generateThumbnailFallback(
        filePath,
        outPath,
        String(existingWorkspaceFile?.id || ''),
        { skipIfExists: existingThumbCheck.exists, enableOfficeCover }
      )
      if (success) {
        return outPath
      }
    } catch (err: any) {
      logger.debug(
        LogCategory.ANALYSIS_QUEUE,
        `[FileProcessor] Omni 封面缩略图生成跳过: ${err?.message || err}`
      )
    }
  }

  return undefined
}

/** 封面降级：当无 markitdownserver / Omni 直出封面时，降级为 anydoc 尺寸最大图片 */
export async function resolveAnydocFallbackCover(params: {
  assets?: AnydocAsset[]
  filePath: string
  rootWorkspacePath: string
}): Promise<string | undefined> {
  const { assets, filePath, rootWorkspacePath } = params
  if (!assets || assets.length === 0) return undefined
  let anydocCover: AnydocAsset | null = null
  let maxArea = -1
  for (const asset of assets) {
    const area = (asset.width ?? 0) * (asset.height ?? 0)
    if (area > maxArea) {
      maxArea = area
      anydocCover = asset
    }
  }
  if (!anydocCover) return undefined
  let absoluteCoverPath = anydocCover.path
  if (!path.isAbsolute(absoluteCoverPath)) {
    const resolvedPath = path.resolve(path.dirname(filePath), anydocCover.path)
    const exists = await fs.promises
      .access(resolvedPath)
      .then(() => true)
      .catch(() => false)
    absoluteCoverPath = exists ? resolvedPath : path.resolve(rootWorkspacePath, anydocCover.path)
  }
  return path.relative(rootWorkspacePath, absoluteCoverPath)
}
