import { buildSync } from 'esbuild'
import type { Plugin } from 'vite'

// Only the fixed, host-supplied runtime enters native esbuild. The worker gets
// its source as text, so compiling a project never imports or runs React here.
export function projectAssets(): Plugin {
  const id = 'virtual:project-react'
  return {
    name: 'project-react',
    resolveId(source) {
      if (source === id) return '\0' + id
    },
    load(source) {
      if (source !== '\0' + id) return
      const result = buildSync({
        stdin: {
          resolveDir: import.meta.dirname,
          contents: `module.exports = {
            react: require("react"),
            "react/jsx-runtime": require("react/jsx-runtime"),
            "react-dom": require("react-dom"),
            "react-dom/client": require("react-dom/client"),
          }`,
        },
        bundle: true, write: false, platform: 'browser', format: 'cjs', target: 'es2022',
        minify: true, legalComments: 'none', define: { 'process.env.NODE_ENV': '"production"' },
      })
      return 'export default ' + JSON.stringify(result.outputFiles[0].text)
    },
  }
}
