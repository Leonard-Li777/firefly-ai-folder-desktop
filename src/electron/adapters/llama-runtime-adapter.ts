import { t } from '@app/languages'
/**
 * Llama 运行时适配器实现
 * 将 Llama 服务器 API 适配到核心引擎
 */

import { ILlamaRuntimeAdapter, VisualInputUnusableError } from '@firefly/core-engine'
import { llamaServerService } from '@firefly/electron-llamaIndex-service'
import { modelCapabilityDetector } from '../runtime-services/llama'
// PRD-0044：SELECTED_MODEL_ID 配置键删除，当前模型身份改读萤核AI引擎桥接快照
import { engineBridgeService } from '../runtime-services/engine-bridge'
import { logger, LogCategory, FileCategory, isCategory } from '@firefly/shared'
import sharp from 'sharp'
import fs from 'node:fs'

/**
 * Llama 运行时适配器
 */
export class LlamaRuntimeAdapter implements ILlamaRuntimeAdapter {
  /**
   * 前置视觉输入可用性预检（§3.2.3）：
   * - 校验图像可解码与有效尺寸；
   * - 对含 Alpha 的透明图先以白底 flatten，仅检查 RGB 可见 3 通道的方差（stdev）；
   * - 当 max(R/G/B stdev) < 3 时判定为纯黑/纯白淡入/纯色退化帧，避免误杀暗夜景含主体图。
   */
  async prepareVisualInput(imagePath: string): Promise<{ usable: boolean; reason?: string }> {
    if (!imagePath || !imagePath.trim()) {
      return { usable: false, reason: 'empty_path' }
    }
    try {
      const metadata = await sharp(imagePath).metadata()
      if (!metadata.width || !metadata.height) {
        return { usable: false, reason: 'invalid_dimensions' }
      }
      const pipeline = metadata.hasAlpha
        ? sharp(imagePath).flatten({ background: '#ffffff' })
        : sharp(imagePath)
      const stats = await pipeline.stats()
      const visibleChannels = stats.channels.slice(0, 3)
      if (visibleChannels.length === 0) {
        return { usable: false, reason: 'no_channels' }
      }
      const maxStdev = Math.max(
        ...visibleChannels.map(ch =>
          typeof ch?.stdev === 'number' && Number.isFinite(ch.stdev) ? ch.stdev : 0
        )
      )
      if (maxStdev < 3) {
        return { usable: false, reason: 'degenerate_uniform_frame' }
      }
      return { usable: true }
    } catch (err) {
      logger.warn(LogCategory.AI_SERVICE, '[AI多模态] 视觉输入预检失败:', err)
      return { usable: false, reason: 'decode_failed' }
    }
  }

  /**
   * 统一推理接口
   */
  async inference(request: {
    prompt?: string
    temperature?: number
    maxTokens?: number
    filePath?: string
    visualInputKind?: 'none' | 'image' | 'video_cover'
    response_format?: { type: 'json_object' | 'text' }
    json_schema?: any // JSON Schema 约束
    messages?: Array<{
      role: 'system' | 'user' | 'assistant'
      content: string | Array<{ type: string; text?: string; image_url?: any; input_audio?: any }>
    }>
    signal?: AbortSignal
    disableThinking?: boolean
    enableThinking?: boolean
    /**
     * 频率惩罚（对应 llama.cpp 的 `--repeat-penalty`）。
     * 缺省不传时由下层沿用既有缺省值 1.1（H2 裁定：只补「可覆盖」能力，不改缺省值）。
     */
    frequency_penalty?: number
    /** 存在惩罚。缺省不传时由下层沿用既有缺省值 0.3 */
    presence_penalty?: number
  }): Promise<{
    success: boolean
    response?: string
    error?: string
    processingTime?: number
  }> {
    const startTime = Date.now()

    try {
      // 获取当前模型ID
      const modelId = this.getCurrentModelId()
      if (!modelId) {
        return {
          success: false,
          error: t('没有加载的模型')
        }
      }

      // 如果有 filePath 且为图片或视频封面，则根据 ADR-0007 与 §3.2.3 要求处理尺寸及格式
      const isVideoCover = request.visualInputKind === 'video_cover'
      const shouldAttachVisual = Boolean(
        request.visualInputKind !== 'none' &&
        request.filePath &&
        (isVideoCover || isCategory(request.filePath, FileCategory.IMAGE))
      )
      let imageBuffer: Buffer | null = null
      let imageMimeType = 'image/jpeg'
      if (shouldAttachVisual && request.filePath) {
        if (isVideoCover) {
          try {
            const metadata = await sharp(request.filePath).metadata()
            const fmt = (metadata.format || '').toLowerCase()
            const needsJpegTranscode = fmt !== 'jpeg' && fmt !== 'jpg' && fmt !== 'png'
            if (needsJpegTranscode) {
              let pipeline = sharp(request.filePath)
              if (metadata.width && metadata.width > 500) {
                pipeline = pipeline.resize(500, null, { withoutEnlargement: true })
              }
              imageBuffer = await pipeline
                .flatten({ background: '#ffffff' })
                .jpeg({ quality: 85 })
                .toBuffer()
              imageMimeType = 'image/jpeg'
            } else {
              imageMimeType = fmt === 'png' ? 'image/png' : 'image/jpeg'
              if (metadata.width && metadata.width > 500) {
                imageBuffer = await sharp(request.filePath)
                  .resize(500, null, { withoutEnlargement: true })
                  .toBuffer()
              } else {
                imageBuffer = await fs.promises.readFile(request.filePath)
              }
            }
          } catch (err) {
            logger.warn(LogCategory.AI_SERVICE, '[AI多模态] 视频封面内存转码/读取失败:', err)
            throw new VisualInputUnusableError(
              'video_cover_transcode_failed',
              err instanceof Error ? err.message : String(err)
            )
          }
        } else {
          try {
            const metadata = await sharp(request.filePath).metadata()
            if (metadata.format) {
              imageMimeType = `image/${metadata.format}`
            }
            if (metadata.width && metadata.width > 500) {
              imageBuffer = await sharp(request.filePath)
                .resize(500, null, { withoutEnlargement: true })
                .toBuffer()
              logger.info(
                LogCategory.AI_SERVICE,
                `[AI多模态] 图片宽度 > 500px (${metadata.width}px)，已临时 resize 到 500px`
              )
            }
          } catch (err) {
            logger.warn(LogCategory.AI_SERVICE, '[AI多模态] 图片尺寸检查/缩放失败，使用原图:', err)
          }
        }
      }

      // 转换消息格式
      const messages =
        request.messages?.map(msg => {
          if (typeof msg.content === 'string') {
            return {
              role: msg.role,
              content: msg.content
            }
          } else {
            // 处理多模态内容
            const multimodalContents: any[] = []
            msg.content.forEach(item => {
              if (item.type === 'text' && item.text) {
                multimodalContents.push({
                  type: 'text',
                  data: item.text
                })
              } else if (item.image_url) {
                // 如果已有缩放后的 buffer，则替换原本的 image_url (如有)
                // 注意：此处假设 item.image_url 如果存在，可能是原本的文件路径或 base64
                // 但 ADR 要求在 inference 前检查尺寸，如果是图片且 > 600px 则 resize。
                // 如果 llamaServerService 支持直接传 buffer，这里可以优化。
                // 如果 item.image_url 是路径，这里可以用 base64 替换它以确保使用了 resize 后的数据。
                if (imageBuffer) {
                  multimodalContents.push({
                    type: 'image',
                    data: `data:${imageMimeType};base64,${imageBuffer.toString('base64')}`
                  })
                } else {
                  multimodalContents.push({
                    type: 'image',
                    data: item.image_url
                  })
                }
              }
            })
            return {
              role: msg.role,
              content: multimodalContents
            }
          }
        }) || []

      // 如果有 filePath 且为图片/视频封面，并且消息中未显式包含该图片，则将图片注入到最后一条 user 消息中
      if (shouldAttachVisual && request.filePath) {
        try {
          const base64Data = imageBuffer
            ? `data:${imageMimeType};base64,${imageBuffer.toString('base64')}`
            : `data:${imageMimeType};base64,${(await fs.promises.readFile(request.filePath)).toString('base64')}`

          let lastUserMsgIndex = -1
          for (let i = messages.length - 1; i >= 0; i--) {
            if (messages[i].role === 'user') {
              lastUserMsgIndex = i
              break
            }
          }

          if (lastUserMsgIndex !== -1) {
            const userMsg = messages[lastUserMsgIndex]
            if (typeof userMsg.content === 'string') {
              messages[lastUserMsgIndex] = {
                ...userMsg,
                content: [
                  { type: 'text', data: userMsg.content },
                  { type: 'image', data: base64Data }
                ] as any
              }
            } else if (Array.isArray(userMsg.content)) {
              // 检查是否已存在该 image
              const hasImage = userMsg.content.some((item: any) => item.type === 'image')
              if (!hasImage) {
                userMsg.content.push({ type: 'image', data: base64Data } as any)
              }
            }
          }
        } catch (err) {
          logger.warn(LogCategory.AI_SERVICE, '[AI多模态] 读取注入 filePath 图片失败:', err)
        }
      }

      const response = await llamaServerService.chatCompletion(
        {
          model: modelId,
          messages: messages || [],
          temperature: request.temperature ?? 0.3,
          maxTokens: request.maxTokens ?? 2048,
          // 采样惩罚项透传：未传时保持 undefined，交由 http-client 沿用缺省值（frequency 1.1）
          frequency_penalty: request.frequency_penalty,
          presence_penalty: request.presence_penalty,
          stream: false,
          json_schema: request.json_schema,
          response_format: request.response_format,
          disableThinking: request.disableThinking || request.enableThinking === false,
          enableThinking: request.enableThinking
        },
        request.signal
      )

      // 提取内容
      let content = ''
      if (typeof response === 'string') {
        content = response
      } else if (response && typeof response === 'object') {
        if (
          'choices' in response &&
          Array.isArray(response.choices) &&
          response.choices.length > 0
        ) {
          const firstChoice = response.choices[0]
          if (firstChoice.message && firstChoice.message.content) {
            content =
              typeof firstChoice.message.content === 'string'
                ? firstChoice.message.content
                : JSON.stringify(firstChoice.message.content)
          }
        } else if ('content' in response) {
          content =
            typeof response.content === 'string'
              ? response.content
              : JSON.stringify(response.content)
        }
      }

      const processingTime = Date.now() - startTime

      return {
        success: true,
        response: content,
        processingTime
      }
    } catch (error) {
      if (error instanceof VisualInputUnusableError) {
        throw error
      }
      const processingTime = Date.now() - startTime
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        processingTime
      }
    }
  }

  async sendChatRequest(request: {
    messages: Array<{
      role: 'system' | 'user' | 'assistant'
      content: string | Array<{ type: string; text?: string; image_url?: any; input_audio?: any }>
    }>
    temperature?: number
    max_tokens?: number
    stream?: boolean
  }): Promise<{
    content: string
    usage?: {
      prompt_tokens: number
      completion_tokens: number
      total_tokens: number
    }
  }> {
    // 获取当前模型ID
    const modelId = this.getCurrentModelId()
    if (!modelId) {
      throw new Error(t('没有加载的模型'))
    }

    // 转换消息格式
    const convertedMessages = request.messages.map(msg => {
      if (typeof msg.content === 'string') {
        return {
          role: msg.role,
          content: msg.content
        }
      } else {
        // 处理多模态内容
        const multimodalContents: any[] = []
        msg.content.forEach(item => {
          if (item.type === 'text' && item.text) {
            multimodalContents.push({
              type: 'text',
              data: item.text
            })
          } else if (item.image_url) {
            multimodalContents.push({
              type: 'image',
              data: item.image_url
            })
          }
        })
        return {
          role: msg.role,
          content: multimodalContents
        }
      }
    })

    const response = await llamaServerService.chatCompletion({
      model: modelId,
      messages: convertedMessages,
      temperature: request.temperature ?? 0.3,
      maxTokens: request.max_tokens ?? 2048,
      stream: request.stream ?? false
    })

    // 提取内容和使用情况
    let content = ''
    if (typeof response === 'string') {
      content = response
    } else if (response && typeof response === 'object') {
      // 处理不同的响应格式
      if ('choices' in response && Array.isArray(response.choices) && response.choices.length > 0) {
        const firstChoice = response.choices[0]
        if (firstChoice.message && firstChoice.message.content) {
          // 确保转换为字符串
          content =
            typeof firstChoice.message.content === 'string'
              ? firstChoice.message.content
              : JSON.stringify(firstChoice.message.content)
        }
      } else if ('content' in response) {
        content =
          typeof response.content === 'string' ? response.content : JSON.stringify(response.content)
      }
    }

    return {
      content,
      usage: (response as any)?.usage
    }
  }

  async checkRuntimeCapabilities(): Promise<{
    supportsVision: boolean
    supportsAudio: boolean
    supportsVideo: boolean
  }> {
    const capabilities = await modelCapabilityDetector.checkRuntimeCapabilities()
    return {
      supportsVision: capabilities.vision,
      supportsAudio: capabilities.audio,
      supportsVideo: capabilities.video
    }
  }

  getCurrentModelId(): string | null {
    // PRD-0044：本地模型身份唯一真相 = 萤核AI引擎桥接快照的当前加载模型（SELECTED_MODEL_ID 配置键已删除）
    try {
      return engineBridgeService.getSnapshot().model || null
    } catch (error) {
      logger.error(LogCategory.MODEL_SERVICE, '获取当前模型ID失败:', error)
      return null
    }
  }

  async checkHealth(): Promise<{ healthy: boolean; error?: string }> {
    return await llamaServerService.checkHealth()
  }
}

/**
 * 创建 Llama 运行时适配器实例
 */
export function createLlamaRuntimeAdapter(): ILlamaRuntimeAdapter {
  return new LlamaRuntimeAdapter()
}
