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
    it('LOCAL_WORKFLOW_SOURCE 全部 91 套模板的 extensionWeights 权重和均满足 |sum - 1.0| <= 0.001', () => {
      expect(OFFICIAL_WORKFLOWS.length).toBe(91)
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
      expect(shouldIngressFile('D:/JianyingPro Drafts/p1/draft_content.json', false, capcutPolicy)).toBe(false)
      expect(shouldIngressFile('D:/JianyingPro Drafts/p1/Resources/audioAlg/foo.bin', false, capcutPolicy)).toBe(false)
      expect(shouldIngressFile('D:/JianyingPro Drafts/p1/matting/mask.png', false, capcutPolicy)).toBe(false)
      expect(shouldIngressFile('D:/JianyingPro Drafts/p1/template.tmp', false, capcutPolicy)).toBe(false)
      expect(shouldIngressFile('D:/JianyingPro Drafts/p1/exports/final.mp4', false, capcutPolicy)).toBe(true)
      expect(shouldIngressFile('D:/JianyingPro Drafts/p1/audio/voice.wav', false, capcutPolicy)).toBe(true)
      expect(shouldIngressFile('D:/JianyingPro Drafts/p1/cover/thumb.jpg', false, capcutPolicy)).toBe(true)
      expect(shouldIngressFile('D:/JianyingPro Drafts/p1/sub/zh.srt', false, capcutPolicy)).toBe(true)

      // 3. wechat-files 缓存拦截与文档放行
      const wechatWf = byId.get('builtin.workflow.wechat-files') as any
      const wechatPolicy = resolveEffectiveFilterPolicy({
        workspaceId: 90002,
        policyVersion: 1,
        systemRules,
        customIncludeRules: wechatWf.workspace_config.customIncludeRules,
        customExcludeRules: wechatWf.workspace_config.customExcludeRules
      })
      expect(shouldIngressFile('D:/WeChat Files/wxid/Msg/MicroMsg.db', false, wechatPolicy)).toBe(false)
      expect(shouldIngressFile('D:/WeChat Files/wxid/FileStorage/Image/2025-03/abc.dat', false, wechatPolicy)).toBe(false)
      expect(shouldIngressFile('D:/WeChat Files/wxid/FileStorage/Thumb/t.jpg', false, wechatPolicy)).toBe(false)
      expect(shouldIngressFile('D:/WeChat Files/wxid/Applet/pkg.mp4', false, wechatPolicy)).toBe(false)
      expect(shouldIngressFile('D:/WeChat Files/wxid/FileStorage/File/2025-03/合同.pdf', false, wechatPolicy)).toBe(true)

      // 4. telegram-desktop 会话/贴纸拦截与媒体放行
      const tgWf = byId.get('builtin.workflow.telegram-desktop') as any
      const tgPolicy = resolveEffectiveFilterPolicy({
        workspaceId: 90003,
        policyVersion: 1,
        systemRules,
        customIncludeRules: tgWf.workspace_config.customIncludeRules,
        customExcludeRules: tgWf.workspace_config.customExcludeRules
      })
      expect(shouldIngressFile('D:/Telegram Desktop/tdata/D877F783D5D3EF8C', false, tgPolicy)).toBe(false)
      expect(shouldIngressFile('D:/Telegram Desktop/stickers/a.tgs', false, tgPolicy)).toBe(false)
      expect(shouldIngressFile('D:/Telegram Desktop/video_2025-03-10.mp4', false, tgPolicy)).toBe(true)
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
})
