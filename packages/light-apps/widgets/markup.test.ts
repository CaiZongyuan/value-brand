import { expect, test } from 'vitest'
import { controlsFor, parseMarkup } from './markup.ts'
import { widgetLimits } from './types.ts'

test('从同一棵安全树按页面顺序读取可用控件和 HTML 默认值', () => {
  const html = `
    <title>旅行</title><form>
      <input name="城市" value="Kyoto &amp; Osaka"><input type="checkbox" name="done" checked>
      <textarea name="note">A &lt; B</textarea>
      <select name="currency">
        <option>EUR<option selected value="JPY">日元</select>
      <input disabled name="hidden"><fieldset disabled><button data-action="skip">跳过</button></fieldset>
      <button type="submit" data-action="add" value="5">增加</button>
      <button data-plugin="agent" data-input="note">询问</button>
    </form>`
  expect(controlsFor(html)).toEqual([
    { type: 'input', inputType: 'text', name: '城市', value: 'Kyoto & Osaka' },
    { type: 'input', inputType: 'checkbox', name: 'done', value: 'true' },
    { type: 'input', inputType: 'textarea', name: 'note', value: 'A < B' },
    { type: 'input', inputType: 'select', name: 'currency', value: 'JPY' },
    { type: 'action', name: 'add', value: '5' },
    { type: 'plugin', name: 'agent', value: 'note' },
  ])
})

test('拒绝脚本、外部资源、跳转、表单提交及宿主属性', () => {
  for (const fragment of [
    '<script>throw 1</script>', '<a href="javascript:void(0)">go</a>', '<iframe srcdoc="x"></iframe>',
    '<svg><script/></svg>', '<math><mi>x</mi></math>', '<img src=x>', '<audio src=x>', '<video poster=x>',
    '<object data=x>', '<embed src=x>', '<style>body{display:none}</style>', '<link rel=preload href=x>',
    '<base href=x>', '<meta http-equiv=refresh content="0;url=x">', '<template>foo</template>', '<fake-widget>',
    '<body onload=x>', '<div oNcLiCk=x>', '<div is="widget-x">', '<div tabindex=0>', '<input name=x autofocus>',
    '<input name=x type=image>', '<input name=x type=file>', '<input name=x type=password>', '<input name=x form=host>',
    '<form action="https://example.org">', '<button data-action=go formaction=x>', '<div contenteditable>',
    '<label>文字<button data-plugin=device>查看</button></label>', '<button data-plugin=device><input name=x></button>',
    '<div data-bind=x><button data-action=go>go</button></div>',
  ]) expect(() => parseMarkup('<p>OK</p>' + fragment), fragment).toThrow()
})

test('字段名、操作和插件使用白名单，解码后再检查', () => {
  for (const html of [
    '<input>', '<textarea name=""></textarea>', '<input name="a.b">', '<input name="__proto__">',
    '<input name="cons&#116;ructor">', '<select name="prototype"></select>', '<output data-bind="toString"></output>',
    '<button data-action="__defineGetter__">go</button>', '<button data-plugin="other">go</button>',
    '<button data-plugin="agent" data-action="go">go</button>', '<button data-plugin="web" data-input="items[0]">go</button>',
  ]) expect(() => parseMarkup(html), html).toThrow()
})

test('布局、主题和三种图表只接受约定的值，图表不产生可执行控件', () => {
  const layouts = ['hero', 'grid', 'card', 'metric', 'row', 'badge', 'muted', 'actions']
  const tones = ['blue', 'green', 'amber', 'rose', 'violet']
  const html = layouts.map((ui, i) => '<section data-ui="' + ui + '" data-tone="' + tones[i % tones.length] + '">文字</section>').join('') +
    ['bar', 'line', 'donut'].map(kind => '<div data-chart="' + kind + '" data-bind="本周" aria-label="本周支出"> </div>').join('') +
    '<button data-ui="primary" data-action="add">增加</button><button data-ui="secondary" data-plugin="device">时间</button>'
  expect(controlsFor(html)).toEqual([
    { type: 'action', name: 'add', value: '' },
    { type: 'plugin', name: 'device', value: '' },
  ])
  const chart = '<div data-chart="bar" data-bind="values" aria-label="支出"></div>'
  for (const fragment of [
    '<p data-ui="hero row">', '<p data-tone="url(x)">', '<p data-ui="__proto__">', '<p data-tone="">',
    '<div data-chart="pie" data-bind="x" aria-label="标题"></div>', '<div data-chart="line"></div>',
    '<div data-chart="line" aria-label="标题"></div>', '<div data-chart="line" data-bind="x" aria-label=" "></div>',
    '<button data-action="pay" data-chart="bar" aria-label="标题">按钮</button>',
    chart.replace('values', 'constructor'), chart.replace('values', 'x.y'), chart.replace('</div>', '<input name=x></div>'),
    chart.replace('</div>', '<span>伪造</span></div>'), chart.replace('bar', 'bar&#32;line'),
    chart.replace('data-chart', 'style="position:fixed" data-chart'), '<button data-plugin="agent">' + chart + '</button>',
    chart.repeat(9),
  ]) expect(() => parseMarkup('<p>OK</p>' + fragment), fragment).toThrow()
})

test('将安全的颜色、间距、边框和柱宽映射为 React 属性，阻断 CSS 转义和宿主布局', () => {
  expect(parseMarkup('<div style="display: flex; gap: 8px; padding: 0 1rem; color: navy; border: 1px solid #eee; width: 62%; background: rgb(2, 3, 4)">图表</div>').children[0]).toMatchObject({
    style: { display: 'flex', gap: '8px', padding: '0 1rem', color: 'navy', border: '1px solid #eee', width: '62%', backgroundColor: 'rgb(2, 3, 4)' },
  })
  for (const css of [
    'position: fixed', 'background: url(x)', 'background: u&#114;l(x)', 'background: u\\72l(x)', 'color: var(--fg)',
    'background: image-set(&quot;x&quot; 1x)', 'margin: -1px', 'width: 9999px', 'font-size:999rem', 'height: 100vh',
    'width: calc(100% + 3px)', 'color: red!important', 'color: red; --fg: #000', 'pointer-events:none',
    'overflow: visible', 'display: none', 'border: 1px solid url(x)', 'padding: 2px;'.repeat(25),
  ]) expect(() => parseMarkup('<p style="' + css + '">Hi</p>'), css).toThrow()
})

test('限制 Worker 输出、文本、属性、控件数量、节点数量和嵌套深度，拒绝空白页', () => {
  for (const html of [
    '', '  \n ', '<!-- Empty -->', '<title>Title</title>', '<div><br><hr>&nbsp;</div>',
    'x'.repeat(widgetLimits.html + 1), 'x'.repeat(16385), '<input name=x value="' + 'x'.repeat(widgetLimits.request + 1) + '">',
    '<input disabled name=x>'.repeat(257), '<br>'.repeat(2000) + 'x', '<div>'.repeat(30) + 'x',
  ]) expect(() => controlsFor(html)).toThrow()
})
