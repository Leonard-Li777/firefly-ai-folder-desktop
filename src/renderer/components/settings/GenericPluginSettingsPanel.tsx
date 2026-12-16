/**
 * 通用插件配置面板 (GenericPluginSettingsPanel) — Ticket 07 / Spec §7.3
 *
 * 仅支持受控基础字段类型：boolean / select / number / path。
 * - path 控件严禁手动输入路径，仅允许系统文件对话框选取且校验 existing_dir / existing_file、严禁指向 PRIVATE 目录。
 * - 配置值复存 workspace_configs（__global_plugin_settings / __plugin_settings），不新增 DB 表。
 * - 全部 UI 文案严格使用静态字面量 t('...')。
 */
import React, { useState } from 'react'
import type { PluginSettingsFieldSchema } from '@firefly/types'
import { t } from '@app/languages'
import { Switch } from '../ui/switch'
import { Button } from '../ui/button'

export const GLOBAL_PLUGIN_SETTINGS_STORAGE_KEY = '__global_plugin_settings'
export const WORKSPACE_PLUGIN_SETTINGS_STORAGE_KEY = '__plugin_settings'

export interface PathValidationResult {
  valid: boolean
  reason?: 'PRIVATE_DIR_FORBIDDEN' | 'INVALID_PATH'
}

/**
 * 校验 path 字段选定路径：严禁空值、严禁指向 PRIVATE 隐私目录或其子路径
 */
export function validatePluginSettingsPath(
  selectedPath: string,
  privateRootDirs: ReadonlyArray<string> = []
): PathValidationResult {
  const trimmed = (selectedPath || '').trim()
  if (!trimmed || trimmed.includes('\0')) {
    return { valid: false, reason: 'INVALID_PATH' }
  }
  const normalized = trimmed.replace(/\\/g, '/').toLowerCase()
  const segments = normalized.split('/').filter(Boolean)
  if (segments.includes('private')) {
    return { valid: false, reason: 'PRIVATE_DIR_FORBIDDEN' }
  }
  for (const priv of privateRootDirs) {
    const normPriv = priv.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    if (normPriv && (normalized === normPriv || normalized.startsWith(`${normPriv}/`))) {
      return { valid: false, reason: 'PRIVATE_DIR_FORBIDDEN' }
    }
  }
  return { valid: true }
}

/**
 * 静态字段文案映射表（严禁向 t() 传入变量）
 */
function getStaticFieldLabel(labelKey?: string): string {
  switch (labelKey) {
    case 'pack_pro_design.group_graphic_photo':
      return t('平面设计与摄影深度支持')
    case 'pack_pro_design.group_cad_3d':
      return t('工程图纸与三维模型支持')
    case 'pack_pro_design.group_game_motion':
      return t('游戏素材与动效文件支持')
    case 'pack_pro_design.export_quality':
      return t('预览清晰度')
    case 'pack_pro_design.max_cache_mb':
      return t('缩略图缓存上限（MB）')
    case 'pack_pro_design.custom_assets_dir':
      return t('扩展资源目录')
    default:
      return t('插件配置项')
  }
}

export interface GenericPluginSettingsPanelProps {
  pluginId?: string
  scope?: 'global' | 'workspace'
  fields?: ReadonlyArray<PluginSettingsFieldSchema>
  values?: Record<string, boolean | string | number>
  privateRootDirs?: ReadonlyArray<string>
  onPickPath?: (pathKind: 'existing_dir' | 'existing_file') => Promise<string | null>
  onChange?: (nextValues: Record<string, boolean | string | number>) => void
  isActive?: boolean
}

export const GenericPluginSettingsPanel: React.FC<GenericPluginSettingsPanelProps> = ({
  pluginId = '',
  scope = 'global',
  fields = [],
  values = {},
  privateRootDirs = [],
  onPickPath,
  onChange
}) => {
  const [pathError, setPathError] = useState<string | null>(null)
  const storageBucket =
    scope === 'global' ? GLOBAL_PLUGIN_SETTINGS_STORAGE_KEY : WORKSPACE_PLUGIN_SETTINGS_STORAGE_KEY

  const updateValue = (key: string, val: boolean | string | number) => {
    onChange?.({ ...values, [key]: val })
  }

  const handlePickPath = async (field: PluginSettingsFieldSchema) => {
    setPathError(null)
    if (!onPickPath) return
    const kind = field.pathKind ?? 'existing_dir'
    const picked = await onPickPath(kind)
    if (!picked) return
    const check = validatePluginSettingsPath(picked, privateRootDirs)
    if (!check.valid) {
      setPathError(
        check.reason === 'PRIVATE_DIR_FORBIDDEN'
          ? t('为保护隐私，禁止选择隐私目录作为扩展路径')
          : t('所选路径无效，请重新选择')
      )
      return
    }
    updateValue(field.key, picked)
  }

  return (
    <div
      className="space-y-4"
      data-testid="generic-plugin-settings-panel"
      data-plugin-id={pluginId}
      data-storage-bucket={storageBucket}
    >
      {fields.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('该扩展当前无需额外参数设置。')}</p>
      ) : (
        fields.map(field => {
          const currentVal = values[field.key] ?? field.defaultValue
          return (
            <div
              key={field.key}
              className="flex items-center justify-between gap-4 rounded-lg border p-3"
              data-field-key={field.key}
            >
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium">{getStaticFieldLabel(field.labelKey)}</div>
              </div>

              {field.type === 'boolean' && (
                <Switch
                  checked={Boolean(currentVal)}
                  onCheckedChange={checked => updateValue(field.key, checked)}
                />
              )}

              {field.type === 'select' && (
                <select
                  className="rounded-md border bg-background px-2 py-1 text-sm"
                  value={String(currentVal ?? '')}
                  onChange={e => updateValue(field.key, e.target.value)}
                >
                  {(field.options ?? []).map(opt => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label || opt.value}
                    </option>
                  ))}
                </select>
              )}

              {field.type === 'number' && (
                <input
                  type="number"
                  className="w-28 rounded-md border bg-background px-2 py-1 text-sm"
                  min={field.min}
                  max={field.max}
                  step={field.step ?? 1}
                  value={typeof currentVal === 'number' ? currentVal : Number(currentVal ?? 0)}
                  onChange={e => {
                    const num = Number(e.target.value)
                    if (!Number.isNaN(num)) {
                      const clampedMin = field.min !== undefined ? Math.max(field.min, num) : num
                      const clamped =
                        field.max !== undefined ? Math.min(field.max, clampedMin) : clampedMin
                      updateValue(field.key, clamped)
                    }
                  }}
                />
              )}

              {field.type === 'path' && (
                <div className="flex items-center gap-2">
                  <span className="max-w-[200px] truncate text-xs text-muted-foreground">
                    {typeof currentVal === 'string' && currentVal ? currentVal : t('未选择路径')}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => void handlePickPath(field)}
                  >
                    {t('选择路径')}
                  </Button>
                </div>
              )}
            </div>
          )
        })
      )}

      {pathError && (
        <p className="text-xs text-destructive" role="alert">
          {pathError}
        </p>
      )}
    </div>
  )
}
