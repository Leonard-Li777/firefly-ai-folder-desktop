/**
 * 支持通过前端渲染视口（预览回写或待补队列低并发后台快照）补齐缩略图的扩展名集合。
 *
 * 覆盖后端 Sharp / Omni Tier 0-1 尚未完整支持的 3D / CAD / BIM / 游戏动效 / 矢量设计格式。
 */

import path from 'node:path'
import { VISUAL_DESIGN_ASSET_EXTENSIONS } from '@firefly/shared'

export const RENDERER_THUMBNAIL_CAPABLE_EXTS = new Set([
  // 3D / CAD / BIM
  '.glb',
  '.gltf',
  '.ifc',
  '.igs',
  '.iges',
  '.step',
  '.stp',
  '.stl',
  '.obj',
  '.fbx',
  '.ply',
  '.dae',
  '.3mf',
  '.dxf',
  '.dwg',
  '.blend',
  '.blend1',
  // 游戏纹理 / 动效 / 骨骼
  '.ktx2',
  '.lottie',
  '.moc3',
  '.atlas',
  '.hdr',
  '.exr',
  '.dds',
  '.ase',
  '.aseprite',
  // 平面 / 排版 / 矢量设计
  '.eps',
  '.idml',
  '.cdr',
  '.raf',
  '.psd',
  '.psb',
  '.ai'
])

export function isRendererThumbnailCapable(filePath: string): boolean {
  if (!filePath) return false
  const ext = path.extname(filePath).toLowerCase()
  return RENDERER_THUMBNAIL_CAPABLE_EXTS.has(ext)
}

/**
 * 判断文件是否支持「缩略图驱动的视觉分析闭环」（Stage 3 多模态质量评分 + Stage 4 视觉封面标签 + visualTagsApplied/visualEmpty 三态）。
 * 覆盖所有前端渲染补图格式（RENDERER_THUMBNAIL_CAPABLE_EXTS）及 Omni 原生提图的设计/工程视觉资产（VISUAL_DESIGN_ASSET_EXTENSIONS，如 .fig/.sketch/.xd/.af* 等）。
 */
export function isThumbnailVisualAnalysisCapable(filePath: string): boolean {
  if (!filePath) return false
  const ext = path.extname(filePath).toLowerCase()
  return RENDERER_THUMBNAIL_CAPABLE_EXTS.has(ext) || VISUAL_DESIGN_ASSET_EXTENSIONS.has(ext)
}
