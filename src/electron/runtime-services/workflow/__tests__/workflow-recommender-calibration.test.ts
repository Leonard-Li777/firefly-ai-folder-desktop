/**
 * 工作流推荐器元数据校准与 12 黄金场景全量回归套件 (Spec v1.4 & Ticket 05)
 *
 * 覆盖：
 * 1. 全量模板扩展名权重和门禁（|sum - 1.0| <= 0.001）与 11 套清洗 / 8 套重度工程门禁核验；
 * 2. 12 类黄金目录回归矩阵（含 #1/#9 Stage A 仅 L0 与 Stage A+B 双入口、#12a/#12b/#12c 细分断言）；
 * 3. 边界与负向断言：生活垂类叠加 EXIF/L0 仍 <= 70、T1 跳过 deltaMeta、L0/L1 钳制与覆盖、
 *    小样本 < 3 置空、同梯队确定性 tie-breaker。
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import type {
  DirectoryMediaHeaderProfile,
  DirectoryMediaSizeProfile,
  DirectoryProfileStats
} from '@firefly/types'
import {
  buildObservedMarkerTokens,
  computeMetadataDelta,
  CONFIG_METADATA,
  DEFAULT_DIRECTORY_PROFILER_ADAPTIVE_THRESHOLD,
  DEFAULT_DIRECTORY_PROFILER_TIMEOUT_MS,
  DEFAULT_UNIFIED_CONFIG,
  matchesWorkflowMarkers,
  recommendWorkflowByProfile,
  resolveEffectiveFilterPolicy,
  shouldIngressFile
} from '@firefly/shared'
import { LOCAL_WORKFLOW_SOURCE } from '../../../config/local-workflow-source'
import { DirectoryProfiler } from '../../filesystem/directory-profiler-service'

const MB = 1024 * 1024

function makeSizeProfile(partial: Partial<DirectoryMediaSizeProfile>): DirectoryMediaSizeProfile {
  return {
    sampledStatCount: 10,
    videoSampleCount: 0,
    audioSampleCount: 0,
    pdfSampleCount: 0,
    ...partial
  }
}

describe('Workflow Recommender Calibration & 12 Golden Matrix (Spec v1.4)', () => {
  const OFFICIAL_WORKFLOWS = LOCAL_WORKFLOW_SOURCE()

  describe('1. 全量模板权重和门禁与 11 套清洗 / 8 套重度工程核验', () => {
    it('LOCAL_WORKFLOW_SOURCE 全部 99 套模板的 extensionWeights 权重和均满足 |sum - 1.0| <= 0.001', () => {
      expect(OFFICIAL_WORKFLOWS.length).toBe(99)
      for (const tpl of OFFICIAL_WORKFLOWS) {
        const weights =
          (tpl as any).extensionWeights ?? (tpl as any).workspace_config?.extensionWeights
        if (!weights || typeof weights !== 'object') continue
        const entries = Object.values(weights).filter(
          (v): v is number => typeof v === 'number' && Number.isFinite(v)
        )
        if (entries.length === 0) continue
        const sum = entries.reduce((acc, v) => acc + v, 0)
        expect(Math.abs(sum - 1.0), `模板 ${tpl.id} 权重和=${sum}`).toBeLessThanOrEqual(0.001)
      }
    })

    it('11 套清洗模板不再误标泛用格式为独占，8 套重度专业工程模板完整保留专业工程独占门禁', () => {
      const byId = new Map(OFFICIAL_WORKFLOWS.map(w => [w.id, w]))

      const getExclusiveExts = (id: string): string[] => {
        const tpl = byId.get(id)
        expect(tpl, `缺少模板 ${id}`).toBeDefined()
        const rules = (tpl as any).workspace_config?.customIncludeRules ?? []
        return rules
          .filter((r: any) => typeof r?.id === 'string' && /-exclusive-/i.test(r.id))
          .map((r: any) => String(r.value).toLowerCase())
      }

      // 清洗后不再误标为独占的代表检查
      expect(getExclusiveExts('builtin.workflow.screenshots-screenrecord-vault')).not.toContain(
        '.png'
      )
      expect(getExclusiveExts('builtin.workflow.screenshots-screenrecord-vault')).not.toContain(
        '.jpg'
      )
      expect(getExclusiveExts('builtin.workflow.scanned-documents-vault')).not.toContain('.pdf')
      expect(getExclusiveExts('builtin.workflow.newmedia-content')).not.toContain('.aep')
      expect(getExclusiveExts('builtin.workflow.newmedia-content')).not.toContain('.prproj')
      expect(getExclusiveExts('builtin.workflow.pm-product-workflow')).not.toContain('.fig')

      // 重度专业工程模板保留专业独占格式（如 .prproj / .blend / .dwg 等）
      expect(getExclusiveExts('builtin.workflow.video-production')).toContain('.prproj')
      expect(getExclusiveExts('builtin.workflow.game-dev-assets')).toContain('.blend')
      expect(getExclusiveExts('builtin.workflow.architectural-cad-design')).toContain('.dwg')
    })

    it('8 套重度工程模板面对纯通用 .mp4/.jpg 目录时仍受 hasCreativeProjectExcl 拦截不误抢 Top 1', () => {
      const stats: DirectoryProfileStats = {
        totalFiles: 30,
        countsByExt: { mp4: 20, jpg: 10 },
        mediaSizeProfile: makeSizeProfile({
          videoSampleCount: 15,
          videoMedianBytes: 35 * MB,
          smallVideoRatio: 1.0,
          largeVideoRatio: 0
        })
      }
      const recs = recommendWorkflowByProfile(stats, OFFICIAL_WORKFLOWS)
      expect(recs[0].workflowId).not.toBe('builtin.workflow.video-production')
      expect(recs[0].workflowId).not.toBe('builtin.workflow.game-dev-assets')
      expect(recs[0].workflowId).not.toBe('builtin.workflow.graphic-brand-design')
    })
  })

  describe('2. 12 类黄金目录回归矩阵 (Spec §4.2)', () => {
    it('#1 短视频/自媒体目录 (F:\\lilun\\Videos)：Stage A (仅 L0) 与 Stage A+B (L0+L1) 双入口均首推 newmedia-content', () => {
      const baseStats: DirectoryProfileStats = {
        totalFiles: 40,
        countsByExt: { mp4: 26, mov: 4, jpg: 6, png: 4 },
        mediaSizeProfile: makeSizeProfile({
          videoSampleCount: 15,
          videoMedianBytes: 42 * MB,
          videoP90Bytes: 110 * MB,
          smallVideoRatio: 0.93,
          largeVideoRatio: 0
        })
      }

      // 入口 A：仅 Stage A + L0 (mediaHeaderProfile === undefined)
      const stageARecs = recommendWorkflowByProfile(baseStats, OFFICIAL_WORKFLOWS)
      expect(stageARecs[0].workflowId).toBe('builtin.workflow.newmedia-content')
      expect(stageARecs[0].workflowId).not.toBe('builtin.workflow.movie-cinema')
      expect(stageARecs[0].workflowId).not.toBe('builtin.workflow.video-production')

      // 入口 B：Stage A+B 叠加 L1（竖屏短视频 45s）
      const stageBStats: DirectoryProfileStats = {
        ...baseStats,
        mediaHeaderProfile: {
          sampledHeaderCount: 6,
          videoDurationMedianSec: 45,
          videoBitrateMedianMbps: 8.5,
          verticalVideoRatio: 0.83
        }
      }
      const stageBRecs = recommendWorkflowByProfile(stageBStats, OFFICIAL_WORKFLOWS)
      expect(stageBRecs[0].workflowId).toBe('builtin.workflow.newmedia-content')
      expect(stageBRecs[0].score).toBeGreaterThanOrEqual(stageARecs[0].score)
    })

    it('#2 影视收藏库 (大体积 .mkv/.mp4/.srt)：首推 movie-cinema', () => {
      const stats: DirectoryProfileStats = {
        totalFiles: 25,
        countsByExt: { mkv: 12, mp4: 8, srt: 5 },
        mediaSizeProfile: makeSizeProfile({
          videoSampleCount: 15,
          videoMedianBytes: 1800 * MB,
          videoP90Bytes: 4200 * MB,
          largeVideoRatio: 0.9,
          smallVideoRatio: 0
        })
      }
      const recs = recommendWorkflowByProfile(stats, OFFICIAL_WORKFLOWS)
      expect(recs[0].workflowId).toBe('builtin.workflow.movie-cinema')
    })

    it('#3 专业剪辑工程目录 (.prproj/.drp/.mp4/.mov)：T1 首推 video-production', () => {
      const stats: DirectoryProfileStats = {
        totalFiles: 30,
        countsByExt: { prproj: 5, drp: 2, mp4: 18, mov: 5 }
      }
      const recs = recommendWorkflowByProfile(stats, OFFICIAL_WORKFLOWS)
      expect(recs[0].workflowId).toBe('builtin.workflow.video-production')
      expect(recs[0].tier).toBe('T1')
    })

    it('#4 截图与录屏库 (.png/.mp4 无 EXIF 高屏幕分辨率 + 低码率长录屏)：首推 screenshots-screenrecord-vault', () => {
      const stats: DirectoryProfileStats = {
        totalFiles: 36,
        countsByExt: { png: 24, jpg: 4, mp4: 8 },
        mediaHeaderProfile: {
          sampledHeaderCount: 8,
          imageExifRatio: 0,
          imageScreenResRatio: 0.9,
          videoDurationMedianSec: 1200,
          videoBitrateMedianMbps: 1.2
        }
      }
      const recs = recommendWorkflowByProfile(stats, OFFICIAL_WORKFLOWS)
      expect(recs[0].workflowId).toBe('builtin.workflow.screenshots-screenrecord-vault')
    })

    it('#5 相机摄影目录 (.cr3/.jpg RAW + 相机实拍)：首推摄影工作流', () => {
      const stats: DirectoryProfileStats = {
        totalFiles: 40,
        countsByExt: { cr3: 10, jpg: 30 },
        mediaHeaderProfile: {
          sampledHeaderCount: 6,
          imageExifRatio: 0.95,
          imageScreenResRatio: 0
        }
      }
      const recs = recommendWorkflowByProfile(stats, OFFICIAL_WORKFLOWS)
      expect(recs[0].tier).toBe('T1')
      expect(recs[0].workflowId).toMatch(/photo|photography|camera/i)
    })

    it('#6 在线课程制作目录 (.mp4/.pptx/.pdf/.srt + 长低码率录课视频)：首推 online-course-production', () => {
      const stats: DirectoryProfileStats = {
        totalFiles: 32,
        countsByExt: { mp4: 14, pptx: 6, pdf: 6, srt: 6 },
        mediaHeaderProfile: {
          sampledHeaderCount: 6,
          videoDurationMedianSec: 1800,
          videoBitrateMedianMbps: 1.1
        }
      }
      const recs = recommendWorkflowByProfile(stats, OFFICIAL_WORKFLOWS)
      expect(recs[0].workflowId).toBe('builtin.workflow.online-course-production')
    })

    it('#7 音乐曲库 (.mp3/.flac 常规歌曲时长 240s)：首推 music-audio', () => {
      const stats: DirectoryProfileStats = {
        totalFiles: 30,
        countsByExt: { mp3: 22, flac: 8 },
        mediaHeaderProfile: {
          sampledHeaderCount: 6,
          audioDurationMedianSec: 240
        }
      }
      const recs = recommendWorkflowByProfile(stats, OFFICIAL_WORKFLOWS)
      expect(recs[0].workflowId).toBe('builtin.workflow.music-audio')
    })

    it('#8 播客制作目录 (.mp3/.wav 大体积长音频 2400s)：podcast-production 显著受益进入首选区间', () => {
      const stats: DirectoryProfileStats = {
        totalFiles: 24,
        countsByExt: { mp3: 12, wav: 10, srt: 2 },
        mediaSizeProfile: makeSizeProfile({
          audioSampleCount: 12,
          audioMedianBytes: 60 * MB,
          largeAudioRatio: 0.85
        }),
        mediaHeaderProfile: {
          sampledHeaderCount: 6,
          audioDurationMedianSec: 2400
        }
      }
      const recs = recommendWorkflowByProfile(stats, OFFICIAL_WORKFLOWS)
      const podcastDelta = computeMetadataDelta(
        'builtin.workflow.podcast-production',
        stats.mediaSizeProfile,
        stats.mediaHeaderProfile
      )
      const musicDelta = computeMetadataDelta(
        'builtin.workflow.music-audio',
        stats.mediaSizeProfile,
        stats.mediaHeaderProfile
      )
      expect(podcastDelta).toBeGreaterThan(0)
      expect(musicDelta).toBeLessThan(0)
      expect(recs.slice(0, 3).map(r => r.workflowId)).toContain(
        'builtin.workflow.podcast-production'
      )
    })

    it('#9 纯图片欣赏/壁纸库 (.jpg/.png/.webp)：Stage A (仅 L0) 与 Stage A+B (L0+L1) 双入口均首推 visual-appreciation-vault', () => {
      const stageAStats: DirectoryProfileStats = {
        totalFiles: 40,
        countsByExt: { jpg: 18, png: 12, webp: 10 }
      }
      const stageARecs = recommendWorkflowByProfile(stageAStats, OFFICIAL_WORKFLOWS)
      expect(stageARecs[0].workflowId).toBe('builtin.workflow.visual-appreciation-vault')

      const stageBStats: DirectoryProfileStats = {
        ...stageAStats,
        mediaHeaderProfile: {
          sampledHeaderCount: 6,
          imageExifRatio: 0,
          imageScreenResRatio: 0.1,
          imageA4PortraitRatio: 0
        }
      }
      const stageBRecs = recommendWorkflowByProfile(stageBStats, OFFICIAL_WORKFLOWS)
      expect(stageBRecs[0].workflowId).toBe('builtin.workflow.visual-appreciation-vault')
    })

    it('#10 桌面混合散杂目录 (.lnk/.docx/.png, isDesktopPath: true)：首推桌面整理工作流', () => {
      const stats: DirectoryProfileStats = {
        totalFiles: 25,
        countsByExt: { lnk: 8, docx: 6, png: 6, pdf: 5 },
        isDesktopPath: true
      }
      const recs = recommendWorkflowByProfile(stats, OFFICIAL_WORKFLOWS)
      expect(recs[0].workflowId).toMatch(/desktop/i)
    })

    it('#11 下载目录 (.exe/.msi/.zip/.pdf, isDownloadsPath: true)：首推 downloads-triage', () => {
      const stats: DirectoryProfileStats = {
        totalFiles: 30,
        countsByExt: { exe: 10, msi: 4, zip: 10, pdf: 6 },
        isDownloadsPath: true
      }
      const recs = recommendWorkflowByProfile(stats, OFFICIAL_WORKFLOWS)
      expect(recs[0].workflowId).toBe('builtin.workflow.downloads-triage')
    })

    it('#12a 产品 PRD 目录 (.xmind/.rp/.docx/.pdf/.png)：pm-product-workflow 进入 Top 3', () => {
      const stats: DirectoryProfileStats = {
        totalFiles: 20,
        countsByExt: { xmind: 4, rp: 2, docx: 6, pdf: 4, png: 4 }
      }
      const recs = recommendWorkflowByProfile(stats, OFFICIAL_WORKFLOWS)
      expect(recs.slice(0, 3).map(r => r.workflowId)).toContain(
        'builtin.workflow.pm-product-workflow'
      )
    })

    it('#12b 纯扫描文档目录 (纯 .pdf + A4 竖向扫描特征)：首推 scanned-documents-vault', () => {
      const stats: DirectoryProfileStats = {
        totalFiles: 24,
        countsByExt: { pdf: 22, jpg: 2 },
        mediaHeaderProfile: {
          sampledHeaderCount: 6,
          imageExifRatio: 0,
          imageA4PortraitRatio: 0.9,
          pdfPageCountMedian: 4
        }
      }
      const recs = recommendWorkflowByProfile(stats, OFFICIAL_WORKFLOWS)
      expect(recs[0].workflowId).toBe('builtin.workflow.scanned-documents-vault')
    })

    it('#12c 生活垂类防误杀：未语义解锁时即便叠加 L0/EXIF 信号，宠物/菜谱等仍严格 <= 70 分', () => {
      const stats: DirectoryProfileStats = {
        totalFiles: 35,
        countsByExt: { jpg: 25, mp4: 10 },
        mediaSizeProfile: makeSizeProfile({
          videoSampleCount: 10,
          videoMedianBytes: 30 * MB,
          smallVideoRatio: 1.0
        }),
        mediaHeaderProfile: {
          sampledHeaderCount: 6,
          imageExifRatio: 0.9,
          videoDurationMedianSec: 30,
          verticalVideoRatio: 0.8
        }
      }
      const recs = recommendWorkflowByProfile(stats, OFFICIAL_WORKFLOWS)
      for (const lifestyleId of [
        'builtin.workflow.pet-care-diary',
        'builtin.workflow.cooking-recipes-vault',
        'builtin.workflow.senior-life-archive'
      ]) {
        const hit = recs.find(r => r.workflowId === lifestyleId)
        if (hit) {
          expect(hit.score).toBeLessThanOrEqual(70)
        }
      }
    })
  })

  describe('3. 元数据软加权边界、T1 免疫与确定性 tie-breaker', () => {
    it('L0 单层钳制 [-6, +8]，L0+L1 联合钳制 [-10, +12]，同维度 L1 覆盖 L0 防双计', () => {
      const l0Small = makeSizeProfile({
        videoSampleCount: 10,
        videoMedianBytes: 20 * MB,
        smallVideoRatio: 1.0
      })
      const l1ShortVert: DirectoryMediaHeaderProfile = {
        sampledHeaderCount: 6,
        videoDurationMedianSec: 30,
        verticalVideoRatio: 1.0
      }

      const l0Only = computeMetadataDelta('builtin.workflow.newmedia-content', l0Small, undefined)
      expect(l0Only).toBeGreaterThanOrEqual(-6)
      expect(l0Only).toBeLessThanOrEqual(8)

      const combined = computeMetadataDelta(
        'builtin.workflow.newmedia-content',
        l0Small,
        l1ShortVert
      )
      expect(combined).toBeGreaterThanOrEqual(-10)
      expect(combined).toBeLessThanOrEqual(12)
      // 同维度 L1 覆盖 L0：不得出现 6 + 8 = 14 双倍叠加
      expect(combined).toBe(8)

      // 相机 EXIF 正向特征对真实摄影模板 photography-raw 精确返回 +6
      const cameraPhotoDelta = computeMetadataDelta('builtin.workflow.photography-raw', undefined, {
        sampledHeaderCount: 6,
        imageExifRatio: 0.85,
        imageScreenResRatio: 0
      })
      expect(cameraPhotoDelta).toBe(6)
    })

    it('单模态样本不足 (< 3) 导致字段全 undefined 时 deltaMeta 恒为 0', () => {
      const emptyL0 = makeSizeProfile({ videoSampleCount: 2, audioSampleCount: 1 })
      const emptyL1: DirectoryMediaHeaderProfile = { sampledHeaderCount: 2 }
      expect(computeMetadataDelta('builtin.workflow.newmedia-content', emptyL0, emptyL1)).toBe(0)
      expect(computeMetadataDelta('builtin.workflow.movie-cinema', emptyL0, emptyL1)).toBe(0)
    })

    it('T1 梯队恒跳过 deltaMeta（正负均不改变 T1 分数）', () => {
      const baseT1: DirectoryProfileStats = {
        totalFiles: 20,
        countsByExt: { prproj: 4, mp4: 16 }
      }
      const withL1Boost: DirectoryProfileStats = {
        ...baseT1,
        mediaHeaderProfile: {
          sampledHeaderCount: 6,
          videoBitrateMedianMbps: 50,
          videoDurationMedianSec: 120
        }
      }
      const rBase = recommendWorkflowByProfile(baseT1, OFFICIAL_WORKFLOWS)
      const rBoost = recommendWorkflowByProfile(withL1Boost, OFFICIAL_WORKFLOWS)
      expect(rBase[0].tier).toBe('T1')
      expect(rBoost[0].tier).toBe('T1')
      expect(rBoost[0].workflowId).toBe(rBase[0].workflowId)
      expect(rBoost[0].score).toBe(rBase[0].score)
    })

    it('同梯队同分时按 distFit → modalityCosine → matchedRatio → workflowId 确定性仲裁', () => {
      const synthTemplates: any[] = [
        {
          id: 'custom.alpha',
          name: 'Alpha',
          summary: 'Alpha',
          category: 'general',
          persona: 'general',
          origin: 'custom',
          extensions: { common: ['.jpg', '.png'], weights: { '.jpg': 0.8, '.png': 0.2 } }
        },
        {
          id: 'custom.beta',
          name: 'Beta',
          summary: 'Beta',
          category: 'general',
          persona: 'general',
          origin: 'custom',
          extensions: { common: ['.jpg', '.png'], weights: { '.jpg': 0.5, '.png': 0.5 } }
        }
      ]
      const stats: DirectoryProfileStats = {
        totalFiles: 20,
        countsByExt: { jpg: 16, png: 4 }
      }
      const r1 = recommendWorkflowByProfile(stats, synthTemplates)
      const r2 = recommendWorkflowByProfile(stats, synthTemplates)
      expect(r1).toEqual(r2)
      expect(r1[0].workflowId).toBe('custom.alpha')
    })

    it('运行时派生 JSON (local_workflow_en-US.json) 与 F:\\lilun\\Videos 实盘 34 文件画像首推 newmedia-content', async () => {
      const jsonPath = path.resolve(
        process.cwd(),
        'build/extraResources/configs/local_workflow_en-US.json'
      )
      const runtimeWorkflows = JSON.parse(await fs.readFile(jsonPath, 'utf-8'))
      const realVideosStats: DirectoryProfileStats = {
        totalFiles: 34,
        countsByExt: {
          '.mp4': 23,
          '.jpg': 5,
          '.wav': 2,
          '.mp3': 1,
          '.srt': 1,
          '.exe_': 1,
          '.pftconfig': 1
        },
        mediaSizeProfile: makeSizeProfile({
          videoSampleCount: 15,
          videoMedianBytes: Math.round(7.3 * MB),
          videoP90Bytes: Math.round(460 * MB),
          smallVideoRatio: 0.87,
          largeVideoRatio: 0.09,
          audioSampleCount: 3,
          audioMedianBytes: Math.round(32 * MB),
          largeAudioRatio: 0.67
        })
      }
      const recs = recommendWorkflowByProfile(realVideosStats, runtimeWorkflows)
      expect(recs[0].workflowId).toBe('builtin.workflow.newmedia-content')
      expect(recs[0].isTopRecommendation).toBe(true)
      expect(recs[0].score).toBeGreaterThanOrEqual(80)
      const collectorRec = recs.find(r => r.workflowId === 'builtin.workflow.media-collector-vault')
      if (collectorRec) {
        expect(collectorRec.tier).toBe('T3')
      }

      // 校验非中文运行时 JSON 中 matchMarkers 保持技术标记词原样零误翻译
      const capcutRuntime = runtimeWorkflows.find(
        (w: any) => w.id === 'builtin.workflow.capcut-short-video'
      )
      expect(capcutRuntime?.workspace_config?.matchMarkers?.anyOf).toEqual([
        'jianyingpro drafts',
        'capcut drafts'
      ])
      expect(capcutRuntime?.workspace_config?.matchMarkers?.combo).toEqual([
        'draft_content.json',
        'draft_meta_info.json',
        'draft_info.json',
        'draft_virtual_store.json'
      ])
    })
  })

  describe('4. 通用 matchMarkers 目录特征通道、4 套 Phase 1 专项工作流与排除准入矩阵 (Spec v1.4)', () => {
    it('buildObservedMarkerTokens 与 matchesWorkflowMarkers 支持 Windows/POSIX 混写与大小写归一，并免疫祖先污染与单特征误报', () => {
      const winTokens = buildObservedMarkerTokens({
        totalFiles: 2,
        countsByExt: { '.json': 1 },
        directoryPath:
          'C:\\Users\\Alice\\AppData\\Local\\JianyingPro\\User Data\\Projects\\JianyingPro Drafts',
        observedEntryNames: ['20260410_Vlog', 'draft_content.json']
      })
      expect(
        matchesWorkflowMarkers({ anyOf: ['jianyingpro drafts', 'capcut drafts'] }, winTokens)
      ).toBe(true)

      const posixComboTokens = buildObservedMarkerTokens({
        totalFiles: 2,
        countsByExt: { '.json': 2 },
        directoryPath: '/Users/alice/Documents/MyCut',
        observedEntryNames: ['Draft_Content.JSON', 'draft_meta_info.json']
      })
      expect(
        matchesWorkflowMarkers(
          {
            combo: ['draft_content.json', 'draft_meta_info.json', 'draft_info.json'],
            minComboHits: 2
          },
          posixComboTokens
        )
      ).toBe(true)

      // 仅命中 combo 中 1 项不得误触发
      const singleHitTokens = buildObservedMarkerTokens({
        totalFiles: 1,
        countsByExt: { '.json': 1 },
        directoryPath: 'D:\\RandomVideos',
        observedEntryNames: ['draft_content.json']
      })
      expect(
        matchesWorkflowMarkers(
          {
            combo: ['draft_content.json', 'draft_meta_info.json', 'draft_info.json'],
            minComboHits: 2
          },
          singleHitTokens
        )
      ).toBe(false)

      // 深层祖先污染路径（仅取末 3 段）与 lark-parser 子串均不得误触发
      const ancestorPolluted = buildObservedMarkerTokens({
        totalFiles: 2,
        countsByExt: { '.cr3': 1, '.jpg': 1 },
        directoryPath: 'D:\\Feishu\\2026\\Q4\\Design\\RAW_Photos',
        observedEntryNames: ['IMG_0001.CR3', 'IMG_0002.JPG']
      })
      expect(
        matchesWorkflowMarkers(
          {
            anyOf: ['tencent files', 'filerecv', 'nt_qq', 'dingtalkfiles'],
            combo: ['feishu', 'lark', 'dingtalk', 'received files', 'file_recv'],
            minComboHits: 2
          },
          ancestorPolluted
        )
      ).toBe(false)

      const larkParserCode = buildObservedMarkerTokens({
        totalFiles: 1,
        countsByExt: { '.py': 1 },
        directoryPath: 'D:\\Code\\lark-parser\\src',
        observedEntryNames: ['parser.py', 'received files']
      })
      expect(
        matchesWorkflowMarkers(
          {
            combo: ['feishu', 'lark', 'dingtalk', 'received files', 'file_recv'],
            minComboHits: 2
          },
          larkParserCode
        )
      ).toBe(false)

      // 普通 Downloads / Desktop 目录不得误触发任何模板的 directory_marker_match
      const plainDownloadsRecs = recommendWorkflowByProfile(
        {
          totalFiles: 20,
          countsByExt: { '.pdf': 6, '.zip': 6, '.exe': 4, '.jpg': 4 },
          directoryPath: 'C:\\Users\\Alice\\Downloads',
          observedEntryNames: ['setup.exe', 'invoice.pdf', 'archive.zip']
        },
        OFFICIAL_WORKFLOWS
      )
      expect(plainDownloadsRecs[0]?.reasonCode).not.toBe('directory_marker_match')

      const plainDesktopRecs = recommendWorkflowByProfile(
        {
          totalFiles: 15,
          countsByExt: { '.lnk': 10, '.pdf': 3, '.png': 2 },
          directoryPath: 'C:\\Users\\Alice\\Desktop',
          observedEntryNames: ['Chrome.lnk', 'notes.pdf']
        },
        OFFICIAL_WORKFLOWS
      )
      expect(plainDesktopRecs[0]?.reasonCode).not.toBe('directory_marker_match')
    })

    it('4 套 Phase 1 专项目录均稳定首推对应工作流（T1 >= 97, reasonCode=directory_marker_match）', () => {
      // 1. 剪映草稿目录压过 newmedia-content 与 video-production
      const capcutRecs = recommendWorkflowByProfile(
        {
          totalFiles: 25,
          countsByExt: { '.mp4': 12, '.jpg': 5, '.wav': 4, '.srt': 4 },
          directoryPath: 'D:\\JianyingPro Drafts\\2026_ProductDemo',
          observedEntryNames: ['draft_content.json', 'draft_meta_info.json', 'Resources']
        },
        OFFICIAL_WORKFLOWS
      )
      expect(capcutRecs[0].workflowId).toBe('builtin.workflow.capcut-short-video')
      expect(capcutRecs[0].tier).toBe('T1')
      expect(capcutRecs[0].score).toBeGreaterThanOrEqual(97)
      expect(capcutRecs[0].reasonCode).toBe('directory_marker_match')

      // 2. 零采样深层根目录 D:\WeChat Files 仍可首推 wechat-files
      const wechatZeroSampleRecs = recommendWorkflowByProfile(
        {
          totalFiles: 0,
          countsByExt: {},
          directoryPath: 'D:\\WeChat Files',
          observedEntryNames: ['All Users', 'wxid_demo123']
        },
        OFFICIAL_WORKFLOWS
      )
      expect(wechatZeroSampleRecs[0].workflowId).toBe('builtin.workflow.wechat-files')
      expect(wechatZeroSampleRecs[0].tier).toBe('T1')
      expect(wechatZeroSampleRecs[0].score).toBeGreaterThanOrEqual(97)
      expect(wechatZeroSampleRecs[0].reasonCode).toBe('directory_marker_match')

      // 3. Downloads\Telegram Desktop 在强下载目录与安装包/压缩包混合下仍保持 T1 97-99 分
      const telegramRecs = recommendWorkflowByProfile(
        {
          totalFiles: 20,
          countsByExt: { '.mp4': 6, '.zip': 6, '.exe': 4, '.pdf': 4 },
          directoryPath: 'C:\\Users\\Alice\\Downloads\\Telegram Desktop',
          observedEntryNames: ['video_2026.mp4', 'tdata']
        },
        OFFICIAL_WORKFLOWS
      )
      expect(telegramRecs[0].workflowId).toBe('builtin.workflow.telegram-desktop')
      expect(telegramRecs[0].tier).toBe('T1')
      expect(telegramRecs[0].score).toBeGreaterThanOrEqual(97)
      expect(telegramRecs[0].score).toBeLessThanOrEqual(99)
      expect(telegramRecs[0].reasonCode).toBe('directory_marker_match')

      // 4. QQ FileRecv / 钉钉 / 飞书办公接收目录首推 im-office-recv
      const imOfficeRecs = recommendWorkflowByProfile(
        {
          totalFiles: 18,
          countsByExt: { '.pdf': 6, '.docx': 6, '.xlsx': 4, '.png': 2 },
          directoryPath: 'D:\\Tencent Files\\123456789\\FileRecv',
          observedEntryNames: ['2026_合同.pdf', 'Q1报表.xlsx']
        },
        OFFICIAL_WORKFLOWS
      )
      expect(imOfficeRecs[0].workflowId).toBe('builtin.workflow.im-office-recv')
      expect(imOfficeRecs[0].tier).toBe('T1')
      expect(imOfficeRecs[0].score).toBeGreaterThanOrEqual(97)
      expect(imOfficeRecs[0].reasonCode).toBe('directory_marker_match')
    })

    it('resolveEffectiveFilterPolicy 强排除剪映/微信/Telegram 内部缓存碎片且与系统硬黑名单零重复冲突', () => {
      const byId = new Map(OFFICIAL_WORKFLOWS.map(w => [w.id, w]))
      const systemRules = DEFAULT_UNIFIED_CONFIG.analysis.IGNORE_RULES
      const systemHardKeys = new Set(
        systemRules
          .filter(r => r.isSystem === true)
          .map(r => `${r.type}:${String(r.value).toLowerCase()}`)
      )

      // 1. 4 套新模板的 customExcludeRules 与系统硬黑名单（isSystem: true，如 .tmp）零重复
      for (const wfId of [
        'builtin.workflow.capcut-short-video',
        'builtin.workflow.wechat-files',
        'builtin.workflow.telegram-desktop',
        'builtin.workflow.im-office-recv'
      ]) {
        const wf = byId.get(wfId)
        expect(wf, `缺少模板 ${wfId}`).toBeDefined()
        const excludeRules = (wf as any).workspace_config?.customExcludeRules ?? []
        for (const rule of excludeRules) {
          const key = `${rule.type}:${String(rule.value).toLowerCase()}`
          expect(systemHardKeys.has(key), `${wfId} 排除规则 ${key} 与系统硬黑名单重复`).toBe(false)
        }
      }

      // 2. capcut-short-video 缓存拦截与素材放行
      const capcutWf = byId.get('builtin.workflow.capcut-short-video') as any
      const capcutPolicy = resolveEffectiveFilterPolicy({
        workspaceId: 90001,
        policyVersion: 1,
        systemRules,
        customIncludeRules: capcutWf.workspace_config.customIncludeRules,
        customExcludeRules: capcutWf.workspace_config.customExcludeRules
      })
      expect(
        shouldIngressFile('D:/JianyingPro Drafts/p1/draft_content.json', false, capcutPolicy)
      ).toBe(false)
      expect(
        shouldIngressFile(
          'D:/JianyingPro Drafts/p1/Resources/audioAlg/foo.bin',
          false,
          capcutPolicy
        )
      ).toBe(false)
      expect(
        shouldIngressFile('D:/JianyingPro Drafts/p1/matting/mask.png', false, capcutPolicy)
      ).toBe(false)
      expect(shouldIngressFile('D:/JianyingPro Drafts/p1/template.tmp', false, capcutPolicy)).toBe(
        false
      )
      expect(
        shouldIngressFile('D:/JianyingPro Drafts/p1/exports/final.mp4', false, capcutPolicy)
      ).toBe(true)
      expect(
        shouldIngressFile('D:/JianyingPro Drafts/p1/audio/voice.wav', false, capcutPolicy)
      ).toBe(true)
      expect(
        shouldIngressFile('D:/JianyingPro Drafts/p1/cover/thumb.jpg', false, capcutPolicy)
      ).toBe(true)
      expect(shouldIngressFile('D:/JianyingPro Drafts/p1/sub/zh.srt', false, capcutPolicy)).toBe(
        true
      )

      // 3. wechat-files 缓存拦截与文档放行
      const wechatWf = byId.get('builtin.workflow.wechat-files') as any
      const wechatPolicy = resolveEffectiveFilterPolicy({
        workspaceId: 90002,
        policyVersion: 1,
        systemRules,
        customIncludeRules: wechatWf.workspace_config.customIncludeRules,
        customExcludeRules: wechatWf.workspace_config.customExcludeRules
      })
      expect(shouldIngressFile('D:/WeChat Files/wxid/Msg/MicroMsg.db', false, wechatPolicy)).toBe(
        false
      )
      expect(
        shouldIngressFile(
          'D:/WeChat Files/wxid/FileStorage/Image/2025-03/abc.dat',
          false,
          wechatPolicy
        )
      ).toBe(false)
      expect(
        shouldIngressFile('D:/WeChat Files/wxid/FileStorage/Thumb/t.jpg', false, wechatPolicy)
      ).toBe(false)
      expect(shouldIngressFile('D:/WeChat Files/wxid/Applet/pkg.mp4', false, wechatPolicy)).toBe(
        false
      )
      expect(
        shouldIngressFile(
          'D:/WeChat Files/wxid/FileStorage/File/2025-03/合同.pdf',
          false,
          wechatPolicy
        )
      ).toBe(true)

      // 4. telegram-desktop 会话/贴纸拦截与媒体放行
      const tgWf = byId.get('builtin.workflow.telegram-desktop') as any
      const tgPolicy = resolveEffectiveFilterPolicy({
        workspaceId: 90003,
        policyVersion: 1,
        systemRules,
        customIncludeRules: tgWf.workspace_config.customIncludeRules,
        customExcludeRules: tgWf.workspace_config.customExcludeRules
      })
      expect(shouldIngressFile('D:/Telegram Desktop/tdata/D877F783D5D3EF8C', false, tgPolicy)).toBe(
        false
      )
      expect(shouldIngressFile('D:/Telegram Desktop/stickers/a.tgs', false, tgPolicy)).toBe(false)
      expect(shouldIngressFile('D:/Telegram Desktop/video_2025-03-10.mp4', false, tgPolicy)).toBe(
        true
      )
      expect(shouldIngressFile('D:/Telegram Desktop/report.pdf', false, tgPolicy)).toBe(true)
    })

    it('DirectoryProfiler 浅层收集 observedEntryNames（<= 128、<= 300ms、捕获 .obsidian 且不深入隐藏目录）', async () => {
      const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'firefly-marker-probe-'))
      try {
        const capcutDir = path.join(tmpRoot, 'JianyingPro Drafts')
        const draftSub = path.join(capcutDir, 'Draft_001')
        const obsidianHidden = path.join(capcutDir, '.obsidian')
        await fs.mkdir(draftSub, { recursive: true })
        await fs.mkdir(obsidianHidden, { recursive: true })
        await fs.writeFile(path.join(draftSub, 'draft_content.json'), '{}')
        await fs.writeFile(path.join(draftSub, 'draft_meta_info.json'), '{}')
        await fs.writeFile(path.join(obsidianHidden, 'secret_inside.md'), '# hidden')

        const profiler = new DirectoryProfiler()
        const start = Date.now()
        const result = await profiler.profileDirectory(capcutDir)
        const elapsedMs = Date.now() - start

        expect(elapsedMs).toBeLessThanOrEqual(300)
        expect(result.stats.directoryPath).toBe(capcutDir)
        expect(Array.isArray(result.stats.observedEntryNames)).toBe(true)
        const observed = result.stats.observedEntryNames ?? []
        expect(observed.length).toBeLessThanOrEqual(128)
        expect(observed).toContain('.obsidian')
        expect(observed).toContain('draft_content.json')
        expect(observed).toContain('draft_meta_info.json')
        // 不递归 .obsidian 内部文件
        expect(observed).not.toContain('secret_inside.md')
        expect(result.stats.countsByExt?.['.md']).toBeUndefined()

        // 同步验证 WeChat Files 临时子树也能返回 directoryPath 与 observedEntryNames 并首推 wechat-files
        const wechatDir = path.join(tmpRoot, 'WeChat Files')
        await fs.mkdir(path.join(wechatDir, 'wxid_demo', 'FileStorage'), { recursive: true })
        await fs.mkdir(path.join(wechatDir, 'wxid_demo', 'Msg'), { recursive: true })
        const wechatResult = await profiler.profileDirectory(wechatDir)
        expect(wechatResult.stats.directoryPath).toBe(wechatDir)
        expect((wechatResult.stats.observedEntryNames ?? []).length).toBeLessThanOrEqual(128)
        const wechatRecs = recommendWorkflowByProfile(wechatResult.stats, OFFICIAL_WORKFLOWS)
        expect(wechatRecs[0].workflowId).toBe('builtin.workflow.wechat-files')
        expect(wechatRecs[0].reasonCode).toBe('directory_marker_match')
      } finally {
        await fs.rm(tmpRoot, { recursive: true, force: true })
      }
    })
  })

  describe('5. Phase 2 Wave 2A（创作与知识库 4 套专项工作流）T1 命中、防误报反例与强排除验证 (Spec §3.3)', () => {
    it('4 类 Wave 2A 专项目录均稳定首推对应工作流（T1 >= 97, reasonCode=directory_marker_match）', () => {
      // 1. ComfyUI / Stable Diffusion AI 绘图产物库（anyOf 与 combo(2) 双通道）
      const comfyRecs = recommendWorkflowByProfile(
        {
          totalFiles: 30,
          countsByExt: { '.png': 20, '.webp': 6, '.json': 4 },
          directoryPath: 'D:\\AIGC\\ComfyUI\\output',
          observedEntryNames: ['ComfyUI_00001_.png', 'flux_workflow.json']
        },
        OFFICIAL_WORKFLOWS
      )
      expect(comfyRecs[0].workflowId).toBe('builtin.workflow.comfyui-sd-aigc')
      expect(comfyRecs[0].tier).toBe('T1')
      expect(comfyRecs[0].score).toBeGreaterThanOrEqual(97)
      expect(comfyRecs[0].reasonCode).toBe('directory_marker_match')

      const comfyComboRecs = recommendWorkflowByProfile(
        {
          totalFiles: 12,
          countsByExt: { '.png': 8, '.json': 4 },
          directoryPath: 'D:\\AI_Art_Workspace',
          observedEntryNames: ['custom_nodes', 'checkpoints', 'loras', 'output']
        },
        OFFICIAL_WORKFLOWS
      )
      expect(comfyComboRecs[0].workflowId).toBe('builtin.workflow.comfyui-sd-aigc')
      expect(comfyComboRecs[0].tier).toBe('T1')
      expect(comfyComboRecs[0].score).toBeGreaterThanOrEqual(97)
      expect(comfyComboRecs[0].reasonCode).toBe('directory_marker_match')

      // 2. Obsidian / Logseq 双链知识库（anyOf 与 combo(2) 双通道）
      const obsidianRecs = recommendWorkflowByProfile(
        {
          totalFiles: 28,
          countsByExt: { '.md': 20, '.png': 5, '.pdf': 3 },
          directoryPath: 'D:\\Knowledge\\SecondBrain',
          observedEntryNames: ['.obsidian', 'Daily', 'Attachments']
        },
        OFFICIAL_WORKFLOWS
      )
      expect(obsidianRecs[0].workflowId).toBe('builtin.workflow.obsidian-logseq-vault')
      expect(obsidianRecs[0].tier).toBe('T1')
      expect(obsidianRecs[0].score).toBeGreaterThanOrEqual(97)
      expect(obsidianRecs[0].reasonCode).toBe('directory_marker_match')

      const logseqComboRecs = recommendWorkflowByProfile(
        {
          totalFiles: 20,
          countsByExt: { '.md': 16, '.png': 4 },
          directoryPath: 'D:\\MyNotes',
          observedEntryNames: ['journals', 'pages', 'assets']
        },
        OFFICIAL_WORKFLOWS
      )
      expect(logseqComboRecs[0].workflowId).toBe('builtin.workflow.obsidian-logseq-vault')
      expect(logseqComboRecs[0].tier).toBe('T1')
      expect(logseqComboRecs[0].score).toBeGreaterThanOrEqual(97)
      expect(logseqComboRecs[0].reasonCode).toBe('directory_marker_match')

      // 3. Zotero / EndNote 学术文献库（anyOf 与 combo(2) 双通道）
      const zoteroRecs = recommendWorkflowByProfile(
        {
          totalFiles: 35,
          countsByExt: { '.pdf': 28, '.md': 4, '.bib': 3 },
          directoryPath: 'D:\\Research\\Zotero',
          observedEntryNames: ['zotero.sqlite', 'storage', 'styles']
        },
        OFFICIAL_WORKFLOWS
      )
      expect(zoteroRecs[0].workflowId).toBe('builtin.workflow.zotero-endnote-library')
      expect(zoteroRecs[0].tier).toBe('T1')
      expect(zoteroRecs[0].score).toBeGreaterThanOrEqual(97)
      expect(zoteroRecs[0].reasonCode).toBe('directory_marker_match')

      const zoteroComboRecs = recommendWorkflowByProfile(
        {
          totalFiles: 24,
          countsByExt: { '.pdf': 20, '.bib': 4 },
          directoryPath: 'D:\\Academic\\Refs',
          observedEntryNames: ['storage', 'translators', 'styles']
        },
        OFFICIAL_WORKFLOWS
      )
      expect(zoteroComboRecs[0].workflowId).toBe('builtin.workflow.zotero-endnote-library')
      expect(zoteroComboRecs[0].tier).toBe('T1')
      expect(zoteroComboRecs[0].score).toBeGreaterThanOrEqual(97)
      expect(zoteroComboRecs[0].reasonCode).toBe('directory_marker_match')

      // 4. 腾讯会议 / Zoom / 飞书会议录制库（anyOf 与 combo(2) 双通道）
      const meetingRecs = recommendWorkflowByProfile(
        {
          totalFiles: 20,
          countsByExt: { '.mp4': 10, '.m4a': 6, '.txt': 4 },
          directoryPath: 'D:\\Documents\\Zoom Recordings\\2026-04-10_Weekly',
          observedEntryNames: ['zoom_0.mp4', 'audio_only.m4a', 'chat.txt']
        },
        OFFICIAL_WORKFLOWS
      )
      expect(meetingRecs[0].workflowId).toBe('builtin.workflow.meeting-recordings-hub')
      expect(meetingRecs[0].tier).toBe('T1')
      expect(meetingRecs[0].score).toBeGreaterThanOrEqual(97)
      expect(meetingRecs[0].reasonCode).toBe('directory_marker_match')

      const meetingComboRecs = recommendWorkflowByProfile(
        {
          totalFiles: 12,
          countsByExt: { '.mp4': 6, '.m4a': 4, '.txt': 2 },
          directoryPath: 'D:\\Work\\2026-04-10_Review',
          observedEntryNames: ['zoom_0.mp4', 'audio_only.m4a']
        },
        OFFICIAL_WORKFLOWS
      )
      expect(meetingComboRecs[0].workflowId).toBe('builtin.workflow.meeting-recordings-hub')
      expect(meetingComboRecs[0].tier).toBe('T1')
      expect(meetingComboRecs[0].score).toBeGreaterThanOrEqual(97)
      expect(meetingComboRecs[0].reasonCode).toBe('directory_marker_match')
    })

    it('防误报反例：Next.js pages/+assets/ 项目与普通 Zoom 镜头目录均不得误触发 directory_marker_match', () => {
      // 反例 1：Next.js 项目含 pages/ 与 assets/ 不得误触发 obsidian-logseq-vault
      const nextjsRecs = recommendWorkflowByProfile(
        {
          totalFiles: 30,
          countsByExt: { '.ts': 10, '.tsx': 10, '.md': 4, '.png': 6 },
          directoryPath: 'D:\\Code\\my-nextjs-app',
          observedEntryNames: ['pages', 'assets', 'public', 'package.json', 'next.config.js']
        },
        OFFICIAL_WORKFLOWS
      )
      expect(nextjsRecs[0]?.workflowId).not.toBe('builtin.workflow.obsidian-logseq-vault')
      expect(nextjsRecs[0]?.reasonCode).not.toBe('directory_marker_match')

      // 反例 2：普通摄影 Zoom 镜头目录（单裸词 Zoom）不得误触发 meeting-recordings-hub
      const zoomLensRecs = recommendWorkflowByProfile(
        {
          totalFiles: 25,
          countsByExt: { '.jpg': 15, '.cr3': 10 },
          directoryPath: 'D:\\Photos\\Zoom\\70-200mm',
          observedEntryNames: ['IMG_001.CR3', 'IMG_002.JPG', 'lens_notes.txt']
        },
        OFFICIAL_WORKFLOWS
      )
      expect(zoomLensRecs[0]?.workflowId).not.toBe('builtin.workflow.meeting-recordings-hub')
      expect(zoomLensRecs[0]?.reasonCode).not.toBe('directory_marker_match')
    })

    it('Wave 2A 4 套模板强排除规则生效、与系统硬黑名单零重复，且 AI 预设参数与插件符合契约', () => {
      const byId = new Map(OFFICIAL_WORKFLOWS.map(w => [w.id, w]))
      const systemRules = DEFAULT_UNIFIED_CONFIG.analysis.IGNORE_RULES
      const systemHardKeys = new Set(
        systemRules
          .filter(r => r.isSystem === true)
          .map(r => `${r.type}:${String(r.value).toLowerCase()}`)
      )

      const wave2aIds = [
        'builtin.workflow.comfyui-sd-aigc',
        'builtin.workflow.obsidian-logseq-vault',
        'builtin.workflow.zotero-endnote-library',
        'builtin.workflow.meeting-recordings-hub'
      ]

      for (const wfId of wave2aIds) {
        const wf = byId.get(wfId)
        expect(wf, `缺少模板 ${wfId}`).toBeDefined()
        const excludeRules = (wf as any).workspace_config?.customExcludeRules ?? []
        for (const rule of excludeRules) {
          const key = `${rule.type}:${String(rule.value).toLowerCase()}`
          expect(systemHardKeys.has(key), `${wfId} 排除规则 ${key} 与系统硬黑名单重复`).toBe(false)
        }
      }

      // 1. comfyui-sd-aigc：拦截模型权重/插件目录，放行成图与工作流 JSON；复用 PHOTO_GALLERY 含 perception_nsfw
      const comfyWf = byId.get('builtin.workflow.comfyui-sd-aigc') as any
      expect(comfyWf.workspace_config.workflowPluginDefaults).toContain('perception_nsfw')
      const comfyPolicy = resolveEffectiveFilterPolicy({
        workspaceId: 90101,
        policyVersion: 1,
        systemRules,
        customIncludeRules: comfyWf.workspace_config.customIncludeRules,
        customExcludeRules: comfyWf.workspace_config.customExcludeRules
      })
      expect(
        shouldIngressFile('D:/ComfyUI/models/checkpoints/sdxl.safetensors', false, comfyPolicy)
      ).toBe(false)
      expect(shouldIngressFile('D:/ComfyUI/loras/anime_v2.ckpt', false, comfyPolicy)).toBe(false)
      expect(shouldIngressFile('D:/ComfyUI/custom_nodes/rgthree/node.py', false, comfyPolicy)).toBe(
        false
      )
      expect(shouldIngressFile('D:/ComfyUI/venv/Lib/site.py', false, comfyPolicy)).toBe(false)
      expect(shouldIngressFile('D:/ComfyUI/output/render_0001.png', false, comfyPolicy)).toBe(true)
      expect(shouldIngressFile('D:/ComfyUI/workflows/flux_api.json', false, comfyPolicy)).toBe(true)

      // 2. obsidian-logseq-vault：拦截 .obsidian/bak/logseq 与 .canvas/.bak/.log，放行 .md/.png/.pdf；含 OCR
      const obsidianWf = byId.get('builtin.workflow.obsidian-logseq-vault') as any
      expect(obsidianWf.workspace_config.baseAIConfig.enableImageOcr).toBe(true)
      const obsidianPolicy = resolveEffectiveFilterPolicy({
        workspaceId: 90102,
        policyVersion: 1,
        systemRules,
        customIncludeRules: obsidianWf.workspace_config.customIncludeRules,
        customExcludeRules: obsidianWf.workspace_config.customExcludeRules
      })
      expect(shouldIngressFile('D:/Vault/.obsidian/workspace.json', false, obsidianPolicy)).toBe(
        false
      )
      expect(shouldIngressFile('D:/Vault/logseq/config.edn', false, obsidianPolicy)).toBe(false)
      expect(shouldIngressFile('D:/Vault/bak/note.md', false, obsidianPolicy)).toBe(false)
      expect(shouldIngressFile('D:/Vault/mindmap.canvas', false, obsidianPolicy)).toBe(false)
      expect(shouldIngressFile('D:/Vault/pages/architecture.md', false, obsidianPolicy)).toBe(true)
      expect(shouldIngressFile('D:/Vault/attachments/diagram.png', false, obsidianPolicy)).toBe(
        true
      )

      // 3. zotero-endnote-library：拦截数据库与样式脚本目录，放行 storage PDF 与阅读笔记
      const zoteroWf = byId.get('builtin.workflow.zotero-endnote-library') as any
      const zoteroPolicy = resolveEffectiveFilterPolicy({
        workspaceId: 90103,
        policyVersion: 1,
        systemRules,
        customIncludeRules: zoteroWf.workspace_config.customIncludeRules,
        customExcludeRules: zoteroWf.workspace_config.customExcludeRules
      })
      expect(shouldIngressFile('D:/Zotero/zotero.sqlite', false, zoteroPolicy)).toBe(false)
      expect(shouldIngressFile('D:/Zotero/styles/apa.csl', false, zoteroPolicy)).toBe(false)
      expect(shouldIngressFile('D:/Zotero/translators/doi.js', false, zoteroPolicy)).toBe(false)
      expect(shouldIngressFile('D:/Zotero/tmp/extract.pdf', false, zoteroPolicy)).toBe(false)
      expect(
        shouldIngressFile('D:/Zotero/storage/ABCD1234/paper_2026.pdf', false, zoteroPolicy)
      ).toBe(true)
      expect(shouldIngressFile('D:/Zotero/notes/reading_notes.md', false, zoteroPolicy)).toBe(true)

      // 4. meeting-recordings-hub：拦截切片/日志/缓存，放行录屏/音频/纪要；含 ASR 且 600s 时长
      const meetingWf = byId.get('builtin.workflow.meeting-recordings-hub') as any
      expect(meetingWf.workspace_config.workflowPluginDefaults).toContain('asr_sensevoice_onnx')
      expect(meetingWf.workspace_config.baseAIConfig.videoAnalyzeDurationSec).toBe(600)
      expect(meetingWf.workspace_config.baseAIConfig.videoAsrDurationSec).toBe(600)
      const meetingPolicy = resolveEffectiveFilterPolicy({
        workspaceId: 90104,
        policyVersion: 1,
        systemRules,
        customIncludeRules: meetingWf.workspace_config.customIncludeRules,
        customExcludeRules: meetingWf.workspace_config.customExcludeRules
      })
      expect(shouldIngressFile('D:/Zoom Recordings/cache/thumb.jpg', false, meetingPolicy)).toBe(
        false
      )
      expect(
        shouldIngressFile('D:/Zoom Recordings/2026-04-10/playback.m3u8', false, meetingPolicy)
      ).toBe(false)
      expect(
        shouldIngressFile('D:/Zoom Recordings/2026-04-10/seg_01.ts', false, meetingPolicy)
      ).toBe(false)
      expect(
        shouldIngressFile('D:/Zoom Recordings/2026-04-10/raw.zoom', false, meetingPolicy)
      ).toBe(false)
      expect(
        shouldIngressFile('D:/Zoom Recordings/2026-04-10/zoom_0.mp4', false, meetingPolicy)
      ).toBe(true)
      expect(
        shouldIngressFile('D:/Zoom Recordings/2026-04-10/audio_only.m4a', false, meetingPolicy)
      ).toBe(true)
      expect(
        shouldIngressFile('D:/Zoom Recordings/2026-04-10/chat.txt', false, meetingPolicy)
      ).toBe(true)
    })
  })

  describe('6. Phase 2 Wave 2B（硬件与下载归档 4 套专项工作流）T1 命中、防误报反例与强排除验证 (Spec §3.3)', () => {
    it('4 类 Wave 2B 专项目录均稳定首推对应工作流（T1 >= 97, reasonCode=directory_marker_match）', () => {
      // 1. DJI / GoPro / Insta360 航拍与运动相机素材库（anyOf 与 combo(2) 双通道）
      const droneRecs = recommendWorkflowByProfile(
        {
          totalFiles: 24,
          countsByExt: { '.mp4': 14, '.jpg': 6, '.dng': 4 },
          directoryPath: 'E:\\DCIM\\100MEDIA',
          observedEntryNames: ['DJI_0001.MP4', 'DJI_0002.DNG', 'DJI_0001.SRT']
        },
        OFFICIAL_WORKFLOWS
      )
      expect(droneRecs[0].workflowId).toBe('builtin.workflow.action-cam-drone-footage')
      expect(droneRecs[0].tier).toBe('T1')
      expect(droneRecs[0].score).toBeGreaterThanOrEqual(97)
      expect(droneRecs[0].reasonCode).toBe('directory_marker_match')

      const droneComboRecs = recommendWorkflowByProfile(
        {
          totalFiles: 18,
          countsByExt: { '.mp4': 10, '.jpg': 8 },
          directoryPath: 'E:\\DJI_Trip_Card',
          observedEntryNames: ['DCIM', 'PANORAMA', 'HYPERLAPSE']
        },
        OFFICIAL_WORKFLOWS
      )
      expect(droneComboRecs[0].workflowId).toBe('builtin.workflow.action-cam-drone-footage')
      expect(droneComboRecs[0].tier).toBe('T1')
      expect(droneComboRecs[0].score).toBeGreaterThanOrEqual(97)
      expect(droneComboRecs[0].reasonCode).toBe('directory_marker_match')

      // 2. iPhone / iOS DCIM 相册导出库（anyOf 与 combo(2) 双通道）
      const iphoneRecs = recommendWorkflowByProfile(
        {
          totalFiles: 40,
          countsByExt: { '.heic': 22, '.mov': 10, '.jpg': 5, '.png': 3 },
          directoryPath: 'D:\\PhoneBackup\\DCIM\\100APPLE',
          observedEntryNames: ['IMG_1001.HEIC', 'IMG_1001.MOV', 'IMG_1002.PNG']
        },
        OFFICIAL_WORKFLOWS
      )
      expect(iphoneRecs[0].workflowId).toBe('builtin.workflow.iphone-dcim-import')
      expect(iphoneRecs[0].tier).toBe('T1')
      expect(iphoneRecs[0].score).toBeGreaterThanOrEqual(97)
      expect(iphoneRecs[0].reasonCode).toBe('directory_marker_match')

      const iphoneComboRecs = recommendWorkflowByProfile(
        {
          totalFiles: 25,
          countsByExt: { '.heic': 15, '.mov': 6, '.jpg': 4 },
          directoryPath: 'D:\\iOS_Export',
          observedEntryNames: ['DCIM', '100CLOUD', 'IMG_001.HEIC']
        },
        OFFICIAL_WORKFLOWS
      )
      expect(iphoneComboRecs[0].workflowId).toBe('builtin.workflow.iphone-dcim-import')
      expect(iphoneComboRecs[0].tier).toBe('T1')
      expect(iphoneComboRecs[0].score).toBeGreaterThanOrEqual(97)
      expect(iphoneComboRecs[0].reasonCode).toBe('directory_marker_match')

      // 3. 网盘与下载器混合文件库（anyOf 与 combo(2) 双通道）
      const cloudRecs = recommendWorkflowByProfile(
        {
          totalFiles: 30,
          countsByExt: { '.zip': 8, '.mp4': 8, '.pdf': 8, '.epub': 6 },
          directoryPath: 'D:\\BaiduNetdiskDownload',
          observedEntryNames: ['课程合集.zip', '电子书.epub', '视频教程.mp4']
        },
        OFFICIAL_WORKFLOWS
      )
      expect(cloudRecs[0].workflowId).toBe('builtin.workflow.cloud-drive-downloads')
      expect(cloudRecs[0].tier).toBe('T1')
      expect(cloudRecs[0].score).toBeGreaterThanOrEqual(97)
      expect(cloudRecs[0].reasonCode).toBe('directory_marker_match')

      const cloudComboRecs = recommendWorkflowByProfile(
        {
          totalFiles: 20,
          countsByExt: { '.zip': 6, '.mp4': 6, '.pdf': 8 },
          directoryPath: 'D:\\NetDisk_Inbox',
          observedEntryNames: ['xltd', 'downloading', 'archive.zip']
        },
        OFFICIAL_WORKFLOWS
      )
      expect(cloudComboRecs[0].workflowId).toBe('builtin.workflow.cloud-drive-downloads')
      expect(cloudComboRecs[0].tier).toBe('T1')
      expect(cloudComboRecs[0].score).toBeGreaterThanOrEqual(97)
      expect(cloudComboRecs[0].reasonCode).toBe('directory_marker_match')

      // 4. NVIDIA / Medal / Outplayed 游戏高光录屏库（anyOf 与 combo(2) 双通道）
      const gameRecs = recommendWorkflowByProfile(
        {
          totalFiles: 22,
          countsByExt: { '.mp4': 16, '.png': 6 },
          directoryPath: 'D:\\Videos\\Overwolf\\Outplayed\\Valorant',
          observedEntryNames: ['Match_01_Ace.mp4', 'Scoreboard.png']
        },
        OFFICIAL_WORKFLOWS
      )
      expect(gameRecs[0].workflowId).toBe('builtin.workflow.game-highlights-clips')
      expect(gameRecs[0].tier).toBe('T1')
      expect(gameRecs[0].score).toBeGreaterThanOrEqual(97)
      expect(gameRecs[0].reasonCode).toBe('directory_marker_match')

      const gameComboRecs = recommendWorkflowByProfile(
        {
          totalFiles: 16,
          countsByExt: { '.mp4': 12, '.png': 4 },
          directoryPath: 'D:\\Gaming\\NVIDIA\\ShadowPlay',
          observedEntryNames: ['Apex_Kill_01.mp4', 'Apex_Win.png']
        },
        OFFICIAL_WORKFLOWS
      )
      expect(gameComboRecs[0].workflowId).toBe('builtin.workflow.game-highlights-clips')
      expect(gameComboRecs[0].tier).toBe('T1')
      expect(gameComboRecs[0].score).toBeGreaterThanOrEqual(97)
      expect(gameComboRecs[0].reasonCode).toBe('directory_marker_match')
    })

    it('防误报反例：普通 DCIM、DCIM/+MISC/ 相机卡、单目录 100cloud/、普通 Downloads、Medal 奖牌目录与 Videos\\Captures\\ 均不得误触发 directory_marker_match', () => {
      // 反例 1：普通 DCIM 目录（单裸词 DCIM）
      const plainDcimRecs = recommendWorkflowByProfile(
        {
          totalFiles: 30,
          countsByExt: { '.jpg': 20, '.cr3': 10 },
          directoryPath: 'E:\\DCIM\\100CANON',
          observedEntryNames: ['IMG_0001.JPG', 'IMG_0001.CR3']
        },
        OFFICIAL_WORKFLOWS
      )
      expect(plainDcimRecs[0]?.workflowId).not.toBe('builtin.workflow.action-cam-drone-footage')
      expect(plainDcimRecs[0]?.workflowId).not.toBe('builtin.workflow.iphone-dcim-import')
      expect(plainDcimRecs[0]?.reasonCode).not.toBe('directory_marker_match')

      // 反例 2：标准 DCF 相机卡（DCIM/ + MISC/）不得被 action-cam-drone-footage 劫持
      const dcfCardRecs = recommendWorkflowByProfile(
        {
          totalFiles: 25,
          countsByExt: { '.jpg': 15, '.arw': 10 },
          directoryPath: 'E:\\SonyCard',
          observedEntryNames: ['DCIM', 'MISC', 'AVF_INFO']
        },
        OFFICIAL_WORKFLOWS
      )
      expect(dcfCardRecs[0]?.workflowId).not.toBe('builtin.workflow.action-cam-drone-footage')
      expect(dcfCardRecs[0]?.workflowId).not.toBe('builtin.workflow.iphone-dcim-import')
      expect(dcfCardRecs[0]?.reasonCode).not.toBe('directory_marker_match')

      // 反例 3：仅含 100cloud/ 单目录无 dcim/apple_photo_import 配对不得误触发 iphone-dcim-import
      const singleCloudDirRecs = recommendWorkflowByProfile(
        {
          totalFiles: 18,
          countsByExt: { '.jpg': 12, '.png': 6 },
          directoryPath: 'D:\\Sync\\100CLOUD',
          observedEntryNames: ['photo_01.jpg', 'photo_02.png']
        },
        OFFICIAL_WORKFLOWS
      )
      expect(singleCloudDirRecs[0]?.workflowId).not.toBe('builtin.workflow.iphone-dcim-import')
      expect(singleCloudDirRecs[0]?.reasonCode).not.toBe('directory_marker_match')

      // 反例 4：普通系统 Downloads 目录不得误触发 cloud-drive-downloads
      const plainDownloadsRecs = recommendWorkflowByProfile(
        {
          totalFiles: 30,
          countsByExt: { '.pdf': 10, '.zip': 8, '.docx': 6, '.png': 6 },
          directoryPath: 'C:\\Users\\Alice\\Downloads',
          observedEntryNames: ['invoice.pdf', 'report.docx', 'archive.zip']
        },
        OFFICIAL_WORKFLOWS
      )
      expect(plainDownloadsRecs[0]?.workflowId).not.toBe('builtin.workflow.cloud-drive-downloads')
      expect(plainDownloadsRecs[0]?.reasonCode).not.toBe('directory_marker_match')

      // 反例 5：奖牌图片 Medal 目录（单裸词 Medal）不得误触发 game-highlights-clips
      const medalPhotosRecs = recommendWorkflowByProfile(
        {
          totalFiles: 20,
          countsByExt: { '.jpg': 14, '.png': 6 },
          directoryPath: 'D:\\Events\\Marathon\\Medal',
          observedEntryNames: ['gold_medal.jpg', 'finisher_medal.png']
        },
        OFFICIAL_WORKFLOWS
      )
      expect(medalPhotosRecs[0]?.workflowId).not.toBe('builtin.workflow.game-highlights-clips')
      expect(medalPhotosRecs[0]?.reasonCode).not.toBe('directory_marker_match')

      // 反例 6：Windows 默认 Videos\Captures\ 目录不得误触发 game-highlights-clips
      const winCapturesRecs = recommendWorkflowByProfile(
        {
          totalFiles: 16,
          countsByExt: { '.mp4': 10, '.png': 6 },
          directoryPath: 'C:\\Users\\Alice\\Videos\\Captures',
          observedEntryNames: ['screen_demo.mp4', 'bug_repro.png']
        },
        OFFICIAL_WORKFLOWS
      )
      expect(winCapturesRecs[0]?.workflowId).not.toBe('builtin.workflow.game-highlights-clips')
      expect(winCapturesRecs[0]?.reasonCode).not.toBe('directory_marker_match')
    })

    it('Wave 2B 4 套模板强排除规则（含 *.td.cfg wildcard）生效、与系统硬黑名单零重复，且 AI 预设与插件符合契约', () => {
      const byId = new Map(OFFICIAL_WORKFLOWS.map(w => [w.id, w]))
      const systemRules = DEFAULT_UNIFIED_CONFIG.analysis.IGNORE_RULES
      const systemHardKeys = new Set(
        systemRules
          .filter(r => r.isSystem === true)
          .map(r => `${r.type}:${String(r.value).toLowerCase()}`)
      )

      const wave2bIds = [
        'builtin.workflow.action-cam-drone-footage',
        'builtin.workflow.iphone-dcim-import',
        'builtin.workflow.cloud-drive-downloads',
        'builtin.workflow.game-highlights-clips'
      ]

      for (const wfId of wave2bIds) {
        const wf = byId.get(wfId)
        expect(wf, `缺少模板 ${wfId}`).toBeDefined()
        const excludeRules = (wf as any).workspace_config?.customExcludeRules ?? []
        for (const rule of excludeRules) {
          const key = `${rule.type}:${String(rule.value).toLowerCase()}`
          expect(systemHardKeys.has(key), `${wfId} 排除规则 ${key} 与系统硬黑名单重复`).toBe(false)
        }
      }

      // 1. action-cam-drone-footage：拦截低清代理与飞控日志，放行主视频与全景照片；VIDEO_CREATOR 含 ASR
      const droneWf = byId.get('builtin.workflow.action-cam-drone-footage') as any
      expect(droneWf.workspace_config.workflowPluginDefaults).toContain('asr_sensevoice_onnx')
      const dronePolicy = resolveEffectiveFilterPolicy({
        workspaceId: 90201,
        policyVersion: 1,
        systemRules,
        customIncludeRules: droneWf.workspace_config.customIncludeRules,
        customExcludeRules: droneWf.workspace_config.customExcludeRules
      })
      expect(shouldIngressFile('E:/DCIM/100MEDIA/DJI_0001.LRF', false, dronePolicy)).toBe(false)
      expect(shouldIngressFile('E:/DCIM/100GOPRO/GL010001.LRV', false, dronePolicy)).toBe(false)
      expect(shouldIngressFile('E:/MISC/LOG/flight.log', false, dronePolicy)).toBe(false)
      expect(shouldIngressFile('E:/THM/thumb.thm', false, dronePolicy)).toBe(false)
      expect(shouldIngressFile('E:/DCIM/100MEDIA/DJI_0001.MP4', false, dronePolicy)).toBe(true)
      expect(shouldIngressFile('E:/DCIM/Camera01/VID_001.insv', false, dronePolicy)).toBe(true)
      expect(shouldIngressFile('E:/DCIM/100MEDIA/DJI_0002.DNG', false, dronePolicy)).toBe(true)

      // 2. iphone-dcim-import：拦截 .AAE/.plist/.MISC/Thumbnails，放行 HEIC/MOV/PNG；保留预设插件并含 object_detection_pro + OCR + ASR
      const iphoneWf = byId.get('builtin.workflow.iphone-dcim-import') as any
      expect(iphoneWf.workspace_config.baseAIConfig.enableImageOcr).toBe(true)
      expect(iphoneWf.workspace_config.workflowPluginDefaults).toContain('face_recognition_tool')
      expect(iphoneWf.workspace_config.workflowPluginDefaults).toContain('perception_nsfw')
      expect(iphoneWf.workspace_config.workflowPluginDefaults).toContain('object_detection_pro')
      expect(iphoneWf.workspace_config.workflowPluginDefaults).toContain('asr_sensevoice_onnx')
      const iphonePolicy = resolveEffectiveFilterPolicy({
        workspaceId: 90202,
        policyVersion: 1,
        systemRules,
        customIncludeRules: iphoneWf.workspace_config.customIncludeRules,
        customExcludeRules: iphoneWf.workspace_config.customExcludeRules
      })
      expect(shouldIngressFile('D:/DCIM/100APPLE/IMG_0001.AAE', false, iphonePolicy)).toBe(false)
      expect(shouldIngressFile('D:/DCIM/.MISC/meta.plist', false, iphonePolicy)).toBe(false)
      expect(shouldIngressFile('D:/DCIM/Thumbnails/t.jpg', false, iphonePolicy)).toBe(false)
      expect(shouldIngressFile('D:/DCIM/100APPLE/IMG_0001.HEIC', false, iphonePolicy)).toBe(true)
      expect(shouldIngressFile('D:/DCIM/100APPLE/IMG_0001.MOV', false, iphonePolicy)).toBe(true)
      expect(shouldIngressFile('D:/DCIM/100APPLE/IMG_0002.PNG', false, iphonePolicy)).toBe(true)

      // 3. cloud-drive-downloads：拦截未完成分片及 *.td.cfg wildcard，不含无效多段后缀 .baiduyun.p.downloading；含 archive_vfs_parser + perception_nsfw + ASR
      const cloudWf = byId.get('builtin.workflow.cloud-drive-downloads') as any
      expect(cloudWf.workspace_config.workflowPluginDefaults).toContain('archive_vfs_parser')
      expect(cloudWf.workspace_config.workflowPluginDefaults).toContain('perception_nsfw')
      expect(cloudWf.workspace_config.workflowPluginDefaults).toContain('asr_sensevoice_onnx')
      const cloudExcludeRules = cloudWf.workspace_config.customExcludeRules as Array<{
        type: string
        value: string
      }>
      expect(
        cloudExcludeRules.some(r => r.type === 'wildcard' && r.value === '*.td.cfg'),
        '*.td.cfg 必须声明为 wildcard 规则'
      ).toBe(true)
      expect(
        cloudExcludeRules.some(r => r.value.toLowerCase() === '.baiduyun.p.downloading'),
        '不得包含无效多段 extension 后缀 .baiduyun.p.downloading'
      ).toBe(false)
      const cloudPolicy = resolveEffectiveFilterPolicy({
        workspaceId: 90203,
        policyVersion: 1,
        systemRules,
        customIncludeRules: cloudWf.workspace_config.customIncludeRules,
        customExcludeRules: cloudWf.workspace_config.customExcludeRules
      })
      expect(shouldIngressFile('D:/ThunderDownload/movie.mp4.td.cfg', false, cloudPolicy)).toBe(
        false
      )
      expect(shouldIngressFile('D:/ThunderDownload/movie.mp4.xltd', false, cloudPolicy)).toBe(false)
      expect(
        shouldIngressFile(
          'D:/BaiduNetdiskDownload/course.zip.baiduyun.p.downloading',
          false,
          cloudPolicy
        )
      ).toBe(false)
      expect(
        shouldIngressFile('D:/BaiduNetdiskDownload/downloading/part1.zip', false, cloudPolicy)
      ).toBe(false)
      expect(shouldIngressFile('D:/BaiduNetdiskDownload/course_pack.zip', false, cloudPolicy)).toBe(
        true
      )
      expect(shouldIngressFile('D:/QuarkDownload/ebook.epub', false, cloudPolicy)).toBe(true)
      expect(shouldIngressFile('D:/Alipan/demo_video.mp4', false, cloudPolicy)).toBe(true)

      // 4. game-highlights-clips：拦截缓存/元数据碎片，放行录屏与截图；VIDEO_CREATOR 含 ASR
      const gameWf = byId.get('builtin.workflow.game-highlights-clips') as any
      expect(gameWf.workspace_config.workflowPluginDefaults).toContain('asr_sensevoice_onnx')
      const gamePolicy = resolveEffectiveFilterPolicy({
        workspaceId: 90204,
        policyVersion: 1,
        systemRules,
        customIncludeRules: gameWf.workspace_config.customIncludeRules,
        customExcludeRules: gameWf.workspace_config.customExcludeRules
      })
      expect(shouldIngressFile('D:/Overwolf/Outplayed/Metadata/clip.json', false, gamePolicy)).toBe(
        false
      )
      expect(shouldIngressFile('D:/Overwolf/Outplayed/Cache/thumb.jpg', false, gamePolicy)).toBe(
        false
      )
      expect(shouldIngressFile('D:/NVIDIA/ShadowPlay/clip.nv-meta', false, gamePolicy)).toBe(false)
      expect(
        shouldIngressFile('D:/Overwolf/Outplayed/Valorant/ace_clip.mp4', false, gamePolicy)
      ).toBe(true)
      expect(
        shouldIngressFile('D:/Overwolf/Outplayed/Valorant/victory.png', false, gamePolicy)
      ).toBe(true)
    })
  })

  describe('Marker 覆盖率/分布护栏与 DirectoryProfiler 自适应下钻回归', () => {
    it('父目录命中网盘 Marker 但当前专题子目录以 .txt 小说为主时，不得被 cloud-drive-downloads 抢占 T1', () => {
      const recs = recommendWorkflowByProfile(
        {
          totalFiles: 212,
          countsByExt: { '.txt': 210, '.jpg': 1, '.downloading': 1 },
          directoryPath: 'D:\\BaiduNetdiskDownload\\科幻小说',
          observedEntryNames: ['TXT--中国科幻银河奖获奖作品139部', '王晋康作品集', '三体.txt'],
          semanticScoresByWorkflowId: { 'builtin.workflow.novel': 0.746 },
          unlockedWorkflowIds: ['builtin.workflow.novel']
        },
        OFFICIAL_WORKFLOWS
      )
      expect(recs.length).toBeGreaterThan(0)
      expect(recs[0].workflowId).toBe('builtin.workflow.novel')
      const cloudRec = recs.find(r => r.workflowId === 'builtin.workflow.cloud-drive-downloads')
      if (cloudRec) {
        expect(cloudRec.reasonCode).not.toBe('directory_marker_match')
        expect(cloudRec.tier).not.toBe('T1')
      }
    })

    it('父目录命中网盘 Marker 且单格式 .epub 占比 99% 时，因 distFit 不足同样不得被 cloud-drive-downloads 抢占 T1', () => {
      const recs = recommendWorkflowByProfile(
        {
          totalFiles: 101,
          countsByExt: { '.epub': 100, '.jpg': 1 },
          directoryPath: 'D:\\BaiduNetdiskDownload\\科幻电子书',
          observedEntryNames: ['银河帝国.epub', '基地.epub'],
          semanticScoresByWorkflowId: { 'builtin.workflow.novel': 0.78 },
          unlockedWorkflowIds: ['builtin.workflow.novel']
        },
        OFFICIAL_WORKFLOWS
      )
      expect(recs.length).toBeGreaterThan(0)
      expect(recs[0].workflowId).toBe('builtin.workflow.novel')
      const cloudRec = recs.find(r => r.workflowId === 'builtin.workflow.cloud-drive-downloads')
      if (cloudRec) {
        expect(cloudRec.reasonCode).not.toBe('directory_marker_match')
        expect(cloudRec.tier).not.toBe('T1')
      }
    })

    it('直接命中网盘根目录且包含典型混合下载文件时，仍稳定命中 cloud-drive-downloads T1', () => {
      const recs = recommendWorkflowByProfile(
        {
          totalFiles: 20,
          countsByExt: { '.zip': 6, '.mp4': 5, '.pdf': 5, '.jpg': 4 },
          directoryPath: 'D:\\BaiduNetdiskDownload',
          observedEntryNames: ['course.zip', 'demo.mp4', 'manual.pdf']
        },
        OFFICIAL_WORKFLOWS
      )
      expect(recs[0].workflowId).toBe('builtin.workflow.cloud-drive-downloads')
      expect(recs[0].tier).toBe('T1')
      expect(recs[0].reasonCode).toBe('directory_marker_match')
    })

    it('DirectoryProfiler 默认 2 层样本不足时自动逐层下钻补采；显式传入 maxDepth 时保持严格截断', async () => {
      const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ff-profiler-adaptive-'))
      try {
        // 深度 0 (tmpRoot) -> 1 (series) -> 2 (year_1999) -> 3 (volume_01) 才放 25 个 .txt 文件
        const deepDir = path.join(tmpRoot, 'series', 'year_1999', 'volume_01')
        await fs.mkdir(deepDir, { recursive: true })
        await Promise.all(
          Array.from({ length: 25 }, (_, i) =>
            fs.writeFile(path.join(deepDir, `chapter_${String(i + 1).padStart(2, '0')}.txt`), 'hi')
          )
        )

        const profiler = new DirectoryProfiler()
        const adaptiveResult = await profiler.profileDirectory(tmpRoot)
        expect(adaptiveResult.stats.totalSampled).toBeGreaterThanOrEqual(20)
        expect(adaptiveResult.stats.countsByExt?.['txt']).toBe(25)

        const strictResult = await profiler.profileDirectory(tmpRoot, { maxDepth: 2 })
        expect(strictResult.stats.totalSampled).toBe(0)
        expect(strictResult.stats.countsByExt?.['txt']).toBeUndefined()
      } finally {
        await fs.rm(tmpRoot, { recursive: true, force: true })
      }
    })

    it('自适应下钻阈值已纳入全局配置中心且默认值为 3000，同时支持显式传入 adaptiveMinSamples 覆盖', async () => {
      expect(DEFAULT_DIRECTORY_PROFILER_ADAPTIVE_THRESHOLD).toBe(3000)
      expect(DEFAULT_UNIFIED_CONFIG.fileProcessing.DIRECTORY_PROFILER_ADAPTIVE_THRESHOLD).toBe(3000)
      expect(CONFIG_METADATA.DIRECTORY_PROFILER_ADAPTIVE_THRESHOLD).toMatchObject({
        category: 'fileProcessing',
        path: 'fileProcessing.DIRECTORY_PROFILER_ADAPTIVE_THRESHOLD',
        dataType: 'number'
      })

      const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ff-profiler-threshold-'))
      try {
        // 第 2 层有 10 个文件，第 3 层有 15 个文件
        const level2Dir = path.join(tmpRoot, 'l1', 'l2')
        const level3Dir = path.join(level2Dir, 'l3')
        await fs.mkdir(level3Dir, { recursive: true })
        await Promise.all([
          ...Array.from({ length: 10 }, (_, i) =>
            fs.writeFile(path.join(level2Dir, `l2_${i}.txt`), 'a')
          ),
          ...Array.from({ length: 15 }, (_, i) =>
            fs.writeFile(path.join(level3Dir, `l3_${i}.txt`), 'b')
          )
        ])

        const profiler = new DirectoryProfiler()
        // 阈值设为 5：前 2 层已有 10 >= 5，不再下钻第 3 层
        const stopAt2 = await profiler.profileDirectory(tmpRoot, { adaptiveMinSamples: 5 })
        expect(stopAt2.stats.countsByExt?.['txt']).toBe(10)

        // 阈值设为 20：前 2 层仅 10 < 20，自动下钻第 3 层拿到全部 25 个文件
        const drillTo3 = await profiler.profileDirectory(tmpRoot, { adaptiveMinSamples: 20 })
        expect(drillTo3.stats.countsByExt?.['txt']).toBe(25)
      } finally {
        await fs.rm(tmpRoot, { recursive: true, force: true })
      }
    })

    it('超时预算已纳入全局配置中心（默认 1500ms），DirectoryProfiler 优先走 Omni 双轨快轨并在异常/未就绪时无缝回退 Node BFS', async () => {
      expect(DEFAULT_DIRECTORY_PROFILER_TIMEOUT_MS).toBe(1500)
      expect(DEFAULT_UNIFIED_CONFIG.fileProcessing.DIRECTORY_PROFILER_TIMEOUT_MS).toBe(1500)
      expect(CONFIG_METADATA.DIRECTORY_PROFILER_TIMEOUT_MS).toMatchObject({
        category: 'fileProcessing',
        path: 'fileProcessing.DIRECTORY_PROFILER_TIMEOUT_MS',
        dataType: 'number'
      })

      const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ff-profiler-omni-'))
      try {
        await fs.writeFile(path.join(tmpRoot, 'fallback_novel.txt'), 'hello')

        let capturedReq: any = null
        const fastTrackProfiler = new DirectoryProfiler({
          omniProfileProvider: async req => {
            capturedReq = req
            return {
              totalSampled: 250,
              countsByExt: { txt: 249, jpg: 1 },
              observedEntryNames: ['三体.txt', '科幻合集'],
              topLevelSubDirNames: ['银河奖合集'],
              sampledFileNames: ['三体.txt', '流浪地球.txt'],
              mediaCandidates: [],
              effectiveDepth: 3,
              durationMs: 6,
              hitTimeBudget: false,
              source: 'everything'
            }
          }
        })
        const fastRes = await fastTrackProfiler.profileDirectory(tmpRoot)
        expect(capturedReq?.adaptiveMinSamples).toBe(3000)
        expect(capturedReq?.timeBudgetMs).toBe(1500)
        expect(fastRes.stats.scanSource).toBe('everything')
        expect(fastRes.stats.totalSampled).toBe(250)
        expect(fastRes.stats.countsByExt?.['txt']).toBe(249)

        // Omni 未就绪（返回 null）时零报错回退本地 Node BFS
        const fallbackProfiler = new DirectoryProfiler({
          omniProfileProvider: async () => null
        })
        const fallbackRes = await fallbackProfiler.profileDirectory(tmpRoot)
        expect(fallbackRes.stats.scanSource).toBe('node_bfs')
        expect(fallbackRes.stats.countsByExt?.['txt']).toBe(1)

        // Omni 返回显式错误（如 timeout）时同样回退本地 Node BFS
        const errorFallbackProfiler = new DirectoryProfiler({
          omniProfileProvider: async () => ({
            totalSampled: 0,
            countsByExt: {},
            observedEntryNames: [],
            topLevelSubDirNames: [],
            sampledFileNames: [],
            mediaCandidates: [],
            effectiveDepth: 2,
            durationMs: 1500,
            hitTimeBudget: true,
            source: 'fast_walk',
            error: 'timeout'
          })
        })
        const errorFallbackRes = await errorFallbackProfiler.profileDirectory(tmpRoot)
        expect(errorFallbackRes.stats.scanSource).toBe('node_bfs')
        expect(errorFallbackRes.stats.countsByExt?.['txt']).toBe(1)

        // Omni 超时且 0 样本（hitTimeBudget: true, totalSampled: 0）时回退本地 Node BFS
        const budgetFallbackProfiler = new DirectoryProfiler({
          omniProfileProvider: async () => ({
            totalSampled: 0,
            countsByExt: {},
            observedEntryNames: [],
            topLevelSubDirNames: [],
            sampledFileNames: [],
            mediaCandidates: [],
            effectiveDepth: 2,
            durationMs: 1500,
            hitTimeBudget: true,
            source: 'fast_walk'
          })
        })
        const budgetFallbackRes = await budgetFallbackProfiler.profileDirectory(tmpRoot)
        expect(budgetFallbackRes.stats.scanSource).toBe('node_bfs')
        expect(budgetFallbackRes.stats.countsByExt?.['txt']).toBe(1)
      } finally {
        await fs.rm(tmpRoot, { recursive: true, force: true })
      }
    })
  })

  describe('全场景跨模态失配专项回归矩阵 (Cross-Scenario Audit)', () => {
    it('[P0-1] Stage B 语义伪解锁不得绕过硬专业独占门禁（图片壁纸与办公文档目录）', () => {
      // 场景 05：纯图片壁纸目录 + Stage B 伪解锁 travelblogger-shoot-studio / ai-generated-content
      const wallpaperRecs = recommendWorkflowByProfile(
        {
          totalFiles: 100,
          countsByExt: { '.jpg': 55, '.png': 30, '.webp': 15 },
          semanticScoresByWorkflowId: {
            'builtin.workflow.travelblogger-shoot-studio': 0.92,
            'builtin.workflow.ai-generated-content': 0.9
          },
          unlockedWorkflowIds: [
            'builtin.workflow.travelblogger-shoot-studio',
            'builtin.workflow.ai-generated-content'
          ]
        },
        OFFICIAL_WORKFLOWS
      )
      for (const blockedId of [
        'builtin.workflow.travelblogger-shoot-studio',
        'builtin.workflow.ai-generated-content'
      ]) {
        const hit = wallpaperRecs.find(r => r.workflowId === blockedId)
        if (hit) {
          expect(hit.score).toBeLessThanOrEqual(70)
        }
        expect(wallpaperRecs[0].workflowId).not.toBe(blockedId)
      }

      // 场景 06：普通办公目录 + Stage B 伪解锁 hr-people-operations / clinical-medical-records
      const officeRecs = recommendWorkflowByProfile(
        {
          totalFiles: 100,
          countsByExt: { '.pdf': 40, '.docx': 35, '.xlsx': 15, '.jpg': 10 },
          semanticScoresByWorkflowId: {
            'builtin.workflow.hr-people-operations': 0.9,
            'builtin.workflow.clinical-medical-records': 0.88
          },
          unlockedWorkflowIds: [
            'builtin.workflow.hr-people-operations',
            'builtin.workflow.clinical-medical-records'
          ]
        },
        OFFICIAL_WORKFLOWS
      )
      for (const blockedId of [
        'builtin.workflow.hr-people-operations',
        'builtin.workflow.clinical-medical-records'
      ]) {
        const hit = officeRecs.find(r => r.workflowId === blockedId)
        if (hit) {
          expect(hit.score).toBeLessThanOrEqual(70)
        }
        expect(officeRecs[0].workflowId).not.toBe(blockedId)
      }
    })

    it('[P0-2] 无 Stage B 时非创意硬专业独占模板不得借主模态逃逸突破 70 分', () => {
      // 场景 08：50% pdf + 50% jpg/png
      const pdfImgRecs = recommendWorkflowByProfile(
        { totalFiles: 100, countsByExt: { '.pdf': 50, '.jpg': 30, '.png': 20 } },
        OFFICIAL_WORKFLOWS
      )
      for (const id of [
        'builtin.workflow.senior-medical-care-pipeline',
        'builtin.workflow.career-jobhunt-portfolio'
      ]) {
        const hit = pdfImgRecs.find(r => r.workflowId === id)
        if (hit) expect(hit.score).toBeLessThanOrEqual(70)
      }

      // 场景 14：70% jpg/png + 15% xlsx + 15% pdf
      const renoRecs = recommendWorkflowByProfile(
        { totalFiles: 100, countsByExt: { '.jpg': 45, '.png': 25, '.xlsx': 15, '.pdf': 15 } },
        OFFICIAL_WORKFLOWS
      )
      const renoHit = renoRecs.find(r => r.workflowId === 'builtin.workflow.renovation-project')
      if (renoHit) expect(renoHit.score).toBeLessThanOrEqual(70)

      // 场景 02：50% mp4 + 50% jpg/png
      const vidImgRecs = recommendWorkflowByProfile(
        { totalFiles: 100, countsByExt: { '.mp4': 50, '.jpg': 30, '.png': 20 } },
        OFFICIAL_WORKFLOWS
      )
      const liveHit = vidImgRecs.find(
        r => r.workflowId === 'builtin.workflow.livestream-creator-ops'
      )
      if (liveHit) expect(liveHit.score).toBeLessThanOrEqual(70)
    })

    it('[P0-3] 12 套 matchMarkers 应用专项模板未命中标记时封顶 64 分，纯 .mp4 短视频由 newmedia-content 登顶', () => {
      // 场景 11：100% .mp4 + L0 短视频信号
      const shortMp4Recs = recommendWorkflowByProfile(
        {
          totalFiles: 60,
          countsByExt: { '.mp4': 60 },
          mediaSizeProfile: makeSizeProfile({
            videoSampleCount: 15,
            videoMedianBytes: 25 * MB,
            smallVideoRatio: 0.9,
            largeVideoRatio: 0
          })
        },
        OFFICIAL_WORKFLOWS
      )
      expect(shortMp4Recs[0].workflowId).toBe('builtin.workflow.newmedia-content')
      expect(shortMp4Recs[0].score).toBeGreaterThan(70)
      for (const markerId of [
        'builtin.workflow.game-highlights-clips',
        'builtin.workflow.action-cam-drone-footage'
      ]) {
        const hit = shortMp4Recs.find(r => r.workflowId === markerId)
        if (hit) expect(hit.score).toBeLessThanOrEqual(64)
      }

      // 场景 09：100% .mp4（无 L0/L1 信号，无游戏/运动相机标记）
      const rawMp4Recs = recommendWorkflowByProfile(
        { totalFiles: 60, countsByExt: { '.mp4': 60 } },
        OFFICIAL_WORKFLOWS
      )
      for (const markerId of [
        'builtin.workflow.game-highlights-clips',
        'builtin.workflow.action-cam-drone-footage'
      ]) {
        expect(rawMp4Recs[0].workflowId).not.toBe(markerId)
        const hit = rawMp4Recs.find(r => r.workflowId === markerId)
        if (hit) expect(hit.score).toBeLessThanOrEqual(64)
      }

      // 场景 17：80% .md + 20% .png（无 Obsidian 标记）
      const mdRecs = recommendWorkflowByProfile(
        { totalFiles: 50, countsByExt: { '.md': 40, '.png': 10 } },
        OFFICIAL_WORKFLOWS
      )
      expect(mdRecs[0].workflowId).not.toBe('builtin.workflow.obsidian-logseq-vault')
      const obsHit = mdRecs.find(r => r.workflowId === 'builtin.workflow.obsidian-logseq-vault')
      if (obsHit) expect(obsHit.score).toBeLessThanOrEqual(64)

      // 场景 07：100% .pdf（无 Zotero 标记）
      const pdfRecs = recommendWorkflowByProfile(
        { totalFiles: 50, countsByExt: { '.pdf': 50 } },
        OFFICIAL_WORKFLOWS
      )
      const zoteroHit = pdfRecs.find(
        r => r.workflowId === 'builtin.workflow.zotero-endnote-library'
      )
      if (zoteroHit) expect(zoteroHit.score).toBeLessThanOrEqual(64)

      // 场景 04：纯图片（无 ComfyUI 标记）
      const imgRecs = recommendWorkflowByProfile(
        { totalFiles: 100, countsByExt: { '.jpg': 50, '.png': 35, '.webp': 15 } },
        OFFICIAL_WORKFLOWS
      )
      const comfyHit = imgRecs.find(r => r.workflowId === 'builtin.workflow.comfyui-sd-aigc')
      if (comfyHit) expect(comfyHit.score).toBeLessThanOrEqual(64)
    })

    it('[P1-4 & P1-6] 视频+海报图+.nfo 混合目录杜绝 T1 低覆盖倒挂与推荐理由跨模态错配', () => {
      // 场景 03：50% 大 .mp4 + 40% .jpg + 10% .nfo
      const cinemaRecs = recommendWorkflowByProfile(
        {
          totalFiles: 100,
          countsByExt: { '.mp4': 50, '.jpg': 40, '.nfo': 10 },
          mediaSizeProfile: makeSizeProfile({
            videoSampleCount: 15,
            videoMedianBytes: 1800 * MB,
            largeVideoRatio: 0.9,
            smallVideoRatio: 0
          })
        },
        OFFICIAL_WORKFLOWS
      )
      expect(cinemaRecs[0].workflowId).toBe('builtin.workflow.movie-cinema')
      expect(cinemaRecs[0].reasonCode).not.toBe('plain_images')

      // 原触发案例画像：30% 大视频 + 38% 图片 + 29% .nfo/.torrent + Stage B 伪解锁 ai-generated-content
      const triggerRecs = recommendWorkflowByProfile(
        {
          totalFiles: 237,
          countsByExt: { '.mp4': 71, '.jpg': 90, '.nfo': 35, '.torrent': 34, '.zip': 4, '.lnk': 3 },
          mediaSizeProfile: makeSizeProfile({
            videoSampleCount: 15,
            videoMedianBytes: 1500 * MB,
            largeVideoRatio: 0.85,
            smallVideoRatio: 0
          }),
          semanticScoresByWorkflowId: {
            'builtin.workflow.ai-generated-content': 0.9
          },
          unlockedWorkflowIds: ['builtin.workflow.ai-generated-content']
        },
        OFFICIAL_WORKFLOWS
      )
      expect(triggerRecs[0].workflowId).toBe('builtin.workflow.movie-cinema')
      expect(triggerRecs[0].reasonCode).not.toBe('plain_images')
      expect(
        triggerRecs.some(
          r => r.workflowId === 'builtin.workflow.ai-generated-content' && r.score > 70
        )
      ).toBe(false)

      // 场景 08：screenshots-screenrecord-vault 零办公文档命中不得显示 office_daily
      const pdfImgRecs = recommendWorkflowByProfile(
        { totalFiles: 100, countsByExt: { '.pdf': 50, '.jpg': 30, '.png': 20 } },
        OFFICIAL_WORKFLOWS
      )
      const shotHit = pdfImgRecs.find(
        r => r.workflowId === 'builtin.workflow.screenshots-screenrecord-vault'
      )
      if (shotHit) expect(shotHit.reasonCode).not.toBe('office_daily')

      // 场景 18：95% .txt + 5% .jpg 不得显示 plain_images
      const txtRecs = recommendWorkflowByProfile(
        { totalFiles: 100, countsByExt: { '.txt': 95, '.jpg': 5 } },
        OFFICIAL_WORKFLOWS
      )
      for (const rec of txtRecs) {
        expect(rec.reasonCode).not.toBe('plain_images')
      }

      // 场景 15：35% .mp4 + 35% .jpg + 30% .mp3 中 newmedia-content 不得显示 general_audio
      const triRecs = recommendWorkflowByProfile(
        { totalFiles: 100, countsByExt: { '.mp4': 35, '.jpg': 35, '.mp3': 30 } },
        OFFICIAL_WORKFLOWS
      )
      const nmHit = triRecs.find(r => r.workflowId === 'builtin.workflow.newmedia-content')
      if (nmHit) expect(nmHit.reasonCode).not.toBe('general_audio')
    })

    it('[P2-7] 纯 .mp3 音乐目录在无 L0/L1 信号时优先推荐 music-audio 而非 podcast-production', () => {
      const mp3Recs = recommendWorkflowByProfile(
        { totalFiles: 50, countsByExt: { '.mp3': 50 } },
        OFFICIAL_WORKFLOWS
      )
      expect(mp3Recs[0].workflowId).toBe('builtin.workflow.music-audio')
    })
  })
})
