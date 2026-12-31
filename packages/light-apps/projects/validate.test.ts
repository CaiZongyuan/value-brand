import { expect, test } from 'vitest'
import { projectLimits, type Project } from './contract.ts'
import { parseProject } from './validate.ts'

const project: Project = {
  format: 1, kind: 'react', title: '出行分账', entry: 'src/App.tsx',
  files: { 'src/App.tsx': 'export default () => null', 'functions/total.js': 'export default () => 1' },
  dependencies: { '@scope/ui': '1.2.3-beta.1+build.2', 'lodash-es': '4.17.21' },
  functions: { total: 'functions/total.js' },
  tests: [
    { action: 'fill', selector: '#name', value: '' }, { action: 'click', selector: 'button' },
    { action: 'expectText', selector: 'output', value: '1' },
  ],
}

test('校验各类入口，解析后与原工程互相独立', () => {
  const copy = parseProject(project)
  expect(copy).toEqual(project)
  copy.files[project.entry] = '改写'
  expect(copy.files).not.toEqual(project.files)
  for (const [kind, entry] of [['web', '预览/index.html'], ['react', 'App.jsx'], ['plugin', 'plugin.js']]) {
    const input = { ...project, kind, entry, files: { ...project.files, [entry]: 'ok' } }
    expect(parseProject(input)).toEqual(input)
  }
})

test('拒绝格式、入口、函数表和测试步骤不合约的工程', () => {
  for (const patch of [
    { format: 2 }, { kind: 'app' }, { title: '  ' }, { entry: 'missing.tsx' }, { files: [] }, { permissions: [] },
    { kind: 'plugin' }, { kind: 'web' }, { entry: 'functions/total.js' },
    { files: { ...project.files, [project.entry]: ' ' } }, { functions: { add: 'other.js' } },
    { functions: { add: project.entry } }, { functions: { 'not.a.function': 'functions/total.js' } },
    { functions: { script: '() => null' } }, { functions: [] }, { tests: [null] },
    ...[{ action: 'click', selector: ' ' }, { action: 'fill', selector: 'input' }, { action: 'submit', selector: 'form' },
      { action: 'expectText', selector: 'output', value: 1 }, { action: 'click', selector: 'input', script: 'a' },
    ].map(step => ({ tests: [step] })),
  ]) expect(() => parseProject({ ...project, ...patch })).toThrow()
  for (const bad of [null, JSON.stringify(project), {}, { ...project, ['__proto__']: {} }]) {
    expect(() => parseProject(bad)).toThrow()
  }
})

test('限定相对路径、字段名、npm 包名和精确版本', () => {
  for (const path of ['../x.js', 'src/./x', '/etc/passwd', 'x//y', 'a/', 'C:\\x', 'a\\b', 'a?b', 'a#b',
    'file:///x', 's/..%2fx', 'x/.. /a', 'x/constructor/y.js', 'a/\x00y.js', '']) {
    expect(() => parseProject({ ...project, files: { ...project.files, [path]: 'a' } })).toThrow()
  }
  for (const name of ['__proto__', 'constructor', 'prototype', 'toString']) {
    for (const [field, value] of [['functions', 'functions/total.js'], ['dependencies', '1.0.0'], ['files', 'x']] as const) {
      expect(() => parseProject({ ...project, [field]: { ...project[field], [name]: value } })).toThrow()
    }
  }
  for (const name of ['../app', 'app/sub', 'a b', 'https://example.test', '@org/../x', '@foo']) {
    expect(() => parseProject({ ...project, dependencies: { [name]: '1.2.3' } })).toThrow()
  }
  for (const version of ['latest', '^1.2.3', '1', '1.x', '=1.0.1', 'v1.2.3', '1.2.03', '1.2.3-01', '1.2.3+']) {
    expect(() => parseProject({ ...project, dependencies: { pkg: version } })).toThrow()
  }
})

test('按 UTF-8 检查单文件、整个工程和集合上限', () => {
  const large = '旅'.repeat(Math.floor(projectLimits.fileBytes / 3)) + 'ab'
  const files = { ...project.files, 'a.txt': large }
  expect(parseProject({ ...project, files }).files).toEqual(files)
  const dependencies = Object.fromEntries(Array.from({ length: projectLimits.dependencies + 1 }, (_, i) => ['a' + i, '1.0.0']))
  const extras = Object.fromEntries(Array.from({ length: projectLimits.files }, (_, i) => ['file' + i, 'a']))
  for (const patch of [
    { files: { ...files, 'a.txt': large + 'a' } }, { files: { ...files, 'b.txt': large } },
    { files: { ...files, ...extras } }, { dependencies }, { tests: Array(projectLimits.tests + 1).fill(project.tests[0]) },
  ]) expect(() => parseProject({ ...project, ...patch })).toThrow()
})
