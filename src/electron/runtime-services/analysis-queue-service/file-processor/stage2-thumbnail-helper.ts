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
  /** 用户主动点击“重新分析”时跳过旧 CAS 缩略图复用并清理旧缓存，允许重建修复受损封面 */
  forceReanalyze?: boolean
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
    existingWorkspaceFile,
    forceReanalyze = false
  } = params

  const lowerExt = path.extname(filePath).toLowerCase()
  const isSharpVectorAsset = lowerExt === '.idml' || lowerExt === '.atlas'

  // 仅当 Stage 2 自身具备确定性重绘能力（.idml/.atlas Sharp 矢量直出）且用户触发 forceReanalyze 时跳过旧缓存重绘；
  // 其他前端渲染器补图格式（.blend/.igs/.step/.glb/.ttf 等）在 D1 视觉回流时也会带 forceReanalyze=true，
  // 必须保留当前指纹刚生成好的 CAS 缩略图供 Stage 3/4 视觉分析，严禁在此删除！
  // 优先校验按当前 fileFingerprint 命中的 CAS 缩略图，仅当指纹未变化时才回退复用 DB 旧 existingThumbnailPath，
  // 防止文件就地修改后新指纹误沿用旧版本的陈旧缩略图。
  if (!(forceReanalyze && isSharpVectorAsset)) {
    if (existingThumbCheck.exists) {
      return existingThumbCheck.absolutePath
    }
    const fingerprintUnchanged =
      !fileFingerprint ||
      !existingWorkspaceFile?.file_fingerprint ||
      existingWorkspaceFile.file_fingerprint === fileFingerprint
    if (existingThumbnailPath && fingerprintUnchanged) {
      const resolvedExisting = resolveThumbnailAbsolutePath(
        rootWorkspaceDir?.path,
        existingThumbnailPath
      )
      if (!resolvedExisting || fs.existsSync(resolvedExisting)) {
        return existingThumbnailPath
      }
    }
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

  // PDF/Office/视频/多媒体/矢量设计资产等：优先 Sharp 矢量出图（.idml/.atlas），再走 Omni 微服务，落盘至全局 CAS 目录
  if (fileFingerprint) {
    try {
      const outPath = await thumbnailService.ensureThumbnailPathForFingerprint(fileFingerprint)
      const vectorSuccess = await thumbnailService.generateVectorAssetThumbnail(filePath, outPath)
      if (vectorSuccess) {
        return outPath
      }
      const success = await (thumbnailService as any).generateThumbnailFallback(
        filePath,
        outPath,
        String(existingWorkspaceFile?.id || ''),
        { skipIfExists: !forceReanalyze && existingThumbCheck.exists, enableOfficeCover }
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
