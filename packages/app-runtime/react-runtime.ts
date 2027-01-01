import { version as reactVersion } from 'react'

export const HOST_REACT_GLOBAL = '__VB_REACT__' as const
export const HOST_REACT_META_NAME = 'vb-react-runtime' as const
export const REACT_RUNTIME_VERSION = reactVersion
export const HOST_REACT_MODULES = ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'] as const

export type HostReactRuntimeAsset = {
  source: string
  version: string
}

let cachedHostReactRuntime: HostReactRuntimeAsset | undefined

/**
 * Registers the host's bundled React 19 CJS source for zero-duplication L2 preamble injection.
 */
export function registerHostReactRuntime(source: string, version: string = REACT_RUNTIME_VERSION): void {
  if (typeof source !== 'string' || !source.trim()) return
  cachedHostReactRuntime = { source, version }
}

export function getHostReactRuntime(): HostReactRuntimeAsset | undefined {
  return cachedHostReactRuntime
}

export function clearHostReactRuntime(): void {
  cachedHostReactRuntime = undefined
}

/**
 * Returns true if an HTML artifact references externalized host React (`window.__VB_REACT__`).
 */
export function needsHostReactRuntime(html: string): boolean {
  return (
    html.includes(`name="${HOST_REACT_META_NAME}"`) ||
    html.includes(`name='${HOST_REACT_META_NAME}'`) ||
    html.includes(HOST_REACT_GLOBAL)
  )
}

/**
 * Extracts the declared host React runtime version from `<meta name="vb-react-runtime" content="...">`.
 */
export function extractRequiredReactRuntimeVersion(html: string): string | undefined {
  const match = html.match(/<meta\s+[^>]*name=["']vb-react-runtime["'][^>]*content=["']([^"']+)["'][^>]*>/i)
    ?? html.match(/<meta\s+[^>]*content=["']([^"']+)["'][^>]*name=["']vb-react-runtime["'][^>]*>/i)
  return match?.[1]
}

/**
 * Builds an idempotent, frozen inline JS preamble that populates `window.__VB_REACT__`
 * before any externalized L2 React app code executes.
 */
export function createReactPreambleScript(
  reactBundleSource: string,
  runtimeVersion: string = REACT_RUNTIME_VERSION,
): string {
  const safeSource = reactBundleSource.replace(/<\/(script)/gi, '<\\/$1')
  const ver = JSON.stringify(runtimeVersion)
  const key = JSON.stringify(HOST_REACT_GLOBAL)
  return `(function(){` +
    `if(globalThis[${key}]&&globalThis[${key}].__version===${ver})return;` +
    `var module={exports:{}};var exports=module.exports;` +
    `(function(module,exports){${safeSource}})(module,exports);` +
    `var rt=Object.assign(Object.create(null),module.exports,{__version:${ver}});` +
    `Object.defineProperty(globalThis,${key},{value:Object.freeze(rt),writable:false,configurable:false,enumerable:false});` +
    `})();`
}

/**
 * Injects the host React 19 preamble `<script>` into an L2 externalized React HTML document.
 * Idempotent: skips injection if `data-vb-react-runtime` is already present.
 */
export function injectReactRuntimePreamble(
  html: string,
  reactBundleSource: string,
  runtimeVersion: string = REACT_RUNTIME_VERSION,
): string {
  if (html.includes('data-vb-react-runtime=')) return html
  const scriptTag = `<script data-vb-react-runtime="${runtimeVersion.replaceAll('"', '')}">${createReactPreambleScript(reactBundleSource, runtimeVersion)}</script>`
  const headMatch = /<head(?:\s[^>]*)?>/i.exec(html)
  if (headMatch) {
    const insertAt = headMatch.index + headMatch[0].length
    return html.slice(0, insertAt) + scriptTag + html.slice(insertAt)
  }
  const doctypeMatch = /^<!doctype\s+html>/i.exec(html)
  if (doctypeMatch) {
    const insertAt = doctypeMatch[0].length
    return html.slice(0, insertAt) + scriptTag + html.slice(insertAt)
  }
  return scriptTag + html
}

/**
 * Produces a standalone exportable HTML file by inlining the host React runtime as fallback
 * whenever the release artifact externalized React.
 */
export function createStandaloneExportHtml(
  compiledHtml: string,
  reactBundleSource?: string,
  runtimeVersion: string = REACT_RUNTIME_VERSION,
): string {
  if (!needsHostReactRuntime(compiledHtml)) return compiledHtml
  const source = reactBundleSource ?? cachedHostReactRuntime?.source
  const version = reactBundleSource ? runtimeVersion : (cachedHostReactRuntime?.version ?? runtimeVersion)
  if (!source) {
    throw new Error('Host React runtime source is required to produce a standalone export for an externalized React app.')
  }
  return injectReactRuntimePreamble(compiledHtml, source, version)
}
