/**
 * Three.js + DRACOLoader 离线 3D 视口组件
 *
 * 用于渲染启用了 `KHR_draco_mesh_compression` 扩展的 GLB / glTF 模型（如 duck.glb），
 * 补齐 `@file-viewer/renderer-3d` 默认 GLTFLoader 未挂载 DRACOLoader 的短板。
 */

import React, { useEffect, useRef, useState } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js'
import { t } from '@app/languages'
import { MaterialIcon } from '../../../lib/utils'
import { captureCanvasThumbnail } from '../../../lib/renderer-thumbnail-capture'
import {
  formatWebGLRenderErrorReason,
  type WebGLRenderErrorInfo
} from '../../../lib/webgl-error-utils'

export interface GlbThreeViewportProps {
  buffer: ArrayBuffer
  filePath?: string
  fileName: string
  ext: string
  dracoDecoderPath: string
  theme?: 'light' | 'dark' | 'system'
}

export const GlbThreeViewport: React.FC<GlbThreeViewportProps> = ({
  buffer,
  filePath,
  fileName,
  ext,
  dracoDecoderPath,
  theme = 'system'
}) => {
  const containerRef = useRef<HTMLDivElement>(null)
  const controlsRef = useRef<any>(null)
  const cameraRef = useRef<any>(null)
  const initialCamPosRef = useRef<any>(new THREE.Vector3(3, 2.2, 3))
  const initialTargetRef = useRef<any>(new THREE.Vector3(0, 0.5, 0))
  const meshesRef = useRef<any[]>([])
  const autoRestoreCountRef = useRef(0)

  const [wireframe, setWireframe] = useState(false)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [errorInfo, setErrorInfo] = useState<WebGLRenderErrorInfo | null>(null)
  const [retryNonce, setRetryNonce] = useState(0)
  const [stats, setStats] = useState<{ meshes: number; triangles: number } | null>(null)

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
    scene.background = new THREE.Color(isDark ? 0x111827 : 0xf4f6f9)

    const camera = new THREE.PerspectiveCamera(45, width / height, 0.01, 2000)
    camera.position.set(3, 2.2, 3)
    cameraRef.current = camera

    let renderer: any
    try {
      renderer = new THREE.WebGLRenderer({
        antialias: true,
        powerPreference: 'high-performance'
      })
    } catch (err) {
      setStatus('error')
      setErrorInfo(formatWebGLRenderErrorReason(err))
      return
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    renderer.setSize(width, height)
    renderer.outputColorSpace = THREE.SRGBColorSpace
    renderer.toneMapping = THREE.ACESFilmicToneMapping
    renderer.toneMappingExposure = 1.1
    container.innerHTML = ''
    container.appendChild(renderer.domElement)

    const onContextLost = (e: Event) => {
      e.preventDefault()
      cancelAnimationFrame(rafId)
      setStatus('error')
      setErrorInfo(formatWebGLRenderErrorReason('webglcontextlost'))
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

    // 柔和三点照明
    const hemi = new THREE.HemisphereLight(0xffffff, isDark ? 0x334155 : 0xcbd5e1, 1.35)
    hemi.position.set(0, 20, 0)
    scene.add(hemi)

    const keyLight = new THREE.DirectionalLight(0xffffff, 1.8)
    keyLight.position.set(8, 14, 10)
    scene.add(keyLight)

    const fillLight = new THREE.DirectionalLight(0xdbeafe, 0.85)
    fillLight.position.set(-10, 6, -8)
    scene.add(fillLight)

    const dracoLoader = new DRACOLoader()
    dracoLoader.setDecoderPath(dracoDecoderPath)

    const loader = new GLTFLoader()
    loader.setDRACOLoader(dracoLoader)

    let mixer: any = null
    const clock = new THREE.Clock()

    const input: ArrayBuffer | string =
      ext.toLowerCase() === 'gltf' ? new TextDecoder('utf-8').decode(buffer) : buffer.slice(0)

    setStatus('loading')
    setErrorInfo(null)

    loader.parse(
      input,
      '',
      (gltf: any) => {
        if (disposed) return
        const root = gltf.scene || gltf.scenes?.[0]
        if (!root) {
          setStatus('error')
          setErrorInfo(formatWebGLRenderErrorReason(t('模型中未包含可渲染场景')))
          return
        }

        const collectedMeshes: any[] = []
        let totalTriangles = 0

        root.traverse((obj: any) => {
          if (obj?.isMesh) {
            const mesh = obj
            collectedMeshes.push(mesh)
            const geom = mesh.geometry
            if (geom) {
              if (geom.index) {
                totalTriangles += Math.floor(geom.index.count / 3)
              } else if (geom.attributes.position) {
                totalTriangles += Math.floor(geom.attributes.position.count / 3)
              }
            }
          }
        })
        meshesRef.current = collectedMeshes
        setStats({ meshes: collectedMeshes.length, triangles: totalTriangles })

        // 归一化居中并落于 Y=0 平面
        const box = new THREE.Box3().setFromObject(root)
        const size = new THREE.Vector3()
        const center = new THREE.Vector3()
        box.getSize(size)
        box.getCenter(center)

        root.position.x -= center.x
        root.position.y -= box.min.y
        root.position.z -= center.z
        scene.add(root)

        const maxDim = Math.max(size.x, size.y, size.z, 0.001)
        const grid = new THREE.GridHelper(
          maxDim * 2.4,
          16,
          isDark ? 0x334155 : 0xcbd5e1,
          isDark ? 0x1e293b : 0xe2e8f0
        )
        scene.add(grid)

        const fovRad = (camera.fov * Math.PI) / 180
        const dist = Math.max((maxDim / (2 * Math.tan(fovRad / 2))) * 1.65, maxDim * 1.4)
        const target = new THREE.Vector3(0, size.y * 0.45, 0)
        const camPos = new THREE.Vector3(dist * 0.85, size.y * 0.55 + dist * 0.55, dist * 0.95)

        camera.near = Math.max(maxDim / 500, 0.001)
        camera.far = Math.max(maxDim * 100, 500)
        camera.position.copy(camPos)
        camera.updateProjectionMatrix()

        controls.target.copy(target)
        controls.update()

        initialCamPosRef.current.copy(camPos)
        initialTargetRef.current.copy(target)

        if (gltf.animations && gltf.animations.length > 0) {
          mixer = new THREE.AnimationMixer(root)
          gltf.animations.forEach((clip: any) => mixer?.clipAction(clip).play())
        }

        setStatus('ready')
        // 首帧渲染后回写缩略图至全局 CAS 池（供文件列表展示与后台补图）
        renderer.render(scene, camera)
        if (filePath) {
          void captureCanvasThumbnail(filePath, renderer.domElement)
        }
      },
      (err: unknown) => {
        if (disposed) return
        setStatus('error')
        setErrorInfo(
          formatWebGLRenderErrorReason(
            err instanceof Error ? err.message : String(err || t('GLB Draco 解码失败'))
          )
        )
      }
    )

    const resizeObserver = new ResizeObserver(entries => {
      if (disposed) return
      const rect = entries[0]?.contentRect
      if (!rect || rect.width <= 0 || rect.height <= 0) return
      camera.aspect = rect.width / rect.height
      camera.updateProjectionMatrix()
      renderer.setSize(rect.width, rect.height)
    })
    resizeObserver.observe(container)

    const animate = () => {
      if (disposed) return
      rafId = requestAnimationFrame(animate)
      const dt = clock.getDelta()
      if (mixer) mixer.update(dt)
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
      dracoLoader.dispose()
      scene.traverse((obj: any) => {
        if (obj?.isMesh) {
          const m = obj
          m.geometry?.dispose()
          if (Array.isArray(m.material)) {
            m.material.forEach((mat: any) => mat?.dispose?.())
          } else {
            m.material?.dispose?.()
          }
        }
      })
      renderer.dispose()
      meshesRef.current = []
    }
  }, [buffer, ext, dracoDecoderPath, theme, retryNonce])

  useEffect(() => {
    for (const mesh of meshesRef.current) {
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
      for (const mat of mats) {
        if (mat && 'wireframe' in mat) {
          mat.wireframe = wireframe
        }
      }
    }
  }, [wireframe])

  const handleResetView = () => {
    if (!cameraRef.current || !controlsRef.current) return
    cameraRef.current.position.copy(initialCamPosRef.current)
    controlsRef.current.target.copy(initialTargetRef.current)
    controlsRef.current.update()
  }

  return (
    <div className="relative w-full h-full overflow-hidden select-none">
      <div ref={containerRef} className="w-full h-full" />

      {/* 顶部信息栏 */}
      <div className="absolute top-3 left-3 flex items-center gap-2 px-3 py-1.5 rounded-lg bg-background/85 backdrop-blur-md border border-border/60 shadow-sm text-xs">
        <MaterialIcon icon="view_in_ar" className="text-primary text-sm" />
        <span className="font-medium text-foreground max-w-[200px] truncate">{fileName}</span>
        <span className="px-1.5 py-0.5 rounded bg-primary/10 text-primary font-mono text-[10px]">
          DRACO
        </span>
        {stats && (
          <span className="text-muted-foreground">
            {stats.meshes} {t('网格')} · {stats.triangles.toLocaleString()} {t('三角面')}
          </span>
        )}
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

      {status === 'loading' && (
        <div className="absolute inset-0 flex items-center justify-center bg-background/70 backdrop-blur-sm text-xs text-muted-foreground">
          {t('正在解码 Draco 3D 网格...')}
        </div>
      )}

      {status === 'error' && (
        <div className="absolute inset-0 flex flex-col items-center justify-center p-6 bg-background/90 backdrop-blur-sm text-center">
          <MaterialIcon icon="error_outline" className="text-3xl text-destructive mb-2" />
          <p className="text-sm font-medium text-foreground mb-1.5">
            {errorInfo?.isWebGL ? errorInfo.title : t('3D 模型解码失败')}
          </p>
          <p className="text-xs text-muted-foreground max-w-md leading-relaxed">
            {errorInfo?.reason || t('无法加载预览，请检查文件格式或重试。')}
          </p>
          {errorInfo?.isWebGL && errorInfo.detail && (
            <p className="mt-2 text-[11px] font-mono text-muted-foreground/75 max-w-md break-all">
              {errorInfo.detail}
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
