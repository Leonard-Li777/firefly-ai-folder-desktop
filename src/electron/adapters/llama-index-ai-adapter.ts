/**
 * LlamaIndex AI适配器
 * 实现Core Engine与AI服务的解耦，提供依赖注入机制
 * 确保Core Engine的纯净性，不直接依赖具体的AI服务实现
 */

import { nativeImage } from 'electron'
import * as fs from 'fs/promises'
import sharp from 'sharp'
import * as path from 'path'
import type {
  IAIAdapter,
  IAIInferenceRequest,
  IAIInferenceResponse,
  AIChatMessage,
  ILlamaIndexAIService
} from '@firefly/types'
import type {
  ICoreEngine,
  IModelCapabilityAdapter,
  ILlamaRuntimeAdapter
} from '@firefly/core-engine'
import { LlamaIndexAIService } from '@firefly/electron-llamaIndex-service'
import {
  logger,
  LogCategory,
  FileCategory,
  isCategory,
  isDecodableImage,
  getMimeTypeByExtension,
  calculateFileFingerprint,
  isSubPath,
  isPathEqual
} from '@firefly/shared'
import { engineBridgeService } from '../runtime-services/engine-bridge'
import { DEFAULT_IMAGE_MAX_EDGE, pickImageMaxEdge } from './image-budget'
import { ConfigOrchestrator } from '../config/config-orchestrator'
import { databaseService } from '../runtime-services/database/database-service'
import { audioConverter } from '../runtime-services/filesystem/audio-converter'
// PRD-0049：accelerationMemoryService 已清退（BEST_ACCELERATION 配置键删除）
import { JSONParser } from '@firefly/core-engine'
import { t } from '@app/languages'
/**
 * LlamaIndex AI适配器接口
 * 提供Core Engine的依赖注入机制
 */
export interface ILlamaIndexAIAdapter {
  /**
   * 向Core Engine注入AI服务
   */
  injectAIService(coreEngine: ICoreEngine): void

  /**
   * 从Core Engine移除AI服务
   */
  removeAIService(coreEngine: ICoreEngine): void
}

/**
 * LlamaIndex AI适配器实现类
 * 实现IAIAdapter接口，用于Core Engine的AI推理
 */
export class LlamaIndexAIAdapter implements IAIAdapter, ILlamaRuntimeAdapter {
  private llamaIndexService: ILlamaIndexAIService | null = null
  capabilityAdapter!: IModelCapabilityAdapter

  constructor(llamaIndexService?: ILlamaIndexAIService) {
    // 优先使用传入的实例，否则尝试获取单例（允许为 null）
    this.llamaIndexService = llamaIndexService || LlamaIndexAIService.getInstance()

    if (logger) {
      logger.debug(LogCategory.AI_SERVICE, '[LlamaIndexAIAdapter] LlamaIndex AI适配器已创建')
    }
  }

  /**
   * 获取内部 AI 服务实例（支持动态获取）
   */
  private getService(): ILlamaIndexAIService {
    if (!this.llamaIndexService) {
      this.llamaIndexService = LlamaIndexAIService.getInstance()
    }

    if (!this.llamaIndexService) {
      logger.error(LogCategory.AI_SERVICE, '[LlamaIndexAIAdapter] AI服务尚未初始化，无法执行操作')
      throw new Error(t('AI服务未就绪，请稍后重试'))
    }

    return this.llamaIndexService
  }

  /**
   * AI推理接口实现
   * 将Core Engine的推理请求适配到LlamaIndexAIService
   */
  async inference(request: {
    prompt?: string
    temperature?: number
    maxTokens?: number
    filePath?: string
    response_format?: { type: 'json_object' | 'text' }
    json_schema?: any
    messages?: Array<{
      role: 'system' | 'user' | 'assistant'
      content: string | Array<{ type: string; text?: string; image_url?: any; input_audio?: any }>
    }>
    signal?: AbortSignal
    isSpeedy?: boolean
    disableThinking?: boolean
    skipJsonParse?: boolean
    /**
     * 频率惩罚（对应 llama.cpp 的 `--repeat-penalty`）。
     * 缺省不传时由下层沿用既有缺省值 1.1；2026-10-12 用户裁定：快速命名与其余链路
     * 统一使用该默认值（不再显式传 0 关闭重复惩罚）。
     * 注意：本适配器是 Core Engine `ICoreEngineAdapters.llamaRuntime` 的实际注入实现
     * （见 `adapters/index.ts::createCoreEngineAdapters`），**必须在此显式声明并透传**，
     * 否则上游传值会在这一层被静默丢弃、回落到下层缺省 1.1
     * （历史上曾因此让上游显式传入的 0 变成 no-op）。
     */
    frequency_penalty?: number
    /** 存在惩罚。缺省不传时由下层沿用既有缺省值 0.3 */
    presence_penalty?: number
    /** 是否启用 DSpark / 草稿投机采样加速 */
    isDSpark?: boolean
  }): Promise<{
    success: boolean
    response?: any
    error?: string
    processingTime?: number
  }> {
    try {
      const service = this.getService()
      const startTime = Date.now()
      let messages: AIChatMessage[] = []
      // ... (省略部分逻辑以匹配上下文，实际应用中会包含原有推理逻辑)

      // 1. 初始化消息列表
      if (request.messages && request.messages.length > 0) {
        messages = request.messages as AIChatMessage[]
      } else if (request.prompt) {
        // 如果没有消息但有prompt，创建默认用户消息
        messages = [{ role: 'user', content: request.prompt }]
      }
      // 创建副本以避免修改原始引用
      logger.debug(LogCategory.AI_SERVICE, '[LlamaIndexAIAdapter] 执行AI推理:', {
        promptLength: messages.map(m => m.content).join('').length,
        hasFilePath: !!request.filePath,
        hasMessages: !!request.messages
      })

      // 2. 如果提供了文件路径，注入文件内容
      if (request.filePath) {
        const ext = request.filePath.split('.').pop()?.toLowerCase() || ''
        const mimeType = this.getMimeType(ext)
        let mediaPart: any = null

        // 检查当前平台是否为 Ollama
        const configOrchestrator = ConfigOrchestrator.getInstance()
        const aiEngine = configOrchestrator.getValue<string>('AI_ENGINE')
        const isOllama = aiEngine === 'ollama'

        try {
          if (
            isCategory(request.filePath, FileCategory.IMAGE) &&
            isDecodableImage(request.filePath)
          ) {
            let buffer: Buffer

            // 图片最长边必须随引擎**真实**上下文窗口收敛：视觉 token 与像素面积成正比，
            // 固定 800px 在 2048 窗口的引擎上单张图即可吃掉大半窗口，请求会被 llama-server
            // 以 `exceeds the available context size` 拒绝（2026-10-29 事故）。
            const runtimeCtx = engineBridgeService.getRuntimeContextSize?.() ?? null
            const maxImageEdge = pickImageMaxEdge(runtimeCtx)
            if (maxImageEdge < DEFAULT_IMAGE_MAX_EDGE) {
              logger.warn(
                LogCategory.AI_SERVICE,
                `[LlamaIndexAIAdapter] 引擎上下文窗口较小 (${runtimeCtx ?? 'unknown'})，` +
                  `图片最长边由 ${DEFAULT_IMAGE_MAX_EDGE}px 收敛到 ${maxImageEdge}px 以适配窗口`
              )
            }

            const normalizedPath = path.resolve(request.filePath)
            try {
              // 主路径：异步 sharp 解码（libuv 线程池，不阻塞主线程 Event Loop；animated: false 避免动图多帧膨胀）
              buffer = await sharp(normalizedPath, { animated: false })
                .rotate()
                .resize(maxImageEdge, maxImageEdge, { fit: 'inside', withoutEnlargement: true })
                .jpeg({ quality: 80 })
                .toBuffer()
            } catch (sharpError) {
              const sharpErrMsg =
                sharpError instanceof Error ? sharpError.message : String(sharpError)

              // 备路径：仅在 sharp 抛错时回退异步 OS 缩略图解码（兼容 .heic/.ico/.bmp 及超大像素图降级）
              if (typeof (nativeImage as any).createThumbnailFromPath === 'function') {
                logger.debug(
                  LogCategory.AI_SERVICE,
                  '[LlamaIndexAIAdapter] sharp处理图片失败，回退至系统缩略图解码:',
                  sharpErrMsg
                )
                try {
                  const thumb = await (nativeImage as any).createThumbnailFromPath(normalizedPath, {
                    width: maxImageEdge,
                    height: maxImageEdge
                  })
                  if (!thumb || thumb.isEmpty()) {
                    throw new Error('createThumbnailFromPath returned empty image')
                  }
                  buffer = thumb.toJPEG(80)
                } catch (thumbError) {
                  const thumbErrMsg =
                    thumbError instanceof Error ? thumbError.message : String(thumbError)
                  logger.warn(
                    LogCategory.AI_SERVICE,
                    '[LlamaIndexAIAdapter] 图片主备解码均失败:',
                    `sharp=${sharpErrMsg}; thumbnail=${thumbErrMsg}`
                  )
                  throw new Error(
                    `Image decode failed (sharp: ${sharpErrMsg}; thumbnail: ${thumbErrMsg})`
                  )
                }
              } else {
                const thumbErrMsg = 'nativeImage.createThumbnailFromPath is not available'
                logger.warn(
                  LogCategory.AI_SERVICE,
                  '[LlamaIndexAIAdapter] 图片解码失败且系统缩略图不可用:',
                  `sharp=${sharpErrMsg}; thumbnail=${thumbErrMsg}`
                )
                throw new Error(
                  `Image decode failed (sharp: ${sharpErrMsg}; thumbnail: ${thumbErrMsg})`
                )
              }
            }

            mediaPart = {
              type: 'image_url',
              image_url: { url: `data:image/jpeg;base64,${buffer.toString('base64')}` }
            }
          } else if (isCategory(request.filePath, FileCategory.VIDEO)) {
            const buffer = await fs.readFile(request.filePath)
            mediaPart = {
              type: 'video_url',
              video_url: { url: `data:${mimeType};base64,${buffer.toString('base64')}` }
            }
          } else if (isCategory(request.filePath, FileCategory.AUDIO)) {
            // 统一音频处理：所有音频格式（包括 ape, flac 等）都统一转换为标准 WAV
            logger.info(
              LogCategory.AI_SERVICE,
              `[LlamaIndexAIAdapter] 开始将音频转换为标准格式: ${request.filePath}`
            )
            const startTimeConv = Date.now()
            const standardWavPath = await audioConverter.convertToStandard(request.filePath)
            const buffer = await fs.readFile(standardWavPath)
            const audioBase64 = buffer.toString('base64')
            logger.info(
              LogCategory.AI_SERVICE,
              `[LlamaIndexAIAdapter] 音频转换完成，耗时: ${Date.now() - startTimeConv}ms`
            )

            if (isOllama) {
              // 针对 Ollama 的特殊音频处理：放入 images 字段
              // 找到最后一条用户消息
              let lastUserMsgIndex = -1
              for (let i = messages.length - 1; i >= 0; i--) {
                if (messages[i].role === 'user') {
                  lastUserMsgIndex = i
                  break
                }
              }

              if (lastUserMsgIndex !== -1) {
                messages[lastUserMsgIndex].images = [
                  ...(messages[lastUserMsgIndex].images || []),
                  audioBase64
                ]
              } else {
                messages.push({ role: 'user', content: '', images: [audioBase64] })
              }
            } else {
              // 非 Ollama 引擎（如 llama-server 或 Cloud）使用标准数据 URL
              mediaPart = {
                type: 'audio_url',
                audio_url: { url: `data:audio/wav;base64,${audioBase64}` }
              }
            }
          }

          if (mediaPart) {
            // 找到最后一条用户消息
            let lastUserMsgIndex = -1
            for (let i = messages.length - 1; i >= 0; i--) {
              if (messages[i].role === 'user') {
                lastUserMsgIndex = i
                break
              }
            }

            if (lastUserMsgIndex !== -1) {
              const lastMsg = messages[lastUserMsgIndex]
              let newContent: any[] = []

              if (typeof lastMsg.content === 'string') {
                newContent = [{ type: 'text', text: lastMsg.content }]
              } else if (Array.isArray(lastMsg.content)) {
                newContent = [...lastMsg.content]
              }

              newContent.push(mediaPart)

              // 更新消息
              messages[lastUserMsgIndex] = {
                ...lastMsg,
                content: newContent
              }
            } else {
              // 如果没有用户消息，创建一个新的
              messages.push({
                role: 'user',
                content: [mediaPart]
              })
            }
          }
        } catch (fileError) {
          const errorMsg = fileError instanceof Error ? fileError.message : String(fileError)
          // 判断是否为多模态文件
          const isMultimodalFile =
            (isCategory(request.filePath || '', FileCategory.IMAGE) &&
              isDecodableImage(request.filePath || '')) ||
            isCategory(request.filePath || '', FileCategory.AUDIO) ||
            isCategory(request.filePath || '', FileCategory.VIDEO)

          if (isMultimodalFile) {
            // 多模态文件处理失败应该抛出错误，而非静默忽略
            logger.error(
              LogCategory.AI_SERVICE,
              `[LlamaIndexAIAdapter] 多模态文件处理失败 (${ext}):`,
              errorMsg
            )
            throw new Error(
              t('处理多模态文件失败 [{filePath}]: {errorMsg}', {
                filePath: request.filePath,
                errorMsg
              })
            )
          } else {
            // 其他文件类型可以静默忽略（如文本文件等）
            logger.warn(
              LogCategory.AI_SERVICE,
              '[LlamaIndexAIAdapter] 读取或处理文件失败，忽略文件内容:',
              errorMsg
            )
          }
        }
      }

      let isSpeedy = request.isSpeedy || false
      let fileFingerprint: string | undefined = undefined

      if (request.filePath) {
        fileFingerprint = '0'.repeat(32)
        try {
          if (databaseService && databaseService.db) {
            const row = databaseService.db
              .prepare(
                `
              SELECT wf.file_fingerprint, wf.path, w.type
              FROM workspace_files wf
              JOIN workspaces w ON w.workspace_id = wf.workspace_id
              WHERE wf.path = ?
              LIMIT 1
            `
              )
              .get(request.filePath) as { file_fingerprint?: string; path?: string; type?: string }

            if (row) {
              if (row.type === 'SPEEDY') {
                isSpeedy = true
              }
              if (row.file_fingerprint) {
                fileFingerprint = row.file_fingerprint
              }
            } else {
              // 备选方案1：若 workspace_files 尚无记录（例如新文件正处于队列分析阶段），
              // 查询 workspaces 表判断 filePath 是否属于 SPEEDY 工作区
              try {
                const workspaces = databaseService.db
                  .prepare(`SELECT path, type FROM workspaces`)
                  .all() as Array<{ path: string; type: string }>
                if (Array.isArray(workspaces)) {
                  for (const ws of workspaces) {
                    if (
                      ws.path &&
                      (isSubPath(ws.path, request.filePath) ||
                        isPathEqual(ws.path, request.filePath))
                    ) {
                      if (ws.type === 'SPEEDY') {
                        isSpeedy = true
                      }
                      break
                    }
                  }
                }
              } catch {
                // 静默忽略无此表或 mock 数据库环境
              }
            }

            // 备选方案2：若指纹仍为 0000... 伪指纹，实时计算真实文件指纹
            if (fileFingerprint === '0'.repeat(32)) {
              try {
                const calcFp = await calculateFileFingerprint(request.filePath)
                if (calcFp) {
                  fileFingerprint = calcFp
                }
              } catch (fpErr) {
                logger.warn(
                  LogCategory.AI_SERVICE,
                  '[LlamaIndexAIAdapter] 实时计算文件指纹失败:',
                  fpErr
                )
              }
            }
          }
        } catch (e) {
          logger.error(LogCategory.AI_SERVICE, '[LlamaIndexAIAdapter] 获取文件指纹失败:', e)
        }
      }

      const isDSpark = request.isDSpark ?? engineBridgeService.isDSparkActive?.() ?? false
      const response = await service.chat(messages, false, {
        isDSpark,
        temperature: request.temperature,
        maxTokens: request.maxTokens,
        response_format: request.response_format,
        json_schema: request.json_schema,
        signal: request.signal, // 透传中止信号，支持取消请求
        isSpeedy,
        fileFingerprint,
        disableThinking: request.disableThinking,
        // 采样惩罚项原样透传：未传时保持 undefined，交由 service-switch-manager 沿用缺省值（1.1 / 0.3）
        frequency_penalty: request.frequency_penalty,
        presence_penalty: request.presence_penalty
      })
      const processingTime = Date.now() - startTime
      // 创建副本以避免修改原始引用
      // logger.debug(LogCategory.AI_SERVICE, '[LlamaIndexAIAdapter] 原始响应:', response)

      // 提取响应文本
      let rawResponseText = ''
      if (typeof response.message === 'string') {
        rawResponseText = response.message
      } else if (
        response.message &&
        typeof response.message === 'object' &&
        'content' in response.message
      ) {
        const content = (response.message as { content: string | Array<{ text?: string }> }).content
        if (typeof content === 'string') {
          rawResponseText = content
        } else if (Array.isArray(content)) {
          rawResponseText = content.map(c => c.text || '').join(' ')
        }
      }

      // 统一使用 JSONParser 处理 <think> 标签并提取 JSON 字符串；
      // 若调用方显式指定 skipJsonParse（如找补容错解析），则原样透传原始文本并严格保留 success/error
      const responseText = request.skipJsonParse
        ? rawResponseText
        : (JSONParser.parse(rawResponseText) as Record<string, unknown> | undefined)

      // PRD-0049：accelerationMemoryService 已清退（BEST_ACCELERATION 配置键删除）

      logger.debug(LogCategory.AI_SERVICE, '[LlamaIndexAIAdapter] AI推理完成 (预览):', responseText)
      return {
        success: response.success,
        response: responseText,
        processingTime,
        error: response.error
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      logger.error(LogCategory.AI_SERVICE, '[LlamaIndexAIAdapter] AI推理失败:', errorMessage)

      return {
        success: false,
        error: errorMessage
      }
    }
  }

  private getMimeType(ext: string): string {
    return getMimeTypeByExtension(ext)
  }

  /**
   * 健康检查接口实现
   */
  async checkHealth(): Promise<{ healthy: boolean; error?: string }> {
    try {
      logger.debug(LogCategory.AI_SERVICE, '[LlamaIndexAIAdapter] 执行健康检查')

      const service = this.getService()
      const healthy = await service.healthCheck()

      logger.debug(LogCategory.AI_SERVICE, '[LlamaIndexAIAdapter] 健康检查完成:', { healthy })

      return { healthy }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      logger.error(LogCategory.AI_SERVICE, '[LlamaIndexAIAdapter] 健康检查失败:', errorMessage)

      return {
        healthy: false,
        error: errorMessage
      }
    }
  }
}

/**
 * Core Engine AI适配器实现类
 * 提供依赖注入机制，确保Core Engine与AI服务的解耦
 */
export class CoreEngineAIAdapter implements ILlamaIndexAIAdapter {
  constructor() {
    if (logger) {
      logger.debug(LogCategory.AI_SERVICE, '[CoreEngineAIAdapter] Core Engine AI适配器已创建')
    }
  }

  /**
   * 向Core Engine注入AI服务
   * 实现依赖注入机制，保持Core Engine的纯净性
   */
  injectAIService(coreEngine: ICoreEngine): void {
    try {
      logger.info(LogCategory.AI_SERVICE, '[CoreEngineAIAdapter] 开始向Core Engine注入AI服务')

      // 直接获取 AI 服务
      const aiService = LlamaIndexAIService.getInstance()
      if (!aiService) {
        throw new Error('AI Service not initialized')
      }

      // 创建 LlamaIndex AI 适配器 (实现 ILlamaRuntimeAdapter)
      const llamaAdapter = new LlamaIndexAIAdapter(aiService)

      // 注入到 Core Engine
      if ('setAIAdapter' in coreEngine && typeof (coreEngine as any).setAIAdapter === 'function') {
        ;(coreEngine as any).setAIAdapter(llamaAdapter)
      } else if (
        'injectAIService' in coreEngine &&
        typeof (coreEngine as any).injectAIService === 'function'
      ) {
        ;(coreEngine as any).injectAIService(llamaAdapter)
      } else {
        logger.warn(
          LogCategory.AI_SERVICE,
          '[CoreEngineAIAdapter] Core Engine不支持AI服务注入，可能需要更新接口'
        )
      }

      logger.info(LogCategory.AI_SERVICE, '[CoreEngineAIAdapter] AI服务注入完成')
    } catch (error) {
      logger.error(LogCategory.AI_SERVICE, '[CoreEngineAIAdapter] AI服务注入失败:', error)
      throw error
    }
  }

  /**
   * 从Core Engine移除AI服务
   */
  removeAIService(coreEngine: ICoreEngine): void {
    try {
      logger.info(LogCategory.AI_SERVICE, '[CoreEngineAIAdapter] 开始从Core Engine移除AI服务')

      // 移除AI服务
      if ('setAIAdapter' in coreEngine && typeof (coreEngine as any).setAIAdapter === 'function') {
        ;(coreEngine as any).setAIAdapter(null)
      } else if (
        'removeAIService' in coreEngine &&
        typeof (coreEngine as any).removeAIService === 'function'
      ) {
        ;(coreEngine as any).removeAIService()
      }

      logger.info(LogCategory.AI_SERVICE, '[CoreEngineAIAdapter] AI服务移除完成')
    } catch (error) {
      logger.error(LogCategory.AI_SERVICE, '[CoreEngineAIAdapter] AI服务移除失败:', error)
      throw error
    }
  }
}
