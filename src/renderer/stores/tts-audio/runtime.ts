/**
 * TTS 运行时可变状态单例
 * 原 tts-audio-store.ts 内的模块级闭包变量统一收敛于此，
 * 供音频调度引擎各子模块与 store slice 共享读写，保持原「单例闭包」语义不变
 */

import type { StreamingPCMPlayer } from '../../utils/streaming-pcm-player'
import type { ScheduledAudioSource, TTSChunkCue, TTSPlayOptions } from './types'

const GLOBAL_TTS_RUNTIME_KEY = '__FIREFLY_TTS_AUDIO_RUNTIME__'

function createRuntime() {
  return {
    audioContext: null as AudioContext | null,
    sessionCounter: 0,
    activeSessionId: 0,
    hotSwitchCounter: 0,
    scheduledSources: [] as ScheduledAudioSource[],
    nextStartTime: 0,
    currentMasterCues: null as TTSChunkCue[] | null,
    currentMasterTotalDuration: 0,
    // chunkIndex -> Uint8Array
    cachedChunksMap: new Map<number, Uint8Array>(),
    currentCleanedChunks: [] as string[],
    progressTimer: null as ReturnType<typeof setInterval> | null,
    isAllChunksScheduled: false,
    isHotSwitchInProgress: false,
    currentStreamingPlayer: null as StreamingPCMPlayer | null,
    activeStreamCleanups: [] as (() => void)[],
    activeSynthesizingCount: 0,
    currentPlayOptions: undefined as TTSPlayOptions | undefined
  }
}

type TTSRuntime = ReturnType<typeof createRuntime>

function getOrCreateRuntime(): TTSRuntime {
  const isVitest = typeof process !== 'undefined' && Boolean(process.env?.VITEST)
  const g = globalThis as Record<string, unknown>
  if (!isVitest && g[GLOBAL_TTS_RUNTIME_KEY]) {
    return g[GLOBAL_TTS_RUNTIME_KEY] as TTSRuntime
  }
  const created = createRuntime()
  if (!isVitest) {
    g[GLOBAL_TTS_RUNTIME_KEY] = created
  }
  return created
}

// 内部闭包全局运行时实例（跨 HMR 保持单例一致）
export const rt = getOrCreateRuntime()
