/**
 * IFC BIM 3D 交互视口组件（纯 Three.js，零 WASM 依赖）
 *
 * 渲染由 `parseIfcModel` 提取的建筑构件三角网格（含不透明主体与半透明玻璃门窗），
 * 支持鼠标拖拽旋转、滚轮缩放、右键平移、线框模式切换与视角重置。
 */

import React, { useEffect, useRef, useState } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { t } from '@app/languages'
import { MaterialIcon } from '../../../lib/utils'
import type { IfcParseResult } from '../../../lib/ifc-parser'
import { captureCanvasThumbnail } from '../../../lib/renderer-thumbnail-capture'
import {
  formatWebGLRenderErrorReason,
  type WebGLRenderErrorInfo
} from '../../../lib/webgl-error-utils'

export interface IfcThreeViewportProps {
  data: IfcParseResult
  filePath?: string
  fileName: string
  theme?: 'light' | 'dark' | 'system'
}

export const IfcThreeViewport: React.FC<IfcThreeViewportProps> = ({
  data,
  filePath,
  fileName,
  theme = 'system'
}) => {
  const containerRef = useRef<HTMLDivElement>(null)
  const controlsRef = useRef<any>(null)
  const cameraRef = useRef<any>(null)
  const initialCamPosRef = useRef<any>(new THREE.Vector3(15, 12, 15))
  const initialTargetRef = useRef<any>(new THREE.Vector3(0, 2, 0))
  const materialsRef = useRef<any[]>([])
  const autoRestoreCountRef = useRef(0)

  const [wireframe, setWireframe] = useState(false)
  const [webglError, setWebglError] = useState<WebGLRenderErrorInfo | null>(null)
  const [retryNonce, setRetryNonce] = useState(0)

  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    let disposed = false
    let rafId = 0

    const isDark =
      theme === 'dark' ||
      (theme === 'system' &&
        typeof window !== 'undefined' &&
        window.matchMedia?.('(prefers-color-scheme: dark)').matches)

    const width = Math.max(container.clientWidth, 320)
    const height = Math.max(container.clientHeight, 240)

    const scene = new THREE.Scene()
    scene.background = new THREE.Color(isDark ? 0x0f172a : 0xf1f5f9)

    const r = Math.max(data.bounds.radius, 1)
    const camera = new THREE.PerspectiveCamera(45, width / height, Math.max(r / 500, 0.05), r * 80)
    cameraRef.current = camera

    setWebglError(null)

    let renderer: any
    try {
      renderer = new THREE.WebGLRenderer({
        antialias: true,
        powerPreference: 'high-performance'
      })
    } catch (err) {
      setWebglError(formatWebGLRenderErrorReason(err))
      return
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    renderer.setSize(width, height)
    renderer.outputColorSpace = THREE.SRGBColorSpace
    renderer.toneMapping = THREE.ACESFilmicToneMapping
    renderer.toneMappingExposure = 1.08
    container.innerHTML = ''
    container.appendChild(renderer.domElement)

    const onContextLost = (e: Event) => {
      e.preventDefault()
      cancelAnimationFrame(rafId)
      setWebglError(formatWebGLRenderErrorReason('webglcontextlost'))
    }
    const onContextRestored = () => {
      // 最多自动恢复 1 次，避免显存持续不足时触发 GPU 重启抖动循环
      if (!disposed && autoRestoreCountRef.current < 1) {
        autoRestoreCountRef.current += 1
        setRetryNonce(n => n + 1)
      }
    }
    renderer.domElement.addEventListener('webglcontextlost', onContextLost, false)
    renderer.domElement.addEventListener('webglcontextrestored', onContextRestored, false)

    const controls = new OrbitControls(camera, renderer.domElement)
    controls.enableDamping = true
    controls.dampingFactor = 0.08
    controlsRef.current = controls

    // 建筑日光照明
    const hemi = new THREE.HemisphereLight(0xffffff, isDark ? 0x334155 : 0x94a3b8, 1.15)
    hemi.position.set(0, r * 4, 0)
    scene.add(hemi)

    const sun = new THREE.DirectionalLight(0xfffbeb, 1.55)
    sun.position.set(r * 1.8, r * 2.6, r * 1.5)
    scene.add(sun)

    const fill = new THREE.DirectionalLight(0xdbeafe, 0.65)
    fill.position.set(-r * 1.6, r * 1.2, -r * 1.4)
    scene.add(fill)

    const geometries: any[] = []
    const materials: any[] = []

    // 不透明建筑主体
    if (data.opaqueMesh.triangleCount > 0) {
      const geom = new THREE.BufferGeometry()
      geom.setAttribute('position', new THREE.BufferAttribute(data.opaqueMesh.positions, 3))
      geom.setAttribute('color', new THREE.BufferAttribute(data.opaqueMesh.colors, 3))
      geom.computeVertexNormals()
      geometries.push(geom)

      const mat = new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.72,
        metalness: 0.05,
        side: THREE.DoubleSide,
        flatShading: true
      })
      materials.push(mat)
      scene.add(new THREE.Mesh(geom, mat))
    }

    // 半透明玻璃门窗
    if (data.glassMesh.triangleCount > 0) {
      const geom = new THREE.BufferGeometry()
      geom.setAttribute('position', new THREE.BufferAttribute(data.glassMesh.positions, 3))
      geom.setAttribute('color', new THREE.BufferAttribute(data.glassMesh.colors, 3))
      geom.computeVertexNormals()
      geometries.push(geom)

      const mat = new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.18,
        metalness: 0.1,
        transparent: true,
        opacity: 0.45,
        side: THREE.DoubleSide,
        flatShading: true
      })
      materials.push(mat)
      scene.add(new THREE.Mesh(geom, mat))
    }

    materialsRef.current = materials

    // 地面网格参考线
    const grid = new THREE.GridHelper(
      r * 3.2,
      24,
      isDark ? 0x334155 : 0xcbd5e1,
      isDark ? 0x1e293b : 0xe2e8f0
    )
    grid.position.y = -0.02
    scene.add(grid)

    const midY = (data.bounds.min[1] + data.bounds.max[1]) * 0.45
    const target = new THREE.Vector3(0, midY, 0)
    const camPos = new THREE.Vector3(r * 1.45, midY + r * 0.95, r * 1.55)
    camera.position.copy(camPos)
    controls.target.copy(target)
    controls.update()

    initialCamPosRef.current.copy(camPos)
    initialTargetRef.current.copy(target)

    const resizeObserver = new ResizeObserver(entries => {
      if (disposed) return
      const rect = entries[0]?.contentRect
      if (!rect || rect.width <= 0 || rect.height <= 0) return
      camera.aspect = rect.width / rect.height
      camera.updateProjectionMatrix()
      renderer.setSize(rect.width, rect.height)
    })
    resizeObserver.observe(container)

    // 首帧渲染后自动回写缩略图至全局 CAS 池
    renderer.render(scene, camera)
    if (filePath) {
      void captureCanvasThumbnail(filePath, renderer.domElement)
    }

    const animate = () => {
      if (disposed) return
      rafId = requestAnimationFrame(animate)
      controls.update()
      renderer.render(scene, camera)
    }
    animate()

    return () => {
      disposed = true
      cancelAnimationFrame(rafId)
      renderer.domElement.removeEventListener('webglcontextlost', onContextLost)
      renderer.domElement.removeEventListener('webglcontextrestored', onContextRestored)
      resizeObserver.disconnect()
      controls.dispose()
      geometries.forEach(g => g.dispose())
      materials.forEach(m => m.dispose())
      renderer.dispose()
      materialsRef.current = []
    }
  }, [data, theme, retryNonce])

  useEffect(() => {
    for (const mat of materialsRef.current) {
      mat.wireframe = wireframe
    }
  }, [wireframe])

  const handleResetView = () => {
    if (!cameraRef.current || !controlsRef.current) return
    cameraRef.current.position.copy(initialCamPosRef.current)
    controlsRef.current.target.copy(initialTargetRef.current)
    controlsRef.current.update()
  }

  const totalTriangles = data.opaqueMesh.triangleCount + data.glassMesh.triangleCount

  return (
    <div className="relative w-full h-full overflow-hidden select-none">
      <div ref={containerRef} className="w-full h-full" />

      {/* 顶部 BIM 模型摘要栏 */}
      <div className="absolute top-3 left-3 flex flex-wrap items-center gap-2 px-3 py-1.5 rounded-lg bg-background/85 backdrop-blur-md border border-border/60 shadow-sm text-xs max-w-[calc(100%-24px)]">
        <MaterialIcon icon="apartment" className="text-primary text-sm shrink-0" />
        <span className="font-medium text-foreground max-w-[180px] truncate">{fileName}</span>
        <span className="px-1.5 py-0.5 rounded bg-primary/10 text-primary font-mono text-[10px]">
          {data.header.schema}
        </span>
        <span className="text-muted-foreground">
          {data.storeyCount > 0 ? `${data.storeyCount} ${t('层')} · ` : ''}
          {data.buildingElementCount} {t('构件')} · {totalTriangles.toLocaleString()} {t('三角面')}
        </span>
      </div>

      {/* 右下角交互工具条 */}
      <div className="absolute bottom-3 right-3 flex items-center gap-1.5 px-2 py-1.5 rounded-lg bg-background/85 backdrop-blur-md border border-border/60 shadow-sm">
        <button
          type="button"
          onClick={() => setWireframe(w => !w)}
          className={`px-2 py-1 rounded text-xs transition-colors ${
            wireframe
              ? 'bg-primary text-primary-foreground'
              : 'text-muted-foreground hover:text-foreground hover:bg-muted'
          }`}
          title={t('切换线框模式')}
        >
          {t('线框')}
        </button>
        <button
          type="button"
          onClick={handleResetView}
          className="px-2 py-1 rounded text-xs text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
          title={t('重置视角')}
        >
          {t('重置')}
        </button>
      </div>
      {webglError && (
        <div className="absolute inset-0 flex flex-col items-center justify-center p-6 bg-background/90 backdrop-blur-sm text-center">
          <MaterialIcon icon="error_outline" className="text-3xl text-destructive mb-2" />
          <p className="text-sm font-medium text-foreground mb-1.5">{webglError.title}</p>
          <p className="text-xs text-muted-foreground max-w-md leading-relaxed">
            {webglError.reason}
          </p>
          {webglError.detail && (
            <p className="mt-2 text-[11px] font-mono text-muted-foreground/75 max-w-md break-all">
              {webglError.detail}
            </p>
          )}
          <button
            type="button"
            onClick={() => {
              autoRestoreCountRef.current = 0
              setRetryNonce(n => n + 1)
            }}
            className="mt-4 px-3 py-1.5 rounded-md text-xs font-medium bg-primary text-primary-foreground hover:bg-primary/90 transition-colors cursor-pointer"
          >
            {t('重试渲染')}
          </button>
        </div>
      )}
    </div>
  )
}
