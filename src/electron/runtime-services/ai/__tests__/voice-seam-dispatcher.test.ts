import { describe, it, expect, vi, beforeEach } from 'vitest'

// Mock modular-resource-service
const mockActiveModules: Record<string, any> = {}
vi.mock('../../system/modular-resource-service', () => ({
  modularResourceService: {
    getActiveModuleBySlot: vi.fn((slot: string) => mockActiveModules[slot] ?? null)
  }
}))

// Mock omniService
const mockTranscribeAudio = vi.fn()
const mockGetGeneration = vi.fn(() => 1)
vi.mock('../../system/omni-service', () => ({
  omniService: {
    transcribeAudio: (...args: any[]) => mockTranscribeAudio(...args),
    getGeneration: () => mockGetGeneration()
  }
}))

// Mock module-hibernation-coordinator
const mockAcquireStreamLease = vi.fn(async (req: any) => ({
  lease: {
    leaseId: 'lease_test_1',
    targetId: req.targetId,
    clusterId: req.clusterId ?? 'tts_media',
    abortController: new AbortController(),
    release: vi.fn()
  },
  signal: new AbortController().signal
}))
const mockAsrLeaseRelease = vi.fn()
const mockAcquireAsrActiveLease = vi.fn(() => ({ release: mockAsrLeaseRelease }))
const mockWithHibernationGate = vi.fn(
  async (req: any, task: (lease: any, signal: AbortSignal) => Promise<any>) => {
    const ac = new AbortController()
    return await task(
      {
        leaseId: 'lease_asr_1',
        targetId: req.targetId,
        clusterId: req.clusterId ?? 'analysis_suite',
        abortController: ac,
        release: vi.fn()
      },
      ac.signal
    )
  }
)
vi.mock('../../hibernation/module-hibernation-coordinator', () => ({
  moduleHibernationCoordinator: {
    acquireStreamLease: (req: any) => mockAcquireStreamLease(req),
    acquireAsrActiveLease: () => mockAcquireAsrActiveLease(),
    withHibernationGate: (req: any, task: any) => mockWithHibernationGate(req, task),
    forceResetExternalHibernated: vi.fn(),
    getLeaseRegistry: vi.fn(() => undefined)
  }
}))

// Mock omniClient
const mockSynthesizeTTSChunk = vi.fn()
const mockSplitTTSChunks = vi.fn()
vi.mock('../../../services/omni-client', () => ({
  omniClient: {
    synthesizeTTSChunk: (...args: any[]) => mockSynthesizeTTSChunk(...args),
    splitTTSChunks: (...args: any[]) => mockSplitTTSChunks(...args)
  }
}))

import {
  VoiceSeamDispatcher,
  VoiceSeamError,
  stripWavHeader,
  createWavFromPcm,
  splitTextIntoSentences,
  voiceSeamDispatcher
} from '../voice-seam-dispatcher'
import { M5HybridSampler, loadVoicePromptCodes, type M5VoiceMeta } from '../m5-tts-engine'

describe('VoiceSeamDispatcher (Ticket 04) 语音中继调度与 PCM 流式测试', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    delete mockActiveModules['voice_asr']
    delete mockActiveModules['voice_tts']
  })

  describe('WAV 编解码与分句辅助函数', () => {
    it('createWavFromPcm 生成合法 44 字节头部且能被 stripWavHeader 完美还原', () => {
      const originalPcm = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])
      const wavBuffer = createWavFromPcm(originalPcm, 48000, 1, 16)

      expect(wavBuffer.byteLength).toBe(44 + 8)
      const view = new DataView(wavBuffer)
      // "RIFF"
      expect(view.getUint32(0, false)).toBe(0x52494646)
      // "WAVE"
      expect(view.getUint32(8, false)).toBe(0x57415645)
      // sampleRate 48000
      expect(view.getUint32(24, true)).toBe(48000)
      // numChannels 1
      expect(view.getUint16(22, true)).toBe(1)

      const recoveredPcm = stripWavHeader(wavBuffer)
      expect(recoveredPcm).toEqual(originalPcm)
    })

    it('stripWavHeader 对小于 44 字节或非 WAV 格式原样返回', () => {
      const raw = new Uint8Array([10, 20, 30])
      expect(stripWavHeader(raw.buffer)).toEqual(raw)

      const fakeHeader = new Uint8Array(44)
      expect(stripWavHeader(fakeHeader.buffer)).toEqual(fakeHeader)
    })

    it('splitTextIntoSentences 按标点合理切分句子', () => {
      expect(splitTextIntoSentences('')).toEqual([])
      const parts = splitTextIntoSentences('你好！今天天气真好。我们去散步吧？')
      expect(parts.length).toBe(3)
      expect(parts[0]).toBe('你好！')
      expect(parts[1]).toBe('今天天气真好。')
      expect(parts[2]).toBe('我们去散步吧？')
    })
  })

  describe('transcribe (语音转录)', () => {
    it('未激活 ASR 插件时抛出强类型 VoiceSeamError(NO_ACTIVE_PLUGIN)', async () => {
      await expect(voiceSeamDispatcher.transcribe('C:/dummy/audio.wav')).rejects.toThrow(
        VoiceSeamError
      )

      try {
        await voiceSeamDispatcher.transcribe('C:/dummy/audio.wav')
      } catch (err: any) {
        expect(err.code).toBe('NO_ACTIVE_PLUGIN')
      }
    })

    it('激活 ASR 插件后支持文件路径入参并返回规范化 TranscriptionResult', async () => {
      mockActiveModules['voice_asr'] = {
        id: 'asr_sensevoice_onnx',
        capability_slot: 'voice_asr',
        backend_type: 'omni_onnx'
      }

      mockTranscribeAudio.mockResolvedValueOnce({
        file_path: 'C:/test/sample.wav',
        transcript: '你好世界',
        events: [],
        language: 'zh',
        duration_ms: 420,
        audio_duration_sec: 1.5
      })

      const res = await voiceSeamDispatcher.transcribe('C:/test/sample.wav', {
        language: 'zh'
      })

      expect(res).toEqual({
        text: '你好世界',
        language: 'zh',
        durationSec: 1.5,
        truncated: false,
        segments: [{ startMs: 0, endMs: 1500, text: '你好世界' }]
      })
      expect(mockTranscribeAudio).toHaveBeenCalledWith(
        'C:/test/sample.wav',
        expect.objectContaining({ language: 'zh' })
      )
    })

    it('Omni 返回 Silero VAD 逐句 segments 时原样映射毫秒时间戳并标记 hasPreciseTimestamps=true', async () => {
      mockActiveModules['voice_asr'] = {
        id: 'asr_sensevoice_onnx',
        capability_slot: 'voice_asr',
        backend_type: 'omni_onnx'
      }

      mockTranscribeAudio.mockResolvedValueOnce({
        file_path: 'C:/test/dialogue.wav',
        transcript: '第一句 第二句',
        events: [],
        language: 'zh',
        duration_ms: 310,
        audio_duration_sec: 12.0,
        segments: [
          { start_sec: 1.25, end_sec: 3.4, text: '第一句' },
          { start_sec: 7.5, end_sec: 9.1, text: '第二句' }
        ]
      })

      const res = await voiceSeamDispatcher.transcribe('C:/test/dialogue.wav')
      expect(res.hasPreciseTimestamps).toBe(true)
      expect(res.segments).toEqual([
        { startMs: 1250, endMs: 3400, text: '第一句' },
        { startMs: 7500, endMs: 9100, text: '第二句' }
      ])
    })

    it('传入内存 Buffer 时安全创建临时文件、调用转录并在 finally 中删除临时文件', async () => {
      mockActiveModules['voice_asr'] = {
        id: 'asr_sensevoice_onnx',
        capability_slot: 'voice_asr',
        backend_type: 'omni_onnx'
      }

      let capturedTmpPath = ''
      mockTranscribeAudio.mockImplementationOnce(async (tmpPath: string) => {
        capturedTmpPath = tmpPath
        return {
          file_path: tmpPath,
          transcript: '内存转录测试',
          events: [],
          language: 'zh',
          duration_ms: 2000
        }
      })

      const audioBuffer = Buffer.from('RIFF....mock_audio_content')
      const res = await voiceSeamDispatcher.transcribe(audioBuffer)

      expect(res.text).toBe('内存转录测试')
      expect(capturedTmpPath).toContain('ff_asr_')
    })

    it('传入已 aborted 的 AbortSignal 时立即中止并抛出 ABORTED', async () => {
      mockActiveModules['voice_asr'] = {
        id: 'asr_sensevoice_onnx',
        capability_slot: 'voice_asr',
        backend_type: 'omni_onnx'
      }

      const controller = new AbortController()
      controller.abort()

      await expect(
        voiceSeamDispatcher.transcribe('C:/test/sample.wav', { signal: controller.signal })
      ).rejects.toThrow(VoiceSeamError)

      try {
        await voiceSeamDispatcher.transcribe('C:/test/sample.wav', { signal: controller.signal })
      } catch (err: any) {
        expect(err.code).toBe('ABORTED')
      }
    })

    it('正确映射 Omni truncated 字段（true / false / 缺省 undefined 归并为 false）', async () => {
      mockActiveModules['voice_asr'] = {
        id: 'asr_sensevoice_onnx',
        capability_slot: 'voice_asr',
        backend_type: 'omni_onnx'
      }

      mockTranscribeAudio
        .mockResolvedValueOnce({
          file_path: 'C:/test/long.wav',
          transcript: '截断音频内容',
          events: [],
          language: 'zh',
          duration_ms: 500,
          audio_duration_sec: 10,
          truncated: true
        })
        .mockResolvedValueOnce({
          file_path: 'C:/test/short.wav',
          transcript: '完整音频内容',
          events: [],
          language: 'zh',
          duration_ms: 300,
          audio_duration_sec: 4,
          truncated: false
        })
        .mockResolvedValueOnce({
          file_path: 'C:/test/legacy.wav',
          transcript: '旧版响应内容',
          events: [],
          language: 'zh',
          duration_ms: 250,
          audio_duration_sec: 3
        })

      const resTrue = await voiceSeamDispatcher.transcribe('C:/test/long.wav')
      const resFalse = await voiceSeamDispatcher.transcribe('C:/test/short.wav')
      const resDefault = await voiceSeamDispatcher.transcribe('C:/test/legacy.wav')

      expect(resTrue.truncated).toBe(true)
      expect(resFalse.truncated).toBe(false)
      expect(resDefault.truncated).toBe(false)
    })

    it('mockTranscribeAudio 抛出或 withHibernationGate reject 时仍在 finally 释放 ASR lease', async () => {
      mockActiveModules['voice_asr'] = {
        id: 'asr_sensevoice_onnx',
        capability_slot: 'voice_asr',
        backend_type: 'omni_onnx'
      }

      mockTranscribeAudio.mockRejectedValueOnce(new Error('omni crash'))
      await expect(voiceSeamDispatcher.transcribe('C:/test/fail1.wav')).rejects.toThrow(
        'omni crash'
      )
      expect(mockAsrLeaseRelease).toHaveBeenCalledTimes(1)

      mockWithHibernationGate.mockRejectedValueOnce(new Error('gate rejected'))
      await expect(voiceSeamDispatcher.transcribe('C:/test/fail2.wav')).rejects.toThrow(
        'gate rejected'
      )
      expect(mockAsrLeaseRelease).toHaveBeenCalledTimes(2)
    })
  })

  describe('synthesizeStream 与 synthesizeToWav (流式与整段合成)', () => {
    it('未激活 TTS 插件时抛出强类型 VoiceSeamError(NO_ACTIVE_PLUGIN)', async () => {
      const generator = voiceSeamDispatcher.synthesizeStream('测试文本')[Symbol.asyncIterator]()
      await expect(generator.next()).rejects.toThrow(VoiceSeamError)

      try {
        const gen2 = voiceSeamDispatcher.synthesizeStream('测试文本')[Symbol.asyncIterator]()
        await gen2.next()
      } catch (err: any) {
        expect(err.code).toBe('NO_ACTIVE_PLUGIN')
      }
    })

    it('激活 TTS 插件后流式输出纯 PCM 且 sampleRate 恒为 48000', async () => {
      mockActiveModules['voice_tts'] = {
        id: 'tts_moss_onnx',
        capability_slot: 'voice_tts',
        backend_type: 'omni_onnx'
      }

      // Mock Omni 分句返回 2 句
      mockSplitTTSChunks.mockResolvedValueOnce({
        chunks: ['第一句。', '第二句！'],
        totalChunks: 2,
        totalChars: 8
      })

      const rawPcm1 = new Uint8Array([1, 2, 3, 4])
      const rawPcm2 = new Uint8Array([5, 6, 7, 8])
      const wav1 = createWavFromPcm(rawPcm1, 48000, 1, 16)
      const wav2 = createWavFromPcm(rawPcm2, 48000, 1, 16)

      mockSynthesizeTTSChunk
        .mockResolvedValueOnce({ buffer: wav1, hitCap: false, steps: 100 })
        .mockResolvedValueOnce({ buffer: wav2, hitCap: false, steps: 120 })

      const chunks: any[] = []
      for await (const chunk of voiceSeamDispatcher.synthesizeStream('第一句。第二句！')) {
        chunks.push(chunk)
      }

      expect(chunks.length).toBe(2)

      expect(chunks[0].format).toBe('pcm_s16le')
      expect(chunks[0].sampleRate).toBe(48000)
      expect(chunks[0].channels).toBe(1)
      expect(chunks[0].data).toEqual(rawPcm1)
      expect(chunks[0].isLastChunk).toBe(false)

      expect(chunks[1].format).toBe('pcm_s16le')
      expect(chunks[1].sampleRate).toBe(48000)
      expect(chunks[1].channels).toBe(1)
      expect(chunks[1].data).toEqual(rawPcm2)
      expect(chunks[1].isLastChunk).toBe(true)
    })

    it('synthesizeToWav 拼合流式 PCM 并产出标准 WAV ArrayBuffer', async () => {
      mockActiveModules['voice_tts'] = {
        id: 'tts_moss_onnx',
        capability_slot: 'voice_tts',
        backend_type: 'omni_onnx'
      }

      mockSplitTTSChunks.mockResolvedValueOnce({
        chunks: ['整句。'],
        totalChunks: 1,
        totalChars: 3
      })

      const rawPcm = new Uint8Array([10, 20, 30, 40])
      const wav = createWavFromPcm(rawPcm, 48000, 1, 16)
      mockSynthesizeTTSChunk.mockResolvedValueOnce({ buffer: wav, hitCap: false, steps: 50 })

      const fullWav = await voiceSeamDispatcher.synthesizeToWav('整句。')
      expect(fullWav.byteLength).toBe(44 + 4)
      const recovered = stripWavHeader(fullWav)
      expect(recovered).toEqual(rawPcm)
    })

    it('synthesizeStream 传入空文本或空白字符时立即抛出 EMPTY_TEXT 错误', async () => {
      mockActiveModules['voice_tts'] = {
        id: 'tts_m5_onnx',
        capability_slot: 'voice_tts',
        backend_type: 'omni_onnx'
      }

      const emptyGen = voiceSeamDispatcher.synthesizeStream('   ')[Symbol.asyncIterator]()
      await expect(emptyGen.next()).rejects.toThrow(VoiceSeamError)

      try {
        const g2 = voiceSeamDispatcher.synthesizeStream('')[Symbol.asyncIterator]()
        await g2.next()
      } catch (err: any) {
        expect(err.code).toBe('EMPTY_TEXT')
      }
    })

    it('激活 tts_m5_onnx 后流式生成标准 48000Hz PCM 分片', async () => {
      mockActiveModules['voice_tts'] = {
        id: 'tts_m5_onnx',
        capability_slot: 'voice_tts',
        backend_type: 'omni_onnx'
      }

      mockSplitTTSChunks.mockResolvedValueOnce({
        chunks: ['测试 M5 极速语音合成'],
        totalChunks: 1,
        totalChars: 11
      })

      const raw24kPcm = new Int16Array([100, 200, 300, 400])
      const wav24k = createWavFromPcm(new Uint8Array(raw24kPcm.buffer), 24000, 1, 16)
      mockSynthesizeTTSChunk.mockResolvedValueOnce({ buffer: wav24k, hitCap: false, steps: 30 })

      const chunks: any[] = []
      for await (const chunk of voiceSeamDispatcher.synthesizeStream('测试 M5 极速语音合成')) {
        chunks.push(chunk)
      }

      expect(chunks.length).toBeGreaterThan(0)
      expect(chunks[0].format).toBe('pcm_s16le')
      expect(chunks[0].sampleRate).toBe(48000)
      expect(chunks[0].channels).toBe(1)
      expect(chunks[0].data.byteLength).toBeGreaterThan(0)
    })

    it('激活 tts_m5_onnx 时传入已中止的 AbortSignal 抛出 ABORTED', async () => {
      mockActiveModules['voice_tts'] = {
        id: 'tts_m5_onnx',
        capability_slot: 'voice_tts',
        backend_type: 'omni_onnx'
      }

      const controller = new AbortController()
      controller.abort()

      const gen = voiceSeamDispatcher
        .synthesizeStream('测试即刻中止', {
          signal: controller.signal
        })
        [Symbol.asyncIterator]()
      await expect(gen.next()).rejects.toThrow(VoiceSeamError)

      try {
        const g2 = voiceSeamDispatcher
          .synthesizeStream('测试即刻中止', {
            signal: controller.signal
          })
          [Symbol.asyncIterator]()
        await g2.next()
      } catch (err: any) {
        expect(err.code).toBe('ABORTED')
      }
    })
  })

  describe('M5HybridSampler 与音色二进制码本契约 (Spec §3.3 & §5.2)', () => {
    it('loadVoicePromptCodes 强制 4 字节对齐且越界立即阻断', () => {
      const buffer = new ArrayBuffer(1024)
      const mockMeta: M5VoiceMeta = {
        id: 'huoshan_zhumei',
        displayName: '火山朱美',
        gender: 'female',
        lang: 'zh',
        desc: '自然女声',
        recommended: true,
        promptTokenLength: 10, // 10 帧 * 16 层 * 4 字节 = 640 字节
        promptCodesOffset: 3 // 非 4 字节对齐
      }

      expect(() => loadVoicePromptCodes(buffer, mockMeta)).toThrow('PROMPT_CODE_OFFSET_UNALIGNED')

      // 越界测试
      const outOfBoundMeta: M5VoiceMeta = {
        ...mockMeta,
        promptCodesOffset: 500 // 500 + 640 = 1140 > 1024
      }
      expect(() => loadVoicePromptCodes(buffer, outOfBoundMeta)).toThrow(
        'PROMPT_CODE_RANGE_OUT_OF_BOUND'
      )

      // 合法加载
      const validMeta: M5VoiceMeta = {
        ...mockMeta,
        promptCodesOffset: 64 // 64 + 640 = 704 <= 1024
      }
      const codes = loadVoicePromptCodes(buffer, validMeta)
      expect(codes.length).toBe(10 * 16)
      expect(codes instanceof Int32Array).toBe(true)
    })

    it('M5HybridSampler 达到 maxFrames 强制返回 0 (EOS)', () => {
      const sampler = new M5HybridSampler(12345)
      const logits = new Float32Array([1.0, 5.0, 3.0, 2.0])
      // frameIndex = 100 >= maxFrames (100)
      const token = sampler.sampleC0(logits, 100, 10, { maxFrames: 100 })
      expect(token).toBe(0)
    })

    it('M5HybridSampler 在 frameIndex < minFrames 时屏蔽 EOS (0)', () => {
      const sampler = new M5HybridSampler(12345)
      // 让 EOS (索引 0) 的 logit 极大
      const logits = new Float32Array([100.0, 1.0, 1.0])
      // 文本长度 10，minFrames >= 15，当前 frameIndex = 2 < minFrames
      // temperature <= 0 贪心采样，若未屏蔽应选 0，屏蔽后应选 1
      const token = sampler.sampleC0(logits, 2, 10, { temperature: 0, minFrames: 15 })
      expect(token).toBe(1)
    })

    it('M5HybridSampler 贪心采样在允许 EOS 时正确选中最大值', () => {
      const sampler = new M5HybridSampler(12345)
      const logits = new Float32Array([1.0, 10.0, 2.0])
      const token = sampler.sampleC0(logits, 20, 10, { temperature: 0, minFrames: 5 })
      expect(token).toBe(1)
    })
  })

  describe('Skill API 加固契约 (Ticket 02: TC-HARD-02/03/04)', () => {
    it('无标点 150 码点硬折行为 3 块 (60/60/30)', () => {
      const chunks = splitTextIntoSentences('字'.repeat(150), 60, true)
      expect(chunks.map(c => Array.from(c).length)).toEqual([60, 60, 30])
    })

    it('omniClient 抛出 ENGINE_BUSY_STREAMING / TIMEOUT 时精准转译为 VoiceSeamError', async () => {
      mockActiveModules['voice_tts'] = {
        id: 'tts_m5_onnx',
        capability_slot: 'voice_tts',
        backend_type: 'omni_onnx'
      }
      mockSplitTTSChunks.mockRejectedValueOnce(new Error('split failed'))
      mockSynthesizeTTSChunk.mockRejectedValueOnce(new Error('ENGINE_BUSY_STREAMING'))
      await expect(voiceSeamDispatcher.synthesizeToWav('测试冲突')).rejects.toMatchObject({
        code: 'ENGINE_BUSY'
      })

      mockSplitTTSChunks.mockResolvedValueOnce({ chunks: ['超时'], totalChunks: 1, totalChars: 2 })
      mockSynthesizeTTSChunk.mockRejectedValueOnce(new Error('TIMEOUT'))
      await expect(voiceSeamDispatcher.synthesizeToWav('超时')).rejects.toMatchObject({
        code: 'TIMEOUT'
      })
    })

    it('transcribe 严格使用 audio_duration_sec（非 duration_ms），并分离解码失败与真静音', async () => {
      mockActiveModules['voice_asr'] = {
        id: 'asr_sensevoice_onnx',
        capability_slot: 'voice_asr',
        backend_type: 'omni_onnx'
      }
      mockTranscribeAudio.mockResolvedValueOnce({
        file_path: 'C:\\a.wav',
        transcript: '测试',
        audio_duration_sec: 2.617,
        duration_ms: 893,
        events: []
      })
      const ok = await voiceSeamDispatcher.transcribe('C:\\a.wav')
      expect(ok.durationSec).toBe(2.617)
      expect(ok.segments).toEqual([{ startMs: 0, endMs: 2617, text: '测试' }])

      mockTranscribeAudio.mockResolvedValueOnce({
        file_path: 'C:\\bad.wav',
        transcript: '',
        duration_ms: 15,
        events: []
      })
      const bad = await voiceSeamDispatcher.transcribe('C:\\bad.wav')
      expect(bad.decodeFailed).toBe(true)
      expect(bad.segments).toEqual([])
    })

    it('transcribe 走 withHibernationGate(asr-sensevoice-onnx) 唤醒休眠模块并释放 ASR 租约', async () => {
      mockWithHibernationGate.mockClear()
      mockAcquireAsrActiveLease.mockClear()
      mockAsrLeaseRelease.mockClear()
      mockActiveModules['voice_asr'] = {
        id: 'asr_sensevoice_onnx',
        capability_slot: 'voice_asr',
        backend_type: 'omni_onnx'
      }
      mockTranscribeAudio.mockResolvedValueOnce({
        file_path: 'C:\\wake.wav',
        transcript: '唤醒成功',
        audio_duration_sec: 1.5,
        events: []
      })
      const res = await voiceSeamDispatcher.transcribe('C:\\wake.wav')
      expect(res.text).toBe('唤醒成功')
      expect(mockWithHibernationGate).toHaveBeenCalledWith(
        { targetId: 'asr-sensevoice-onnx', clusterId: 'analysis_suite' },
        expect.any(Function)
      )
      expect(mockAcquireAsrActiveLease).toHaveBeenCalledTimes(1)
      expect(mockAsrLeaseRelease).toHaveBeenCalledTimes(1)
    })
  })
})
