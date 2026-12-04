import { t } from '@app/languages'

/**
 * 主题配色方案配置
 * 设计理念：经典蓝作为核心，搭配典雅、沉稳的辅助配色
 *
 * 亮/暗层次对齐原则（与暗色模式「深底 → 亮表面 → 更亮内嵌块」四级台阶对称）：
 * --background 浅灰底 < --card/--popover 纯白表面，--muted/--secondary 为次级内嵌面，
 * --accent 为交互悬停面，--border/--input 为最深的描边层；浮层另由 elevation 阴影托起。
 * 亮色各层之间必须保持可感知的明度差，严禁再出现「背景/卡片/浮层同为纯白」导致的层次坍塌。
 */

export type ColorScheme = 'blue' | 'purple' | 'green' | 'orange' | 'rose' | 'slate'

export interface ThemeColors {
  name: string
  label: string
  cssVars: {
    light: Record<string, string>
    dark: Record<string, string>
  }
}

/**
 * 配色方案定义
 * 使用 HSL 格式，与 Tailwind 和 shadcn 保持一致
 * 注意：此处仅存储 HSL 通道值（如 "210 79% 28%"）
 */
export const colorSchemes: () => Record<ColorScheme, ThemeColors> = () => {
  return {
    // 海洋蓝 (Ocean Blue) - 默认科技感
    blue: {
      name: 'blue',
      label: t('海洋蓝'),
      cssVars: {
        light: {
          background: '214 30% 95%',
          foreground: '217 12% 15%',
          card: '0 0% 100%',
          'card-foreground': '222 47% 11%',
          popover: '0 0% 100%',
          'popover-foreground': '222 47% 11%',
          primary: '217 91% 60%',
          'primary-foreground': '210 40% 98%',
          secondary: '214 26% 91%',
          'secondary-foreground': '222 47% 11%',
          muted: '214 26% 93%',
          'muted-foreground': '217 14% 40%',
          accent: '214 28% 89%',
          'accent-foreground': '217 12% 15%',
          destructive: '0 84% 60%',
          'destructive-foreground': '210 40% 98%',
          border: '214 22% 86%',
          input: '214 22% 86%',
          ring: '217 91% 60%'
        },
        dark: {
          background: '220 35% 8%',
          foreground: '217 20% 96%',
          card: '220 32% 13%',
          'card-foreground': '210 40% 98%',
          popover: '220 32% 13%',
          'popover-foreground': '210 40% 98%',
          primary: '195 85% 48%',
          'primary-foreground': '220 50% 10%',
          secondary: '215 30% 18%',
          'secondary-foreground': '210 40% 98%',
          muted: '215 28% 17%',
          'muted-foreground': '217 18% 70%',
          accent: '217 25% 19%',
          'accent-foreground': '217 30% 96%',
          destructive: '0 63% 31%',
          'destructive-foreground': '210 40% 98%',
          border: '215 28% 22%',
          input: '215 28% 22%',
          ring: '195 85% 48%'
        }
      }
    },
    // 极光紫 (Aurora Purple) - Linear 风格
    purple: {
      name: 'purple',
      label: t('极光紫'),
      cssVars: {
        light: {
          background: '252 22% 95%',
          foreground: '252 5% 15%',
          card: '0 0% 100%',
          'card-foreground': '252 5% 15%',
          popover: '0 0% 100%',
          'popover-foreground': '252 5% 15%',
          primary: '258 90% 66%',
          'primary-foreground': '0 0% 100%',
          secondary: '252 18% 91%',
          'secondary-foreground': '252 5% 15%',
          muted: '252 18% 93%',
          'muted-foreground': '252 6% 40%',
          accent: '252 20% 89%',
          'accent-foreground': '252 5% 15%',
          destructive: '0 84% 60%',
          'destructive-foreground': '0 0% 100%',
          border: '252 16% 86%',
          input: '252 16% 86%',
          ring: '258 90% 66%'
        },
        dark: {
          background: '252 24% 8%',
          foreground: '252 20% 96%',
          card: '252 22% 13%',
          'card-foreground': '252 20% 96%',
          popover: '252 22% 13%',
          'popover-foreground': '252 20% 96%',
          primary: '258 90% 66%',
          'primary-foreground': '220 50% 10%',
          secondary: '252 20% 18%',
          'secondary-foreground': '252 20% 96%',
          muted: '252 18% 17%',
          'muted-foreground': '252 12% 70%',
          accent: '252 20% 19%',
          'accent-foreground': '252 20% 96%',
          destructive: '0 62.8% 30.6%',
          'destructive-foreground': '252 20% 96%',
          border: '252 20% 22%',
          input: '252 20% 22%',
          ring: '258 90% 66%'
        }
      }
    },
    // 薄荷绿 (Mint Green) - Stripe 风格
    green: {
      name: 'green',
      label: t('薄荷绿'),
      cssVars: {
        light: {
          background: '160 16% 95%',
          foreground: '160 5% 15%',
          card: '0 0% 100%',
          'card-foreground': '160 5% 15%',
          popover: '0 0% 100%',
          'popover-foreground': '160 5% 15%',
          primary: '160 84% 39%',
          'primary-foreground': '0 0% 100%',
          secondary: '160 16% 91%',
          'secondary-foreground': '160 5% 15%',
          muted: '160 16% 93%',
          'muted-foreground': '160 6% 40%',
          accent: '160 18% 89%',
          'accent-foreground': '160 5% 15%',
          destructive: '0 84% 60%',
          'destructive-foreground': '0 0% 100%',
          border: '160 14% 86%',
          input: '160 14% 86%',
          ring: '160 84% 39%'
        },
        dark: {
          background: '160 18% 8%',
          foreground: '160 20% 96%',
          card: '160 16% 13%',
          'card-foreground': '160 20% 96%',
          popover: '160 16% 13%',
          'popover-foreground': '160 20% 96%',
          primary: '160 84% 45%',
          'primary-foreground': '160 20% 5%',
          secondary: '160 16% 18%',
          'secondary-foreground': '160 20% 96%',
          muted: '160 16% 17%',
          'muted-foreground': '160 12% 70%',
          accent: '160 18% 19%',
          'accent-foreground': '160 20% 96%',
          destructive: '0 62.8% 30.6%',
          'destructive-foreground': '160 20% 96%',
          border: '160 16% 22%',
          input: '160 16% 22%',
          ring: '160 84% 45%'
        }
      }
    },
    // 琥珀金 (Amber Gold) - 暖调质感
    orange: {
      name: 'orange',
      label: t('琥珀金'),
      cssVars: {
        light: {
          background: '35 24% 95%',
          foreground: '35 5% 15%',
          card: '0 0% 100%',
          'card-foreground': '35 5% 15%',
          popover: '0 0% 100%',
          'popover-foreground': '35 5% 15%',
          primary: '35 90% 50%',
          'primary-foreground': '0 0% 100%',
          secondary: '35 20% 91%',
          'secondary-foreground': '35 5% 15%',
          muted: '35 20% 93%',
          'muted-foreground': '35 6% 40%',
          accent: '35 22% 89%',
          'accent-foreground': '35 5% 15%',
          destructive: '0 84% 60%',
          'destructive-foreground': '0 0% 100%',
          border: '35 18% 86%',
          input: '35 18% 86%',
          ring: '35 90% 50%'
        },
        dark: {
          background: '35 22% 8%',
          foreground: '35 20% 96%',
          card: '35 20% 13%',
          'card-foreground': '35 20% 96%',
          popover: '35 20% 13%',
          'popover-foreground': '35 20% 96%',
          primary: '35 90% 55%',
          'primary-foreground': '220 50% 10%',
          secondary: '35 18% 18%',
          'secondary-foreground': '35 20% 96%',
          muted: '35 18% 17%',
          'muted-foreground': '35 12% 70%',
          accent: '35 18% 19%',
          'accent-foreground': '35 20% 96%',
          destructive: '0 62.8% 30.6%',
          'destructive-foreground': '35 20% 96%',
          border: '35 18% 22%',
          input: '35 18% 22%',
          ring: '35 90% 55%'
        }
      }
    },
    // 珊瑚红 (Coral Rose) - 典雅高光
    rose: {
      name: 'rose',
      label: t('珊瑚红'),
      cssVars: {
        light: {
          background: '350 24% 95%',
          foreground: '350 5% 15%',
          card: '0 0% 100%',
          'card-foreground': '350 5% 15%',
          popover: '0 0% 100%',
          'popover-foreground': '350 5% 15%',
          primary: '350 84% 55%',
          'primary-foreground': '0 0% 100%',
          secondary: '350 20% 91%',
          'secondary-foreground': '350 5% 15%',
          muted: '350 20% 93%',
          'muted-foreground': '350 6% 40%',
          accent: '350 22% 89%',
          'accent-foreground': '350 5% 15%',
          destructive: '0 84% 60%',
          'destructive-foreground': '0 0% 100%',
          border: '350 18% 86%',
          input: '350 18% 86%',
          ring: '350 84% 55%'
        },
        dark: {
          background: '350 22% 8%',
          foreground: '350 20% 96%',
          card: '350 20% 13%',
          'card-foreground': '350 20% 96%',
          popover: '350 20% 13%',
          'popover-foreground': '350 20% 96%',
          primary: '350 84% 65%',
          'primary-foreground': '350 30% 5%',
          secondary: '350 18% 18%',
          'secondary-foreground': '350 20% 96%',
          muted: '350 18% 17%',
          'muted-foreground': '350 12% 70%',
          accent: '350 18% 19%',
          'accent-foreground': '350 20% 96%',
          destructive: '0 62.8% 30.6%',
          'destructive-foreground': '350 20% 96%',
          border: '350 18% 22%',
          input: '350 18% 22%',
          ring: '350 84% 65%'
        }
      }
    },
    // 极客灰 (Geek Zinc) - 纯粹无界感 (Vercel Style)
    slate: {
      name: 'slate',
      label: t('极客灰'),
      cssVars: {
        light: {
          background: '240 6% 95%',
          foreground: '240 5% 15%',
          card: '0 0% 100%',
          'card-foreground': '240 10% 3.9%',
          popover: '0 0% 100%',
          'popover-foreground': '240 10% 3.9%',
          primary: '240 5.9% 10%',
          'primary-foreground': '0 0% 98%',
          secondary: '240 5% 91%',
          'secondary-foreground': '240 5.9% 10%',
          muted: '240 5% 93%',
          'muted-foreground': '240 5% 40%',
          accent: '240 6% 89%',
          'accent-foreground': '240 5% 15%',
          destructive: '0 84.2% 60.2%',
          'destructive-foreground': '0 0% 98%',
          border: '240 6% 86%',
          input: '240 6% 86%',
          ring: '240 5.9% 10%'
        },
        dark: {
          background: '240 8% 8%',
          foreground: '0 0% 96%',
          card: '240 7% 13%',
          'card-foreground': '0 0% 98%',
          popover: '240 7% 13%',
          'popover-foreground': '0 0% 98%',
          primary: '0 0% 98%',
          'primary-foreground': '240 5.9% 10%',
          secondary: '240 5% 18%',
          'secondary-foreground': '0 0% 98%',
          muted: '240 5% 17%',
          'muted-foreground': '240 6% 70%',
          accent: '240 6% 19%',
          'accent-foreground': '0 0% 98%',
          destructive: '0 62.8% 30.6%',
          'destructive-foreground': '0 0% 98%',
          border: '240 5% 22%',
          input: '240 5% 22%',
          ring: '240 4.9% 83.9%'
        }
      }
    }
  }
}

/**
 * 应用配色方案到 DOM
 * 将裸露的 HSL 通道值包装为完整的 hsl() 颜色，以支持 Tailwind CSS v4 的 color-mix()
 */
export function applyColorScheme(scheme: ColorScheme, isDark: boolean) {
  const root = document.documentElement
  const config = colorSchemes()[scheme]
  if (!config) return

  const colors = config.cssVars[isDark ? 'dark' : 'light']

  Object.entries(colors).forEach(([key, value]) => {
    // 将裸露的 HSL 通道值包装为完整的 hsl() 函数
    // 例如：'215 28% 17%' -> 'hsl(215 28% 17%)'
    const hslValue = `hsl(${value})`
    root.style.setProperty(`--${key}`, hslValue)
  })
}

/**
 * 获取所有可用的配色方案
 */
export function getAvailableColorSchemes(): Array<{ value: ColorScheme; label: string }> {
  return Object.values(colorSchemes()).map(scheme => ({
    value: scheme.name as ColorScheme,
    label: scheme.label
  }))
}
