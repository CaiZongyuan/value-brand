const { createPublicKey, verify } = require('node:crypto')
const { createRequire } = require('node:module')
const { GitHubProvider } = require('electron-updater/out/providers/GitHubProvider')
const { parseUpdateInfo } = require('electron-updater/out/providers/Provider')
const semver = createRequire(require.resolve('electron-updater'))('semver')

function invalid(message) {
  return Object.assign(new Error(message), { code: 'ERR_UPDATER_INVALID_UPDATE_INFO' })
}

// GitHub's latest tag can belong to the server or to a different client platform.
class ReleaseFeed extends GitHubProvider {
  async getLatestVersion() {
    const { owner, repo, updatePublicKey } = this.options
    const api = new URL('https://api.github.com/repos/' + owner + '/' + repo + '/releases?per_page=100')
    const releases = JSON.parse(await this.httpRequest(api, { Accept: 'application/vnd.github+json' }))
    if (!Array.isArray(releases)) throw invalid('Invalid release list')
    let selected
    for (const release of releases) {
      const tag = release.tag_name
      if (release.draft || !/^v\d+\.\d+\.\d+(?:-beta(?:\.\d+)?)?$/.test(tag) || !semver.valid(tag)) continue
      const beta = tag.includes('-beta')
      if (release.prerelease !== beta || (beta && !this.updater.allowPrerelease)) continue
      const name = this.getCustomChannelName(beta ? 'beta' : 'latest') + '.yml'
      if (!release.assets?.some(asset => asset.name === name)) continue
      if (!selected || semver.gt(tag, selected.tag)) selected = { tag, name, release }
    }
    if (!selected) {
      throw Object.assign(new Error('No client release for this platform'), { code: 'ERR_UPDATER_NO_PUBLISHED_VERSIONS' })
    }
    const { tag, name, release } = selected
    const version = tag.slice(1)
    if (!semver.gt(version, this.updater.currentVersion)) return { version }
    const url = new URL(this.getBaseDownloadPath(tag, name), this.baseUrl)
    const raw = await this.httpRequest(url)
    if (updatePublicKey) {
      if (!release.assets.some(asset => asset.name === name + '.sig')) throw invalid('Missing manifest signature')
      const signature = await this.httpRequest(new URL(url.href + '.sig'))
      const key = createPublicKey({ key: Buffer.from(updatePublicKey, 'base64'), format: 'der', type: 'spki' })
      if (key.asymmetricKeyType !== 'ed25519' || !signature || !raw ||
          !verify(null, Buffer.from(raw), key, Buffer.from(signature.trim(), 'base64'))) {
        throw invalid('Invalid manifest signature')
      }
    }
    const info = parseUpdateInfo(raw, name, url)
    if (info?.version !== version) throw invalid('Manifest version does not match tag')
    return { ...info, tag, releaseNotes: info.releaseNotes ?? release.body }
  }
}

module.exports = { ReleaseFeed }
