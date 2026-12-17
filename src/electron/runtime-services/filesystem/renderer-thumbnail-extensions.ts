/**
 * 支持通过前端渲染视口（预览回写或待补队列低并发后台快照）补齐缩略图的扩展名集合。
 *
 * 覆盖后端 Sharp / Omni Tier 0-1 尚未完整支持的 3D / CAD / BIM / 游戏动效 / 矢量设计格式。
 */

import path from 'node:path'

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
