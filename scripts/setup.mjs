import { randomBytes } from 'node:crypto'
import { writeFileSync, existsSync } from 'node:fs'
if (existsSync('.env')) {
  console.log('已存在 .env，沿用当前配置。')
} else {
  const secret = () => randomBytes(32).toString('hex')
  const config = [
    'NODE_ENV=development',
    'BETTER_AUTH_URL=http://127.0.0.1:4310',
    'BETTER_AUTH_SECRET=' + secret(),
    ...(process.argv.includes('--centrifugo') ? [
      'CENTRIFUGO_TOKEN_SECRET=' + secret(),
      'CENTRIFUGO_API_KEY=' + secret(),
    ] : []),
    'MODULES=community',
    'MODEL_PROVIDER=development',
    'MODEL_ID=',
    'MODEL_API_KEY=',
    'MODEL_BASE_URL=',
    '',
  ]
  writeFileSync('.env', config.join(String.fromCharCode(10)), { mode: 0o600, flag: 'wx' })
  console.log('已生成本地开发配置，模型默认为开发回显。')
}
