import React, { useEffect, useState } from 'react'
import { t } from '@app/languages'
import { MaterialIcon, cn } from '../../lib/utils'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card'
import { getEditionPolicy } from '../../../shared/edition/index'

interface NoWorkspaceDirectoryMessageProps {
  onAddWorkspaceDirectory: (type: 'SPEEDY' | 'PRIVATE') => Promise<void>
}

export const NoWorkspaceDirectoryMessage: React.FC<NoWorkspaceDirectoryMessageProps> = ({
  onAddWorkspaceDirectory
}) => {
  const [licenseType, setLicenseType] = useState<string | null>(null)

  useEffect(() => {
    const fetchLicenseStatus = async () => {
      if (window.electronAPI?.license?.getStatus) {
        const result = await window.electronAPI.license.getStatus()
        setLicenseType(result.type || null)
      }
    }
    fetchLicenseStatus()
  }, [])

  const isEnterprise = licenseType === 'ENTERPRISE'
  const editionPolicy = getEditionPolicy()

  if (!editionPolicy.hasCapability('multi_workspace')) {
    return (
      <div className="flex flex-col items-center justify-center h-full w-full bg-background px-6 py-10 overflow-y-auto">
        <div className="max-w-lg w-full flex flex-col items-center text-center">
          <div className="mb-6 flex h-16 w-16 items-center justify-center rounded-2xl bg-gradient-to-br from-primary/15 to-primary/5 text-primary ring-1 ring-primary/20 shadow-sm">
            <MaterialIcon icon="folder_open" className="text-3xl" />
          </div>

          <h2 className="text-2xl md:text-3xl font-bold tracking-tight mb-3 text-foreground">
            {t('选择要检索的本地文件夹')}
          </h2>
          <p className="text-sm md:text-base text-muted-foreground leading-relaxed mb-8">
            {t('本地 AI 语义分析，无需上传云端，选择文件夹后即可开始检索')}
          </p>

          <button
            type="button"
            data-testid="no-workspace-select-dir-btn"
            onClick={() => onAddWorkspaceDirectory('PRIVATE')}
            className="group relative inline-flex items-center justify-center gap-3 px-8 py-4 rounded-2xl bg-gradient-to-r from-primary via-primary to-primary/90 text-primary-foreground font-semibold text-base shadow-lg shadow-primary/25 hover:shadow-xl hover:shadow-primary/35 hover:-translate-y-0.5 active:translate-y-0 active:scale-[0.99] transition-all duration-200 cursor-pointer ring-1 ring-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2"
          >
            <MaterialIcon
              icon="create_new_folder"
              className="text-xl transition-transform duration-200 group-hover:scale-110"
            />
            <span>{t('选择文件夹')}</span>
            <MaterialIcon
              icon="arrow_forward"
              className="text-lg opacity-85 transition-transform duration-200 group-hover:translate-x-1"
            />
          </button>

          <div className="mt-6 inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-muted/70 border border-border/60 text-xs text-muted-foreground">
            <MaterialIcon
              icon="verified_user"
              className="text-sm text-emerald-600 dark:text-emerald-400"
            />
            <span>{t('数据仅保留在本地设备，离线可用')}</span>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="flex flex-col items-center justify-center h-full w-full bg-background px-6 py-8 overflow-y-auto">
      <div className="max-w-2xl text-center mb-8">
        <h2 className="text-2xl md:text-3xl font-bold tracking-tight mb-3 text-foreground">
          {t('请选择您要整理的文件夹（工作目录）')}
        </h2>
        <p className="text-sm md:text-base text-muted-foreground leading-relaxed">
          {t('文件需经过AI分析才能分类，过多会比较耗时，工作模式决定了分析结果是否缓存到服务器')}
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6 max-w-4xl w-full items-stretch">
        {/* 极速目录 */}
        <Card
          data-testid="no-workspace-speedy-card"
          className={cn(
            'relative flex flex-col justify-between transition-all duration-200 border-2 border-border/60 group',
            isEnterprise
              ? 'opacity-30 cursor-not-allowed grayscale'
              : 'hover:border-primary/60 hover:shadow-lg hover:shadow-primary/5 hover:-translate-y-0.5 cursor-pointer'
          )}
          onClick={() => !isEnterprise && onAddWorkspaceDirectory('SPEEDY')}
          title={isEnterprise ? t('企业版暂不支持极速目录') : undefined}
        >
          <CardHeader className="pb-3 space-y-3">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <div className="p-2.5 rounded-xl bg-primary/10 text-primary dark:bg-primary/20 dark:text-primary group-hover:scale-105 transition-transform shrink-0">
                  <MaterialIcon icon="rocket_launch" className="text-2xl" />
                </div>
                <div className="min-w-0">
                  <CardTitle className="text-xl font-bold tracking-tight">
                    {t('极速目录')}
                  </CardTitle>
                  <CardDescription className="text-sm font-medium text-foreground/80 mt-0.5">
                    {t('互助共享，秒级完成')}
                  </CardDescription>
                </div>
              </div>
              {!isEnterprise && (
                <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold bg-primary/10 text-primary border border-primary/20 shrink-0">
                  {t('推荐')}
                </span>
              )}
            </div>
            {/* 核心安全与匿名特性亮点条 */}
            <div className="inline-flex items-center gap-1.5 self-start px-2.5 py-1 rounded-md bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border border-emerald-500/20 text-xs font-medium">
              <MaterialIcon icon="verified_user" className="text-sm shrink-0" />
              <span>{t('无 IP，全匿名')}</span>
            </div>
          </CardHeader>
          <CardContent className="flex-1 flex flex-col justify-between gap-4 pt-1">
            <div className="text-muted-foreground text-sm leading-relaxed">
              {t('如果你待分析的文件是他人分析过的，可使用服务器脱敏缓存，')}
              <span className="inline-flex items-center gap-1 relative group/tooltip">
                <span className="font-medium text-foreground underline decoration-dotted underline-offset-4">
                  {t('大幅提升处理速度')}
                </span>
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="cursor-help text-muted-foreground hover:text-foreground transition-colors"
                >
                  <circle cx="12" cy="12" r="10" />
                  <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
                  <path d="M12 17h.01" />
                </svg>
                {/* Tooltip 内容 */}
                <div className="absolute left-full top-0 ml-2 hidden group-hover/tooltip:block z-50 w-80 max-w-[80vw] p-4 bg-popover dark:bg-popover text-popover-foreground dark:text-popover-foreground text-xs rounded-md shadow-lg border border-border dark:border-border animate-in fade-in-0 zoom-in-95">
                  <div className="space-y-3">
                    <div className="flex items-center gap-2 font-semibold text-sm">
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        width="16"
                        height="16"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        className="text-primary"
                      >
                        <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10" />
                        <path d="m9 12 2 2 4-4" />
                      </svg>
                      {t('云端共享原理说明')}
                    </div>
                    <p className="leading-relaxed">
                      <strong className="text-foreground">
                        {editionPolicy.hasCapability('organize')
                          ? t('萤核智能文件夹')
                          : t('萤核千寻')}
                      </strong>
                      {t('始终将隐私保护作为核心设计原则，坚持')}
                      <strong className="text-foreground">{t('数据本地优先')}</strong>
                      {t(
                        '，切实保障用户隐私安全，其核心技术原理与行业常见的哈希（Hash）机制逻辑一致。'
                      )}
                    </p>
                    <div className="space-y-2">
                      <p className="leading-relaxed">
                        <strong className="text-foreground">{t('简单来说')}</strong>
                        {t(
                          '，系统会通过加密算法为每个文件生成唯一的特征标识（长度 16-128 字符），相当于文件的专属 ID。'
                        )}
                      </p>
                      <ul className="list-disc list-inside space-y-1.5 ml-1">
                        <li>
                          {t('生成这一 ID 的')}
                          <strong className="text-foreground">{t('唯一前提')}</strong>
                          {t(
                            '，是用户本地持有该文件并完成算法计算，应用不会向任何第三方泄露该文件 ID。仅凭借此 ID，才可向服务器请求对应 ID 的分析数据，无其他获取途径。'
                          )}
                        </li>
                        <li>
                          {t('即便在')}
                          <strong className="text-foreground">{t('极端假设下')}</strong>
                          {t(
                            '（服务器被突破），第三方仅能获取文件分析数据与对应 ID，且不同平台的 ID 算法完全独立，与百度网盘等平台的文件 ID 无任何关联，无法跨平台匹配原文件。'
                          )}
                        </li>
                        <li>
                          {t('同时，')}
                          <strong className="text-foreground">{t('服务器仅存储分析类数据')}</strong>
                          {t(
                            '：包括智能文件名、标签、内容摘要、评分及理由、元数据等，也就是大家在右侧属性面板可见的内容，绝不会上传、存储文件本体。'
                          )}
                        </li>
                      </ul>
                    </div>
                  </div>
                </div>
              </span>
              。
            </div>
            <div className="mt-auto text-xs sm:text-sm bg-muted/60 border border-border/50 p-3.5 rounded-lg leading-relaxed">
              <span className="font-semibold text-foreground block mb-1">{t('适用场景：')}</span>
              <span className="text-muted-foreground">
                {t('下载目录、网络资源、电子书、漫画、音乐等公共文件。')}
              </span>
            </div>
          </CardContent>
        </Card>

        {/* 私有目录 */}
        <Card
          data-testid="no-workspace-private-card"
          className="relative flex flex-col justify-between hover:border-violet-500/50 dark:hover:border-violet-400/50 hover:shadow-lg hover:shadow-violet-500/5 hover:-translate-y-0.5 transition-all duration-200 cursor-pointer border-2 border-border/60 group"
          onClick={() => onAddWorkspaceDirectory('PRIVATE')}
        >
          <CardHeader className="pb-3 space-y-3">
            <div className="flex items-center gap-3">
              <div className="p-2.5 rounded-xl bg-violet-500/10 text-violet-600 dark:bg-violet-500/20 dark:text-violet-400 group-hover:scale-105 transition-transform shrink-0">
                <MaterialIcon icon="lock" className="text-2xl" />
              </div>
              <div className="min-w-0">
                <CardTitle className="text-xl font-bold tracking-tight">{t('私有目录')}</CardTitle>
                <CardDescription className="text-sm font-medium text-foreground/80 mt-0.5">
                  {t('本地分析，数据不出端')}
                </CardDescription>
              </div>
            </div>
            {/* 核心隐私安全与开源可审计亮点条 */}
            <div className="inline-flex items-center gap-1.5 self-start px-2.5 py-1 rounded-md bg-violet-500/10 text-violet-700 dark:text-violet-300 border border-violet-500/20 text-xs font-medium">
              <span>{t('100% 零上传，代码开源可审计')}</span>
            </div>
          </CardHeader>
          <CardContent className="flex-1 flex flex-col justify-between gap-4 pt-1">
            <p className="text-muted-foreground text-sm leading-relaxed">
              {t(
                '你的分析结果仅保存在本地，不缓存服务器，守护数据主权。但无法享受服务器缓存带来的提速效果。'
              )}
            </p>
            <div className="mt-auto text-xs sm:text-sm bg-muted/60 border border-border/50 p-3.5 rounded-lg leading-relaxed">
              <span className="font-semibold text-foreground block mb-1">{t('适用场景：')}</span>
              <span className="text-muted-foreground">
                {t('个人原创作品、照片、财务报表、隐私文档。')}
              </span>
            </div>
          </CardContent>
        </Card>
      </div>
      <p className="mt-8 text-xs text-muted-foreground/80 text-center">
        {t('注：所有数据都是脱敏的，无IP，全匿名')}
      </p>
    </div>
  )
}
