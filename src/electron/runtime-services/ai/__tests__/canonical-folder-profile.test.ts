import { describe, expect, it } from 'vitest'
import {
  compileCanonicalFolderProfiles,
  evaluateFolderHardExclusion,
  toDottedExt
} from '../canonical-folder-profile'

describe('Ticket 03 (T2): CanonicalFolderProfile 统一目录画像编译与硬排他收窄', () => {
  it('用例 15: 无手工描述的同名不同父路径目录强制生成含 leafName + parentScope 的非空 o.description', () => {
    const profiles = compileCanonicalFolderProfiles([
      { id: 'f1', path: 'A/Archive', source: 'user_custom' },
      { id: 'f2', path: 'B/Archive', source: 'preset' },
      { id: 'f3', path: 'A/Invoices', source: 'ai_generated' }
    ])

    expect(profiles).toHaveLength(3)
    const p1 = profiles.find(p => p.id === 'f1')!
    const p2 = profiles.find(p => p.id === 'f2')!

    expect(p1.optionDescription.trim().length).toBeGreaterThan(0)
    expect(p2.optionDescription.trim().length).toBeGreaterThan(0)
    expect(p1.optionDescription).toContain('Archive')
    expect(p1.optionDescription).toContain('A')
    expect(p2.optionDescription).toContain('Archive')
    expect(p2.optionDescription).toContain('B')
    // 两个同名叶目录因父路径与兄弟对比不同，生成的 o.description 必须可区分
    expect(p1.optionDescription).not.toBe(p2.optionDescription)
    expect(p1.siblingContrast).toContain('Invoices')
    expect(p1.profileFingerprint).not.toBe(p2.profileFingerprint)
  })

  it('混合意图目录与 isMixedUnit 混合逻辑单元豁免硬排他；.lnk 指向纯文档目录仍触发硬排他', () => {
    const [mixedFolder, pureDocFolder, binaryFolder] = compileCanonicalFolderProfiles([
      { id: 'm1', path: 'Work/Project Alpha', source: 'user_custom' },
      { id: 'd1', path: 'Docs/合同报告', source: 'preset' },
      { id: 'b1', path: 'System/Installers', source: 'preset' }
    ])

    // 混合意图目录：.lnk 与普通图片/文档均不触发硬排他
    expect(mixedFolder.isMixedIntent).toBe(true)
    expect(
      evaluateFolderHardExclusion(mixedFolder, { ext: 'lnk', magikaLabel: 'lnk' }).excluded
    ).toBe(false)
    expect(
      evaluateFolderHardExclusion(mixedFolder, { ext: '.jpg', fileGroup: 'image' }).excluded
    ).toBe(false)

    // 纯文档目录：.lnk 启动器触发硬排他；但若是 isMixedUnit 混合单元则豁免硬排他
    expect(pureDocFolder.isMixedIntent).toBe(false)
    expect(
      evaluateFolderHardExclusion(pureDocFolder, { ext: 'lnk', magikaLabel: 'lnk' }).excluded
    ).toBe(true)
    expect(
      evaluateFolderHardExclusion(pureDocFolder, {
        ext: 'lnk',
        magikaLabel: 'lnk',
        isMixedUnit: true
      }).excluded
    ).toBe(false)

    // 系统/安装包专项目录：拒绝普通纯文档，放行 .exe
    expect(binaryFolder.isSystemOrBinaryDedicated).toBe(true)
    expect(
      evaluateFolderHardExclusion(binaryFolder, { ext: '.pdf', fileGroup: 'document' }).excluded
    ).toBe(true)
    expect(
      evaluateFolderHardExclusion(binaryFolder, { ext: '.exe', fileGroup: 'executable' }).excluded
    ).toBe(false)
  })

  it('动态聚类目录净化 leafName 并清洗右塔特殊控制 token', () => {
    const [dyn] = compileCanonicalFolderProfiles([
      {
        id: 'dyn1',
        path: 'Auto/摄影作品 <|endoftext|>',
        source: 'dynamic_cluster',
        description: '精选 <|im_end|> 相册',
        exemplars: ['IMG_001 <|fim_suffix|>.jpg']
      }
    ])

    expect(dyn.optionDescription).not.toContain('<|endoftext|>')
    expect(dyn.optionDescription).not.toContain('<|im_end|>')
    expect(dyn.exemplars[0]).not.toContain('<|fim_suffix|>')
    expect(toDottedExt('PDF')).toBe('.pdf')
    expect(toDottedExt('.jpg')).toBe('.jpg')
  })
})
