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
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import type {
  DirectoryMediaHeaderProfile,
  DirectoryMediaSizeProfile,
  DirectoryProfileStats
} from '@firefly/types'
import { computeMetadataDelta, recommendWorkflowByProfile } from '@firefly/shared'
import { LOCAL_WORKFLOW_SOURCE } from '../../../config/local-workflow-source'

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
    it('LOCAL_WORKFLOW_SOURCE 全部 87 套模板的 extensionWeights 权重和均满足 |sum - 1.0| <= 0.001', () => {
      expect(OFFICIAL_WORKFLOWS.length).toBe(87)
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
    })
  })
})
