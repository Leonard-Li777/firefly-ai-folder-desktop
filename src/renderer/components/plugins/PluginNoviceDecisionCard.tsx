/**
 * 插件中心小白四维决策透视卡片 (PluginNoviceDecisionCard) — Ticket 07 / Spec §7.3
 *
 * - 官方包词条通过静态映射表内联 t('...') 字面量（严禁向 t() 传入变量或 manifest 字段）。
 * - 第三方插件仅显示 id/version + 宿主固定通用文案。
 * - 全部用户可见文案通过零工程黑话正则 FORBIDDEN_JARGON_RE 校验。
 */
import React from 'react'
import { t } from '@app/languages'

/** 零工程黑话校验正则（严禁在面向用户的插件卡片文案中出现） */
export const FORBIDDEN_JARGON_RE =
  /\b(ONNX|CLIP|OCR|ASR|VLM|WASM|WebGL|WebGPU|gemma_unified|classic_light|LibreOffice|utilityProcess|sandbox-iframe|IPC|pHash|BLAKE3|CAS|SQLite|DICOM|HIPAA)\b/i

export interface NoviceDecisionCopy {
  readonly hardwareFit: string
  readonly coreBenefit: string
  readonly timeCost: string
  readonly resourceImpact: string
}

/**
 * 静态四维文案解析（严禁把变量传给 t()）
 */
export function resolveNoviceCardCopy(
  pluginId: string,
  isOfficialCertified: boolean
): NoviceDecisionCopy {
  if (isOfficialCertified && pluginId === 'pack-pro-design') {
    return {
      hardwareFit: t('普通办公电脑即可流畅运行，无需独立显卡'),
      coreBenefit: t('让专业设计稿、相机原片、工程图纸与三维素材像普通图片一样直接看图和搜到'),
      timeCost: t('首次扫描稍慢几秒，之后打开即看无需等待'),
      resourceImpact: t('安装包小于 100 MB，仅在查看对应文件时按需占用少量内存')
    }
  }

  return {
    hardwareFit: t('兼容当前系统环境，按需运行'),
    coreBenefit: t('由外部扩展提供额外文件查看与整理能力'),
    timeCost: t('打开对应文件时按需加载'),
    resourceImpact: t('在隔离环境中运行，停用后自动释放资源')
  }
}

export interface PluginNoviceDecisionCardProps {
  pluginId: string
  version: string
  isOfficialCertified: boolean
}

export const PluginNoviceDecisionCard: React.FC<PluginNoviceDecisionCardProps> = ({
  pluginId,
  version,
  isOfficialCertified
}) => {
  const copy = resolveNoviceCardCopy(pluginId, isOfficialCertified)

  return (
    <div
      className="rounded-lg border bg-muted/30 p-3 text-xs space-y-1.5"
      data-testid="plugin-novice-decision-card"
      data-plugin-id={pluginId}
    >
      {!isOfficialCertified && (
        <div className="font-mono text-[11px] text-muted-foreground">
          {pluginId} · v{version}
        </div>
      )}
      <div>
        <span className="font-medium">{t('硬件适配：')}</span>
        <span>{copy.hardwareFit}</span>
      </div>
      <div>
        <span className="font-medium">{t('核心收益：')}</span>
        <span>{copy.coreBenefit}</span>
      </div>
      <div>
        <span className="font-medium">{t('耗时预期：')}</span>
        <span>{copy.timeCost}</span>
      </div>
      <div>
        <span className="font-medium">{t('资源影响：')}</span>
        <span>{copy.resourceImpact}</span>
      </div>
    </div>
  )
}
