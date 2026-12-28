import { appendFileSync } from 'node:fs'
import manifest from '../../package.json' with { type: 'json' }

export const repository = 'CaiZongyuan/value-brand'

export function releaseVersion(version) {
  const parts = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.(0|[1-9]\d*))?$/.exec(version)
  if (!parts || typeof version !== 'string') throw new Error('Use X.Y.Z or X.Y.Z-beta.N in the root package.json')
  const [major, minor, patch] = parts.slice(1, 4).map(Number)
  const stable = parts[4] === undefined
  const build = stable ? 999 : Number(parts[4])
  const versionCode = ((major * 100 + minor) * 100 + patch) * 1000 + build
  if (minor > 99 || patch > 99 || (!stable && build > 998) || versionCode < 1 || versionCode > 2_100_000_000) {
    throw new Error('Android requires minor and patch <= 99, beta <= 998 and versionCode in 1..2100000000')
  }
  return { version, versionCode, tag: 'v' + version, channel: stable ? 'latest' : 'beta' }
}

export function releaseContext(env = process.env, version = manifest.version) {
  const info = releaseVersion(version)
  const event = env.GITHUB_EVENT_NAME
  const test = !event || event === 'workflow_dispatch'
  if (!test && (event !== 'push' || env.GITHUB_REF !== 'refs/tags/' + info.tag || env.GITHUB_REPOSITORY !== repository)) {
    throw new Error('Expected a push of ' + info.tag + ' to ' + repository + ' or a manual rehearsal')
  }
  return { ...info, test, prefix: test ? 'Vivian-TEST' : 'Vivian' }
}

export function requireSigning(names, env = process.env) {
  const missing = names.filter(name => !env[name]?.trim())
  if (missing.length) {
    throw new Error('Configure ' + missing.join(', ') + ' in Actions (docs/release.md), or run a manual rehearsal')
  }
}

if (import.meta.main) {
  if (process.argv[2] === 'ci') {
    const { tag, channel, prefix } = releaseContext()
    appendFileSync(process.env.GITHUB_OUTPUT, 'tag=' + tag + '\nchannel=' + channel + '\nprefix=' + prefix + '\n')
  } else {
    console.log(JSON.stringify(releaseVersion(manifest.version)))
  }
}
