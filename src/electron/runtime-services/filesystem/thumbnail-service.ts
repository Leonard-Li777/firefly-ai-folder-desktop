/**
 * 缩略图服务
 * 负责为文件生成缩略图（优先Electron Native，回退到LibreOffice等媒体转换服务）
 */

import { nativeImage, app } from 'electron'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL } from 'node:url'
import {
  logger,
  LogCategory,
  FileCategory,
  isCategory,
  BROWSER_NATIVE_IMAGE_EXTS
} from '@firefly/shared'
import { loggingService } from '../system/logging-service'
import {
  commonResourcePathService,
  COMMON_THUMBNAILS_DIR_NAME
} from './common-resource-path-service'
import type SharpFn from 'sharp'
import { t } from '@app/languages'

// 旧版工作区虚拟目录常量（仅用于历史缩略图清理与只读懒兼容）
const VIRTUAL_DIRECTORY_FOLDER = '.VirtualDirectory'
const THUMBNAIL_FOLDER = '.thumbnail'

export interface ThumbnailGenerationOptions {
  /** 文件ID / 文件内容指纹 */
  fileId: string
  /** 文件路径 */
  filePath: string
  /** 文件虚拟名称（用于命名缩略图） */
  smartName: string
  /** 可选工作目录路径（仅用于旧版工作区缩略图只读懒兼容，新写入一律落盘至全局 COMMON_RESOURCE_PATH） */
  workspaceDirectoryPath?: string
  /** 缩略图尺寸（仅用于Native/Sharp方法，通常用于 Simple 模式） */
  thumbnailSize?: number
  /** 是否为 Simple 模式（Simple 模式下跳过 PDF/Office） */
  isSimple?: boolean
}

export interface ThumbnailResult {
  /** 是否成功 */
  success: boolean
  /** 缩略图路径（全局 CAS 规范下统一为绝对路径，便于跨工作目录共享复用） */
  relativePath?: string
  /** 缩略图绝对路径 */
  absolutePath?: string
  /** 生成方法：native | fallback | sharp */
  method?: 'native' | 'fallback' | 'sharp'
  /** 错误信息 */
  error?: string
}

/**
 * 缩略图服务类
 */
export class ThumbnailService {
  /** 失败的缩略图生成负向缓存集合 */
  private failedThumbnailsSet = new Set<string>()
  private sharpModule: typeof SharpFn | null = null
  private sharpLoadPromise: Promise<typeof SharpFn> | null = null

  private async getSharp(): Promise<typeof SharpFn> {
    if (this.sharpModule) return this.sharpModule
    if (!this.sharpLoadPromise) {
      this.sharpLoadPromise = import('sharp')
        .then(mod => {
          const sharpFn = ((mod as any).default ?? mod) as typeof SharpFn
          try {
            sharpFn.cache({ memory: 32, files: 20, items: 100 })
            sharpFn.concurrency(Math.max(1, Math.floor(os.cpus().length / 2)))
            loggingService.info(
              LogCategory.FILE_PROCESSOR,
              `[缩略图服务] 按需初始化 Sharp 配置: memory=32MB, files=20, items=100, concurrency=${Math.max(1, Math.floor(os.cpus().length / 2))}`
            )
          } catch (error) {
            loggingService.warn(
              LogCategory.FILE_PROCESSOR,
              '[缩略图服务] 初始化 Sharp 配置失败:',
              error
            )
          }
          this.sharpModule = sharpFn
          return sharpFn
        })
        .catch(err => {
          this.sharpLoadPromise = null
          throw err
        })
    }
    return this.sharpLoadPromise
  }

  /**
   * 仅内存缩放图片并返回 WebP Buffer（供 ff-thumb:// 薄协议适配器回落复用，不落盘、不污染 CAS 目录）
   */
  public async renderImageThumbnailBuffer(
    filePath: string,
    maxSize: number
  ): Promise<Buffer | null> {
    try {
      if (!isCategory(filePath, FileCategory.IMAGE)) {
        return null
      }
      const sharp = await this.getSharp()
      const safeSize = Math.max(64, Math.min(1024, Math.round(maxSize || 384)))
      return await sharp(filePath)
        .rotate()
        .resize(safeSize, safeSize, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 80 })
        .toBuffer()
    } catch (error) {
      logger.warn(
        LogCategory.FILE_PROCESSOR,
        `[缩略图服务] Sharp 内存流式缩放失败: ${filePath}`,
        error
      )
      return null
    }
  }

  /**
   * 释放临时解码内存
   */
  public releaseSharpMemory(): void {
    if (!this.sharpModule) return
    try {
      this.sharpModule.cache(false)
      this.sharpModule.cache({ memory: 32, files: 20, items: 100 })
    } catch (error) {
      logger.warn(LogCategory.FILE_PROCESSOR, `[缩略图服务] 释放 Sharp 缓存失败:`, error)
    }
  }

  /**
   * 清除负向缓存
   */
  public clearNegativeCache(): void {
    this.failedThumbnailsSet.clear()
    logger.info(LogCategory.FILE_PROCESSOR, `[缩略图服务] 已清除缩略图负向缓存`)
  }

  /**
   * 检查是否在负向缓存中
   */
  public isFailed(filePath: string, mtimeMs: number): boolean {
    return this.failedThumbnailsSet.has(`${filePath}:${mtimeMs}`)
  }

  /**
   * 获取全局缩略图根目录路径 (<COMMON_RESOURCE_PATH>/thumbnails)
   */
  public getThumbnailDirPath(_workspaceDirectoryPath?: string): string {
    return path.join(commonResourcePathService.getConfiguredRootPath(), COMMON_THUMBNAILS_DIR_NAME)
  }

  /**
   * 确保全局缩略图根目录存在（不再在工作区创建 .VirtualDirectory/.thumbnail）
   */
  public async ensureThumbnailDirectory(_workspaceDirectoryPath?: string): Promise<string> {
    try {
      const resolved = await commonResourcePathService.resolveEffectiveRootPath()
      return path.join(resolved.rootPath, COMMON_THUMBNAILS_DIR_NAME)
    } catch (error) {
      logger.error(LogCategory.FILE_PROCESSOR, `[缩略图服务] 创建全局缩略图目录失败:`, error)
      throw error
    }
  }

  /**
   * 获取并确保指定文件指纹的全局 CAS 二级分桶缩略图写入路径：
   * <COMMON_RESOURCE_PATH>/thumbnails/<ab>/<fileFingerprint>.webp
   */
  public async ensureThumbnailPathForFingerprint(fileFingerprint: string): Promise<string> {
    const ensured = await commonResourcePathService.ensureThumbnailPath(fileFingerprint)
    return ensured.absolutePath
  }

  /**
   * 优先级1：使用Electron Native方法生成缩略图
   */
  private async generateThumbnailNative(
    filePath: string,
    outputPath: string,
    size?: number
  ): Promise<boolean> {
    const normalizedPath = path.resolve(filePath)
    try {
      logger.debug(
        LogCategory.FILE_PROCESSOR,
        `[缩略图服务] 尝试使用Native方法生成缩略图: ${normalizedPath}`
      )

      // 检查方法是否存在（某些平台或Electron版本可能不存在）
      if (typeof (nativeImage as any).createThumbnailFromPath !== 'function') {
        logger.warn(
          LogCategory.FILE_PROCESSOR,
          `[缩略图服务] 当前环境不支持 nativeImage.createThumbnailFromPath`
        )
        return this.generateThumbnailWithSharp(normalizedPath, outputPath, size)
      }

      // 如果未指定尺寸，默认使用 1024 (不再硬编码为 256)
      const finalSize = size || 1024
      const thumbnail = await (nativeImage as any).createThumbnailFromPath(normalizedPath, {
        width: finalSize,
        height: finalSize
      })

      if (!thumbnail || thumbnail.isEmpty()) {
        logger.debug(LogCategory.FILE_PROCESSOR, `[缩略图服务] Native方法返回空图片, 尝试Sharp回退`)
        return this.generateThumbnailWithSharp(normalizedPath, outputPath, size)
      }

      // 获取PNG格式的Buffer
      const buffer = thumbnail.toPNG()

      // 使用Sharp转换为 WebP
      const sharp = await this.getSharp()
      await sharp(buffer).webp({ quality: 90 }).toFile(outputPath)

      logger.debug(
        LogCategory.FILE_PROCESSOR,
        `[缩略图服务] Native方法成功生成 WebP 缩略图: ${outputPath}`
      )
      return true
    } catch (error) {
      // 降低日志级别，因为很多文件类型（如Office）Native方法失败是正常的
      logger.debug(
        LogCategory.FILE_PROCESSOR,
        `[缩略图服务] Native方法生成失败(预期内回退): ${error instanceof Error ? error.message : String(error)}`
      )
      return this.generateThumbnailWithSharp(normalizedPath, outputPath, size)
    }
  }

  /**
   * 辅助方法：直接使用Sharp为常规图片生成缩略图
   */
  private async generateThumbnailWithSharp(
    filePath: string,
    outputPath: string,
    size?: number
  ): Promise<boolean> {
    try {
      if (!isCategory(filePath, FileCategory.IMAGE)) {
        return false
      }

      logger.debug(
        LogCategory.FILE_PROCESSOR,
        `[缩略图服务] 尝试使用Sharp直接生成图片缩略图: ${filePath}`
      )

      const sharp = await this.getSharp()
      const sharpInstance = sharp(filePath)
      if (size && size > 0) {
        sharpInstance.resize(size, size, { fit: 'inside', withoutEnlargement: true })
      }

      await sharpInstance.webp({ quality: 90 }).toFile(outputPath)

      logger.debug(
        LogCategory.FILE_PROCESSOR,
        `[缩略图服务] Sharp方法成功生成 WebP 缩略图: ${outputPath}`
      )
      return true
    } catch (error) {
      logger.warn(LogCategory.FILE_PROCESSOR, `[缩略图服务] Sharp生成图片缩略图失败:`, error)
      return false
    }
  }

  /**
   * 检查全局公共资源池（及旧工作区缓存）中是否已存在指定文件指纹的缩略图
   */
  public async hasThumbnail(
    workspaceDirectoryPath: string | undefined,
    fileFingerprint: string
  ): Promise<{ exists: boolean; relativePath: string; absolutePath: string }> {
    const found = await commonResourcePathService.findExistingThumbnail(
      fileFingerprint,
      workspaceDirectoryPath
    )
    return {
      exists: found.exists,
      relativePath: found.absolutePath,
      absolutePath: found.absolutePath
    }
  }

  /**
   * 为 Spine Texture Atlas (.atlas) 生成缩略图：
   * 1. 若同目录下存在其引用的位图贴图（如 spineboy.png），直接用 Sharp 缩放该贴图；
   * 2. 否则解析全部精灵区域边界，生成深色高对比度 SVG 排布图并由 Sharp 栅格化为 WebP。
   */
  private async generateAtlasThumbnailWithSharp(
    filePath: string,
    outputPath: string,
    size?: number
  ): Promise<boolean> {
    try {
      const stat = await fs.stat(filePath)
      if (stat.size <= 0 || stat.size > 4 * 1024 * 1024) return false
      const text = await fs.readFile(filePath, 'utf-8')
      const lines = text.split(/\r?\n/)

      let pageImage = ''
      let pageW = 0
      let pageH = 0
      const regions: Array<{ x: number; y: number; w: number; h: number; rotate: number }> = []
      let inFirstPage = false
      let curRegion: { x: number; y: number; w: number; h: number; rotate: number } | null = null

      const parseNums = (v: string) =>
        v
          .split(',')
          .map(s => Number(s.trim()))
          .filter(n => Number.isFinite(n))

      for (const rawLine of lines) {
        const trimmed = rawLine.trim()
        if (!trimmed) {
          if (curRegion) {
            regions.push(curRegion)
            curRegion = null
          }
          if (inFirstPage) break
          continue
        }
        const isIndented = rawLine.startsWith(' ') || rawLine.startsWith('\t')
        const colonIdx = trimmed.indexOf(':')
        if (!isIndented && colonIdx < 0) {
          if (!inFirstPage) {
            inFirstPage = true
            pageImage = trimmed
          } else {
            if (curRegion) regions.push(curRegion)
            curRegion = { x: 0, y: 0, w: 0, h: 0, rotate: 0 }
          }
          continue
        }
        if (colonIdx > 0 && inFirstPage) {
          const key = trimmed.slice(0, colonIdx).trim().toLowerCase()
          const val = trimmed.slice(colonIdx + 1).trim()
          if (!curRegion) {
            if (key === 'size') {
              const [w, h] = parseNums(val)
              if (w > 0 && h > 0) {
                pageW = w
                pageH = h
              }
            }
          } else {
            if (key === 'bounds') {
              const [x, y, w, h] = parseNums(val)
              if ([x, y, w, h].every(n => Number.isFinite(n))) {
                curRegion.x = x
                curRegion.y = y
                curRegion.w = w
                curRegion.h = h
              }
            } else if (key === 'xy') {
              const [x, y] = parseNums(val)
              if (Number.isFinite(x) && Number.isFinite(y)) {
                curRegion.x = x
                curRegion.y = y
              }
            } else if (key === 'size') {
              const [w, h] = parseNums(val)
              if (Number.isFinite(w) && Number.isFinite(h)) {
                curRegion.w = w
                curRegion.h = h
              }
            } else if (key === 'rotate') {
              if (val === 'true') curRegion.rotate = 90
              else {
                const deg = Number(val)
                if (Number.isFinite(deg)) curRegion.rotate = deg
              }
            }
          }
        }
      }
      if (curRegion) regions.push(curRegion)
      if (!inFirstPage) return false

      // 优先复用同目录同名贴图
      if (pageImage && /\.(png|jpg|jpeg|webp)$/i.test(pageImage)) {
        const siblingPath = path.join(path.dirname(filePath), path.basename(pageImage))
        try {
          await fs.access(siblingPath)
          const ok = await this.generateThumbnailWithSharp(siblingPath, outputPath, size)
          if (ok) return true
        } catch {
          // 同目录无贴图，继续走纯 SVG 精灵边界图
        }
      }

      if (pageW <= 0 || pageH <= 0) {
        for (const r of regions) {
          const dw = r.rotate === 90 || r.rotate === 270 ? r.h : r.w
          const dh = r.rotate === 90 || r.rotate === 270 ? r.w : r.h
          pageW = Math.max(pageW, r.x + dw + 8)
          pageH = Math.max(pageH, r.y + dh + 8)
        }
      }
      if (pageW <= 0 || pageH <= 0) return false

      const palette = [
        '#38bdf8',
        '#34d399',
        '#a78bfa',
        '#fbbf24',
        '#f472b6',
        '#fb7185',
        '#22d3ee',
        '#818cf8'
      ]
      const rects = regions
        .slice(0, 600)
        .map((r, idx) => {
          const dw = Math.max(1, r.rotate === 90 || r.rotate === 270 ? r.h : r.w)
          const dh = Math.max(1, r.rotate === 90 || r.rotate === 270 ? r.w : r.h)
          const color = palette[idx % palette.length]
          return `<rect x="${r.x}" y="${r.y}" width="${dw}" height="${dh}" fill="${color}" fill-opacity="0.28" stroke="${color}" stroke-width="${Math.max(1.5, Math.min(pageW, pageH) / 180)}"/>`
        })
        .join('')

      const maxSize = Math.max(64, size || 512)
      const scale = maxSize / Math.max(pageW, pageH)
      const outW = Math.max(1, Math.round(pageW * scale))
      const outH = Math.max(1, Math.round(pageH * scale))
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${outW}" height="${outH}" viewBox="0 0 ${pageW} ${pageH}"><rect width="${pageW}" height="${pageH}" fill="#0f172a"/>${rects}</svg>`
      const sharp = await this.getSharp()
      await sharp(Buffer.from(svg)).webp({ quality: 90 }).toFile(outputPath)
      return true
    } catch (error) {
      logger.debug(
        LogCategory.FILE_PROCESSOR,
        `[缩略图服务] .atlas SVG 缩略图生成失败: ${filePath}`,
        error
      )
      return false
    }
  }

  /**
   * 为 Adobe InDesign IDML (.idml) 生成首页矢量缩略图：
   * 解析 IDML ZIP 容器内的首页尺寸、矢量图形与文本框，直接拼装纯 SVG 并由 Sharp 栅格化为 WebP。
   */
  private async generateIdmlThumbnailWithSharp(
    filePath: string,
    outputPath: string,
    size?: number
  ): Promise<boolean> {
    try {
      const stat = await fs.stat(filePath)
      if (stat.size <= 0 || stat.size > 32 * 1024 * 1024) return false
      const raw = await fs.readFile(filePath)
      const { parseIdmlBuffer } = await import('../../../renderer/lib/idml-parser')
      const doc = await parseIdmlBuffer(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength))
      const page = doc?.pages?.[0]
      if (!page || page.widthPt <= 0 || page.heightPt <= 0) return false

      const escapeXml = (s: string) =>
        s
          // eslint-disable-next-line no-control-regex
          .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')

      const parts: string[] = [
        `<rect x="0" y="0" width="${page.widthPt}" height="${page.heightPt}" fill="#ffffff"/>`
      ]

      for (const shape of page.shapes.slice(0, 400)) {
        const fill = shape.fillColor && shape.fillColor !== 'none' ? shape.fillColor : 'none'
        const stroke =
          shape.strokeColor && shape.strokeColor !== 'none' ? shape.strokeColor : 'none'
        const sw = shape.strokeWeight > 0 ? shape.strokeWeight : 0
        if (shape.pathData) {
          parts.push(
            `<path d="${escapeXml(shape.pathData)}" fill="${escapeXml(fill)}" stroke="${escapeXml(stroke)}" stroke-width="${sw}"/>`
          )
        }
      }

      for (const tf of page.textFrames.slice(0, 120)) {
        if (tf.fillColor && tf.fillColor !== 'none') {
          parts.push(
            `<rect x="${tf.x}" y="${tf.y}" width="${tf.width}" height="${tf.height}" fill="${escapeXml(tf.fillColor)}"/>`
          )
        }
        if (tf.strokeColor && tf.strokeColor !== 'none' && tf.strokeWeight > 0) {
          parts.push(
            `<rect x="${tf.x}" y="${tf.y}" width="${tf.width}" height="${tf.height}" fill="none" stroke="${escapeXml(tf.strokeColor)}" stroke-width="${tf.strokeWeight}"/>`
          )
        }
        const paragraphs = tf.story?.paragraphs ?? []
        let cursorY = tf.y
        for (const p of paragraphs) {
          const lineText = p.runs
            .map(r => r.text)
            .join('')
            .trim()
          const firstRun = p.runs[0]
          const fontSize = Math.max(4, Math.min(72, firstRun?.pointSize ?? 10))
          cursorY += fontSize * 1.25
          if (cursorY > tf.y + tf.height + fontSize) break
          if (!lineText) continue
          const fillColor =
            firstRun?.fillColor && firstRun.fillColor !== 'none' ? firstRun.fillColor : '#111827'
          const anchor =
            p.justification === 'center' ? 'middle' : p.justification === 'right' ? 'end' : 'start'
          const textX =
            p.justification === 'center'
              ? tf.x + tf.width / 2
              : p.justification === 'right'
                ? tf.x + tf.width - 2
                : tf.x + 2
          parts.push(
            `<text x="${textX}" y="${cursorY}" text-anchor="${anchor}" fill="${escapeXml(fillColor)}" font-size="${fontSize}" font-family="sans-serif">${escapeXml(lineText.slice(0, 80))}</text>`
          )
        }
      }

      const maxSize = Math.max(64, size || 512)
      const scale = maxSize / Math.max(page.widthPt, page.heightPt)
      const outW = Math.max(1, Math.round(page.widthPt * scale))
      const outH = Math.max(1, Math.round(page.heightPt * scale))
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${outW}" height="${outH}" viewBox="0 0 ${page.widthPt} ${page.heightPt}">${parts.join('')}</svg>`
      const sharp = await this.getSharp()
      await sharp(Buffer.from(svg)).webp({ quality: 90 }).toFile(outputPath)
      return true
    } catch (error) {
      logger.debug(
        LogCategory.FILE_PROCESSOR,
        `[缩略图服务] .idml SVG 缩略图生成失败: ${filePath}`,
        error
      )
      return false
    }
  }

  /**
   * 优先级2：使用 Omni 原生微服务引擎生成文档/多媒体预览缩略图
   */
  public async generateThumbnailFallback(
    filePath: string,
    outputPath: string,
    _fileId?: string,
    options?: { skipIfExists?: boolean; enableOfficeCover?: boolean }
  ): Promise<boolean> {
    try {
      // 优先检查磁盘目标路径是否已经存在缩略图
      try {
        await fs.access(outputPath)
        logger.debug(
          LogCategory.FILE_PROCESSOR,
          `[缩略图服务] 目标缩略图已存在于磁盘，跳过 Omni 生成并直接复用: ${outputPath}`
        )
        return true
      } catch {
        // 缩略图不存在，继续请求生成
      }

      // 若指定了跳过已有生成，则直接退出
      if (options?.skipIfExists) {
        return false
      }

      const { omniService } = await import('../system/omni-service')
      const coverBuffer = await omniService.getFileCover(filePath, {
        skipIfExistsPath: outputPath,
        enableOfficeCover: options?.enableOfficeCover
      })
      if (coverBuffer && coverBuffer.length > 0) {
        const fs = await import('node:fs/promises')
        await fs.mkdir(path.dirname(outputPath), { recursive: true })
        await fs.writeFile(outputPath, coverBuffer)
        return true
      }
      return false
    } catch (error) {
      logger.warn(LogCategory.FILE_PROCESSOR, `[缩略图服务] Omni 微服务生成缩略图失败:`, error)
      return false
    }
  }

  /**
   * 供 Stage 2 分析流水线直接调用：对轻量纯矢量/结构化设计资产（.atlas / .idml）
   * 走 Sharp SVG 栅格化极速出图，无需退化到隐藏 BrowserWindow 截帧。
   */
  public async generateVectorAssetThumbnail(
    filePath: string,
    outputPath: string,
    size?: number
  ): Promise<boolean> {
    const lowerExt = path.extname(filePath).toLowerCase()
    if (lowerExt === '.atlas') {
      return this.generateAtlasThumbnailWithSharp(filePath, outputPath, size)
    }
    if (lowerExt === '.idml') {
      return this.generateIdmlThumbnailWithSharp(filePath, outputPath, size)
    }
    return false
  }

  /**
   * 生成缩略图(主入口)
   */
  async generateThumbnail(options: ThumbnailGenerationOptions): Promise<ThumbnailResult> {
    let cacheKey: string | undefined
    try {
      const {
        fileId,
        filePath,
        smartName,
        workspaceDirectoryPath,
        thumbnailSize,
        isSimple = false
      } = options

      // Simple 模式跳过 PDF/Office
      if (
        isSimple &&
        (isCategory(filePath, FileCategory.OFFICE) || filePath.toLowerCase().endsWith('.pdf'))
      ) {
        return {
          success: false,
          error: t('Simple 模式下跳过 PDF/Office 缩略图生成')
        }
      }

      // 获取文件状态以读取 mtime 并生成 cacheKey
      let stats: any
      try {
        stats = await fs.stat(filePath)
        const mtimeMs = stats.mtimeMs
        cacheKey = `${filePath}:${mtimeMs}`
      } catch {
        return {
          success: false,
          error: t('文件不存在: {filePath}', { filePath })
        }
      }

      // 检查负向缓存
      if (this.failedThumbnailsSet.has(cacheKey)) {
        logger.debug(
          LogCategory.FILE_PROCESSOR,
          `[缩略图服务] 匹配负向缓存，快速返回失败结果: ${filePath}`
        )
        return {
          success: false,
          error: t('所有缩略图生成方法都失败（缓存）')
        }
      }

      // 0. 优先检查全局 CAS 资源池（及历史目录/旧工作区）是否已存在该缩略图，实现跨工作目录零重复计算复用
      const existingThumb = await commonResourcePathService.findExistingThumbnail(
        fileId,
        workspaceDirectoryPath
      )
      if (existingThumb.exists) {
        logger.debug(
          LogCategory.FILE_PROCESSOR,
          `[缩略图服务] 命中现有缩略图 (${existingThumb.source})，直接复用: ${existingThumb.absolutePath}`
        )
        return {
          success: true,
          relativePath: existingThumb.absolutePath,
          absolutePath: existingThumb.absolutePath,
          method: 'sharp'
        }
      }

      // 确保全局 CAS 二级分桶目录存在，并获取写入绝对路径
      const thumbnailAbsPath = await this.ensureThumbnailPathForFingerprint(fileId)
      const relativePath = thumbnailAbsPath

      // 优先级0: 如果是常规图像格式，直接使用 Sharp 以获得最佳稳定性和速度
      if (isCategory(filePath, FileCategory.IMAGE)) {
        const sharpSuccess = await this.generateThumbnailWithSharp(
          filePath,
          thumbnailAbsPath,
          thumbnailSize
        )
        if (sharpSuccess) {
          return {
            success: true,
            relativePath,
            absolutePath: thumbnailAbsPath,
            method: 'sharp'
          }
        }
      }

      // 优先级0.5: 轻量纯矢量/结构化设计资产（.atlas / .idml）直接由 Sharp SVG 栅格化极速出图（零 BrowserWindow）
      const lowerExt = path.extname(filePath).toLowerCase()
      if (lowerExt === '.atlas') {
        const atlasSuccess = await this.generateAtlasThumbnailWithSharp(
          filePath,
          thumbnailAbsPath,
          thumbnailSize
        )
        if (atlasSuccess) {
          return {
            success: true,
            relativePath,
            absolutePath: thumbnailAbsPath,
            method: 'sharp'
          }
        }
      } else if (lowerExt === '.idml') {
        const idmlSuccess = await this.generateIdmlThumbnailWithSharp(
          filePath,
          thumbnailAbsPath,
          thumbnailSize
        )
        if (idmlSuccess) {
          return {
            success: true,
            relativePath,
            absolutePath: thumbnailAbsPath,
            method: 'sharp'
          }
        }
      }

      // 优先级1:尝试Native方法 (视频、特殊格式等)
      const nativeSuccess = await this.generateThumbnailNative(
        filePath,
        thumbnailAbsPath,
        thumbnailSize
      )

      if (nativeSuccess) {
        return {
          success: true,
          relativePath,
          absolutePath: thumbnailAbsPath,
          method: 'native'
        }
      }

      // 优先级2:尝试Fallback方法(仅Office/PDF)
      logger.debug(
        LogCategory.FILE_PROCESSOR,
        `[缩略图服务] Native方法失败或不支持, 尝试Fallback方法`
      )
      const fallbackSuccess = await this.generateThumbnailFallback(
        filePath,
        thumbnailAbsPath,
        fileId
      )

      if (fallbackSuccess) {
        return {
          success: true,
          relativePath,
          absolutePath: thumbnailAbsPath,
          method: 'fallback'
        }
      }

      // 两种方法都失败
      if (cacheKey) {
        this.failedThumbnailsSet.add(cacheKey)
      }
      return {
        success: false,
        error: t('所有缩略图生成方法都失败')
      }
    } catch (error) {
      logger.error(LogCategory.FILE_PROCESSOR, `[缩略图服务] 生成缩略图异常:`, error)
      if (cacheKey) {
        this.failedThumbnailsSet.add(cacheKey)
      }
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
      }
    } finally {
      this.releaseSharpMemory()
    }
  }

  /**
   * 删除缩略图文件（兼容全局绝对路径与历史相对路径）
   */
  async deleteThumbnail(thumbnailPath: string, workspaceDirectoryPath?: string): Promise<boolean> {
    try {
      const absolutePath = path.isAbsolute(thumbnailPath)
        ? thumbnailPath
        : workspaceDirectoryPath
          ? path.join(workspaceDirectoryPath, thumbnailPath)
          : thumbnailPath
      await fs.unlink(absolutePath)
      logger.debug(LogCategory.FILE_PROCESSOR, `[缩略图服务] 已删除缩略图: ${absolutePath}`)
      return true
    } catch (error) {
      logger.warn(LogCategory.FILE_PROCESSOR, `[缩略图服务] 删除缩略图失败:`, error)
      return false
    }
  }

  /**
   * 清理某个工作目录下的所有缩略图
   */
  async cleanupThumbnailDirectory(workspaceDirectoryPath: string): Promise<void> {
    try {
      const thumbnailDir = path.join(
        workspaceDirectoryPath,
        VIRTUAL_DIRECTORY_FOLDER,
        THUMBNAIL_FOLDER
      )

      try {
        await fs.access(thumbnailDir)
        await fs.rm(thumbnailDir, { recursive: true, force: true })
        logger.debug(LogCategory.FILE_PROCESSOR, `[缩略图服务] 已清理缩略图目录: ${thumbnailDir}`)
      } catch {
        // 目录不存在,无需清理
      }
    } catch (error) {
      logger.error(LogCategory.FILE_PROCESSOR, `[缩略图服务] 清理缩略图目录失败:`, error)
    }
  }

  /**
   * 获取或生成浏览器不支持的图片的转码原图（统一落盘至全局 CAS 目录）
   */
  async getOrGenerateOriginalTranscodedImage(
    filePath: string,
    fileFingerprint: string,
    _smartName: string,
    workspaceDirectoryPath?: string
  ): Promise<{ success: boolean; absolutePath?: string; relativePath?: string; error?: string }> {
    try {
      // 1. 优先复用全局 CAS 或历史缓存
      const existing = await commonResourcePathService.findExistingThumbnail(
        fileFingerprint,
        workspaceDirectoryPath
      )
      if (existing.exists) {
        return {
          success: true,
          absolutePath: existing.absolutePath,
          relativePath: existing.absolutePath
        }
      }

      const transcodedAbsPath = await this.ensureThumbnailPathForFingerprint(fileFingerprint)
      const relativePath = transcodedAbsPath

      // 2. 检查源文件是否存在
      try {
        await fs.access(filePath)
      } catch {
        return {
          success: false,
          error: t('原文件不存在: {filePath}', { filePath })
        }
      }

      // 3. 转码为原尺寸 webp
      logger.debug(
        LogCategory.FILE_PROCESSOR,
        `[缩略图服务] 正在对不支持的图片进行原尺寸转码 WebP: ${filePath} -> ${transcodedAbsPath}`
      )

      // 优先使用 Sharp 进行全尺寸转码
      const sharp = await this.getSharp()
      try {
        await sharp(filePath).webp({ quality: 90 }).toFile(transcodedAbsPath)

        return {
          success: true,
          absolutePath: transcodedAbsPath,
          relativePath
        }
      } catch (sharpError) {
        logger.error(
          LogCategory.FILE_PROCESSOR,
          `[缩略图服务] 使用 Sharp 转码失败，尝试使用 Electron Native 进行转码:`,
          sharpError
        )

        // 回退到 Electron Native 转码
        if (typeof (nativeImage as any).createThumbnailFromPath === 'function') {
          let width = 2048
          let height = 2048
          try {
            const metadata = await sharp(filePath).metadata()
            if (metadata.width && metadata.height) {
              width = metadata.width
              height = metadata.height
            }
          } catch (e) {
            logger.warn(LogCategory.FILE_WATCHER, '获取图片尺寸元数据失败:', filePath, e)
          }

          const thumbnail = await (nativeImage as any).createThumbnailFromPath(
            path.resolve(filePath),
            { width, height }
          )
          if (thumbnail && !thumbnail.isEmpty()) {
            const buffer = thumbnail.toPNG()
            await sharp(buffer).webp({ quality: 90 }).toFile(transcodedAbsPath)

            return {
              success: true,
              absolutePath: transcodedAbsPath,
              relativePath
            }
          }
        }

        throw new Error('Sharp 与 Native 转码均失败')
      }
    } catch (error) {
      logger.error(LogCategory.FILE_PROCESSOR, `[缩略图服务] 原尺寸转码异常:`, error)
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
      }
    } finally {
      this.releaseSharpMemory()
    }
  }
}

// 导出单例
export const thumbnailService = new ThumbnailService()
