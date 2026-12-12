import { describe, expect, it } from 'vitest'
import {
  cssLogicalRtlPlugin,
  transformCssToLogical
} from '../../../../scripts/vite-plugin-css-logical-rtl.mjs'

describe('vite-plugin-css-logical-rtl', () => {
  it('将物理方向属性原地转换为标准 CSS 逻辑属性', () => {
    const input = [
      '@layer utilities{',
      '.ml-2{margin-left:calc(var(--spacing)*2)}',
      '.mr-3{margin-right:calc(var(--spacing)*3)}',
      '.pl-4{padding-left:1rem}',
      '.pr-2{padding-right:.5rem}',
      '.left-2{left:.5rem}',
      '.right-0{right:0}',
      '.border-l-2{border-left-style:solid;border-left-width:2px;border-left-color:red}',
      '.rounded-l-md{border-top-left-radius:6px;border-bottom-left-radius:6px}',
      '.rounded-r-md{border-top-right-radius:6px;border-bottom-right-radius:6px}',
      '.text-left{text-align:left}',
      '.text-right{text-align:right !important}',
      '.float-left{float:left;clear:right}',
      '}'
    ].join('')

    const output = transformCssToLogical(input)

    expect(output).toContain('.ml-2{margin-inline-start:calc(var(--spacing)*2)}')
    expect(output).toContain('.mr-3{margin-inline-end:calc(var(--spacing)*3)}')
    expect(output).toContain('.pl-4{padding-inline-start:1rem}')
    expect(output).toContain('.pr-2{padding-inline-end:.5rem}')
    expect(output).toContain('.left-2{inset-inline-start:.5rem}')
    expect(output).toContain('.right-0{inset-inline-end:0}')
    expect(output).toContain(
      '.border-l-2{border-inline-start-style:solid;border-inline-start-width:2px;border-inline-start-color:red}'
    )
    expect(output).toContain(
      '.rounded-l-md{border-start-start-radius:6px;border-end-start-radius:6px}'
    )
    expect(output).toContain(
      '.rounded-r-md{border-start-end-radius:6px;border-end-end-radius:6px}'
    )
    expect(output).toContain('.text-left{text-align:start}')
    expect(output).toContain('.text-right{text-align:end !important}')
    expect(output).toContain('.float-left{float:inline-start;clear:inline-end}')
  })

  it('豁免 left/right 居中表达式（50% 与 Tailwind v4 dev calc(1/2 * 100%)）', () => {
    const input =
      '.left-1\\/2{left:50%}.dev-left{left:calc(1/2 * 100%)}.dev-sp{left:calc(1 / 2 * 100%)}.calc-off{left:calc(50% + 4px)}.right-1\\/2{right: 50% !important}.left-4{left:1rem}'
    const output = transformCssToLogical(input)

    expect(output).toContain('.left-1\\/2{left:50%}')
    expect(output).toContain('.dev-left{left:calc(1/2 * 100%)}')
    expect(output).toContain('.dev-sp{left:calc(1 / 2 * 100%)}')
    expect(output).toContain('.calc-off{left:calc(50% + 4px)}')
    expect(output).toContain('.right-1\\/2{right: 50% !important}')
    expect(output).toContain('.left-4{inset-inline-start:1rem}')
  })

  it('正确跳过引号外的反斜杠转义选择器（如 .before\\:content-\\[\\\'\\\'\\]），不破坏后续解析', () => {
    const input =
      ".before\\:content-\\[\\'\\'\\]:before{content:'';margin-left:4px}.after\\:content-\\[\\\"*\\\"\\]{padding-left:6px}.next{margin-right:8px;content:\"margin-left: 1px\"}"
    const output = transformCssToLogical(input)

    expect(output).toContain(".before\\:content-\\[\\'\\'\\]:before{content:'';margin-inline-start:4px}")
    expect(output).toContain('.after\\:content-\\[\\"*\\"\\]{padding-inline-start:6px}')
    expect(output).toContain('.next{margin-inline-end:8px;content:"margin-left: 1px"}')
  })

  it('豁免 @keyframes / @-webkit-keyframes 内部物理坐标声明', () => {
    const input =
      '@keyframes slide{from{left:0;margin-left:0}to{left:100%;margin-left:10px}}@-webkit-keyframes w{from{right:0}} .a{left:4px}'
    const output = transformCssToLogical(input)

    expect(output).toContain('@keyframes slide{from{left:0;margin-left:0}to{left:100%;margin-left:10px}}')
    expect(output).toContain('@-webkit-keyframes w{from{right:0}}')
    expect(output).toContain('.a{inset-inline-start:4px}')
  })

  it('支持 /* rtl:ignore */ 与生产安全注释 /*! rtl:ignore */ 豁免单条声明或整个规则块', () => {
    const input =
      '.a{/* rtl:ignore */margin-left:8px;/*! rtl:ignore */padding-right:6px;padding-left:4px}/*! rtl:ignore */.b{left:12px;text-align:left}'
    const output = transformCssToLogical(input)

    expect(output).toContain(
      '/* rtl:ignore */margin-left:8px;/*! rtl:ignore */padding-right:6px;padding-inline-start:4px'
    )
    expect(output).toContain('/*! rtl:ignore */.b{left:12px;text-align:left}')
  })

  it('跳过 CSS 自定义属性与非 CSS / raw / url 文件', () => {
    const css = ':root{--left:10px;--margin-left:4px}.x{content:"margin-left: 1px";margin-left:4px}'
    const out = transformCssToLogical(css)
    expect(out).toContain('--left:10px;--margin-left:4px')
    expect(out).toContain('content:"margin-left: 1px";margin-inline-start:4px')

    const plugin = cssLogicalRtlPlugin()
    expect(plugin.transform('.a{margin-left:4px}', '/src/app.tsx')).toBeNull()
    expect(plugin.transform('.a{margin-left:4px}', '/src/index.css?raw')).toBeNull()
    expect(plugin.transform('.a{margin-left:4px}', '/src/index.css?url')).toBeNull()
    expect(plugin.transform('.a{color:red}', '/src/index.css')).toBeNull()
    expect(plugin.transform('.a{margin-left:4px}', '/src/index.css')).toEqual({
      code: '.a{margin-inline-start:4px}',
      map: null
    })
  })
})
