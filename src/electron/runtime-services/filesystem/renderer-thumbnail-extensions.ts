/**
 * 支持通过前端渲染视口（预览回写或待补队列低并发后台快照）补齐缩略图的扩展名集合。
 *
 * 覆盖后端 Sharp / Omni Tier 0-1 尚未完整支持的 3D / CAD / BIM / 游戏动效 / 矢量设计格式。
 */

import path from 'node:path'
import fsSync from 'node:fs'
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
  '.ai',
  // 字体（通过 Chromium FontFace 生成 512x512 字样封面卡并联动 VLM 风格打标）
  '.ttf',
  '.otf',
  '.woff',
  '.woff2'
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

export interface SnapshotMediaRect {
  x: number
  y: number
  width: number
  height: number
}

export interface SnapshotDomProbe {
  status: string
  detail: string
  hasSpinner: boolean
  hasErrorText: boolean
  hasRenderableMedia: boolean
  mediaRect?: SnapshotMediaRect | null
}

export type SnapshotProbeDecision = 'capture' | 'abort_error' | 'wait'

export const DEFAULT_CAPTURE_SETTLE_MS = 3_500

/**
 * 纯函数：根据隐藏预览窗口 DOM 探测结果与耗时决定下一步动作。
 * 核心防线：凡处于错误态、加载态或尚无有效可渲染介质（canvas/svg/img）时绝不执行 capturePage()，
 * 避免 Flyfish `load-complete` 早于 3D/CAD WebGL 首帧绘制导致截到加载菊花或空白页。
 */
export function evaluateSnapshotProbe(
  probe: SnapshotDomProbe | null,
  elapsedMs: number,
  settleMs = DEFAULT_CAPTURE_SETTLE_MS
): SnapshotProbeDecision {
  if (!probe) return 'wait'
  if (probe.status === 'error' || probe.hasErrorText) {
    return 'abort_error'
  }
  if (!probe.hasRenderableMedia || probe.hasSpinner) {
    return 'wait'
  }
  if (probe.status === 'ready') {
    return 'capture'
  }
  if (elapsedMs >= settleMs && probe.status !== 'loading') {
    return 'capture'
  }
  return 'wait'
}

/**
 * 判断 capturePage() 截取到的画布像素是否为空白/纯色/仅含微小加载菊花的未完成帧。
 * 例如 STEP/IGES 走 occt-import-js WASM 三角化期间，<canvas> 虽已挂载但尚未画出模型
 * （实测此类无效帧 maxStdev≈1.29、entropy≈0.028，而真实 3D/CAD 帧 maxStdev>=2.99、entropy>=0.36）。
 */
export function isCaptureLikelyBlank(stats: {
  channels: Array<{ stdev: number }>
  entropy?: number
}): boolean {
  const rgb = stats.channels.slice(0, 3)
  const maxStdev = rgb.length > 0 ? Math.max(...rgb.map(c => c.stdev || 0)) : 0
  const entropy = typeof stats.entropy === 'number' ? stats.entropy : 1
  return maxStdev < 2.2 && entropy < 0.15
}

/**
 * 解析打包/开发环境下 preload.js 的真实路径。
 * electron-vite 将主进程打包到 `out_build/main/main.js`，与 `window.ts` 一致应指向 `../preload/preload.js`。
 */
export function resolveSnapshotPreloadPath(baseDir: string): string {
  const primary = path.join(baseDir, '../preload/preload.js')
  if (fsSync.existsSync(primary)) return primary
  const fallback = path.join(baseDir, '../../preload/preload.js')
  if (fsSync.existsSync(fallback)) return fallback
  return primary
}
