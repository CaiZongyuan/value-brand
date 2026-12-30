import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { repository, requireSigning } from './version.mjs'

function publicKeyOf(privateKey) {
  return createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('base64')
}

export function desktopPublicKey(env = process.env) {
  requireSigning(['DESKTOP_UPDATE_PUBLIC_KEY'], env)
  const value = env.DESKTOP_UPDATE_PUBLIC_KEY.trim()
  const key = createPublicKey({ key: Buffer.from(value, 'base64'), format: 'der', type: 'spki' })
  assert.equal(key.asymmetricKeyType, 'ed25519', 'Expected an Ed25519 desktop update key')
  return value
}

export function desktopSigningKey(env = process.env) {
  requireSigning(['DESKTOP_UPDATE_PRIVATE_KEY'], env)
  const key = createPrivateKey(env.DESKTOP_UPDATE_PRIVATE_KEY)
  assert.equal(publicKeyOf(key), desktopPublicKey(env), 'Desktop update key pair mismatch')
  return key
}

if (import.meta.main) {
  const mode = process.argv[2]
  if (!repository || !['--create', '--preview', '--upload'].includes(mode)) {
    throw new Error('Configure a product repository, then use --create, --preview or --upload')
  }
  const dir = join(homedir(), '.config', 'value-brand', repository.replace('/', '_'))
  const path = join(dir, 'desktop-update.pem')
  if (mode === '--create') {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const { privateKey } = generateKeyPairSync('ed25519')
    writeFileSync(path, privateKey.export({ type: 'pkcs8', format: 'pem' }), { flag: 'wx', mode: 0o600 })
    console.log('Back up this private key securely:', path)
    console.log('DESKTOP_UPDATE_PUBLIC_KEY=' + publicKeyOf(privateKey))
  } else {
    const pem = readFileSync(path)
    const privateKey = createPrivateKey(pem)
    assert.equal(privateKey.asymmetricKeyType, 'ed25519')
    const publicKey = publicKeyOf(privateKey)
    const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8' }).trim()
    assert.equal(gh('repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'), repository)
    const previous = gh('variable', 'list', '--repo', repository, '--json', 'name,value',
      '--jq', '.[] | select(.name == "DESKTOP_UPDATE_PUBLIC_KEY") | .value')
    if (previous && previous !== publicKey) throw new Error('Restore the original desktop key before publishing')
    const args = ['secret', 'set', 'DESKTOP_UPDATE_PRIVATE_KEY', '--repo', repository]
    if (mode === '--preview') args.push('--no-store')
    execFileSync('gh', args, { input: pem, stdio: ['pipe', 'ignore', 'inherit'] })
    if (mode === '--upload') gh('variable', 'set', 'DESKTOP_UPDATE_PUBLIC_KEY', '--repo', repository, '--body', publicKey)
    console.log(mode === '--preview' ? 'Verified encryption for' : 'Configured desktop signatures for', repository)
  }
}
