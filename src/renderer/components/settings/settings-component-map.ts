import React, { lazy } from 'react'
import { InterfaceSettings } from './interface-settings'
import { StorageEnergySettings } from './storage-energy-settings'
import { AIEngineConfigSettings } from './ai-engine-config-settings'
import { TTSSettings } from './tts-settings'
import { M5TTSSettings } from './m5-tts-settings'
import { AnalysisIgnoreRulesSettings } from './analysis-ignore-rules-settings'
import { ExternalApiSettingsTab } from './external-api-settings'
import { UnitRecognitionSettings } from './unit-recognition-settings'
import { GenericPluginSettingsPanel } from './GenericPluginSettingsPanel'
import { usePluginCenterStore } from '../../stores/plugin-center-store'

// 工作区作用域 Tab 采用编译期静态字面量 React.lazy 导出：
// 1. 保持 SETTINGS_COMPONENT_MAP 静态白名单注册表防 XSS 契约与全键定义不变；
// 2. 避免 SystemSettingsDialog 静态引用本映射表时与 WorkspaceSettingsDialog 产生跨弹窗共享 Chunk 耦合；
// 3. 消费方若通过 SETTINGS_COMPONENT_MAP 渲染以下工作区键，必须外层包裹 <Suspense>。
const LazyBasicAIEngineTab = lazy(() =>
  import('./workspace/BasicAIEngineTab').then(m => ({ default: m.BasicAIEngineTab }))
)
const LazyContentExtractionTab = lazy(() =>
  import('./workspace/ContentExtractionTab').then(m => ({ default: m.ContentExtractionTab }))
)
const LazyWorkspaceAdmissionRulesTab = lazy(() =>
  import('./workspace/WorkspaceAdmissionRulesTab').then(m => ({
    default: m.WorkspaceAdmissionRulesTab
  }))
)
const LazyWorkspaceMaintenanceTab = lazy(() =>
  import('./workspace/WorkspaceMaintenanceTab').then(m => ({ default: m.WorkspaceMaintenanceTab }))
)
const LazyWorkspacePendingBackfillTab = lazy(() =>
  import('./workspace/WorkspacePendingBackfillTab').then(m => ({
    default: m.WorkspacePendingBackfillTab
  }))
)
const LazyAdvancedAIPromptsSettings = lazy(() =>
  import('./advanced-ai-prompts-settings').then(m => ({
    default: m.AdvancedAIPromptsSettings
  }))
)

/**
 * TTS 统一自适应动态分派容器
 * 依据当前激活的插件自适应渲染 M5-TTS (无克隆) 或 Moss-TTS (有克隆)
 */
export const TTSDynamicContainerSettings: React.FC = () => {
  const modules = usePluginCenterStore(s => s.modules)
  const activeTts = modules.find(
    m =>
      (m.capability_slot === 'voice_tts' || m.id === 'tts_moss_onnx' || m.id === 'tts_m5_onnx') &&
      m.install_state === 'active'
  )
  if (!activeTts) {
    return null
  }
  if (activeTts.id === 'tts_m5_onnx') {
    return React.createElement(M5TTSSettings)
  }
  return React.createElement(TTSSettings)
}

/**
 * 静态白名单组件映射表 (SETTINGS_COMPONENT_MAP)
 * 严格杜绝从插件外部或动态代码加载组件，防范 XSS 注入风险 (Ticket 05 / Spec §5.2)
 */
export const SETTINGS_COMPONENT_MAP: Record<string, React.ComponentType<any>> = {
  interface: InterfaceSettings,
  storage_energy: StorageEnergySettings,
  ai_engine_config: AIEngineConfigSettings,
  tts: TTSDynamicContainerSettings,
  tts_moss: TTSSettings,
  tts_m5: M5TTSSettings,
  analysis_ignore_rules: AnalysisIgnoreRulesSettings,
  unit_recognition: UnitRecognitionSettings,
  external_api: ExternalApiSettingsTab,
  basic_ai_engine: LazyBasicAIEngineTab,
  content_extraction: LazyContentExtractionTab,
  workspace_admission_rules: LazyWorkspaceAdmissionRulesTab,
  workspace_maintenance: LazyWorkspaceMaintenanceTab,
  pending_backfill: LazyWorkspacePendingBackfillTab,
  advanced_ai_prompts: LazyAdvancedAIPromptsSettings,
  generic_plugin_settings: GenericPluginSettingsPanel
}
