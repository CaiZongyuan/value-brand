import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { CommunityConfigurationError, CommunityRequestError, openCommunityDevice } from '../packages/device-client/community.ts'

async function pairingCode() {
  if (process.env.FIOLY_COMMUNITY_PAIR_CODE) return process.env.FIOLY_COMMUNITY_PAIR_CODE.trim()
  const input = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return (await input.question('一次性配对码：')).trim()
  } finally {
    input.close()
  }
}

async function main() {
  const command = process.argv[2] ?? 'run'
  const server = process.env.FIOLY_COMMUNITY_SERVER
  const account = process.env.FIOLY_COMMUNITY_ACCOUNT
  const ticketsUrl = process.env.FIOLY_COMMUNITY_TICKETS_URL
  const ticketsToken = process.env.FIOLY_COMMUNITY_TICKETS_TOKEN
  if (!['pair', 'run', 'once'].includes(command) || !server || !account || !ticketsUrl || !ticketsToken) {
    console.info(`pnpm exec tsx scripts/community-device.ts pair | run | once
配对后用 run 持续值守，once 只检查一次。
FIOLY_COMMUNITY_SERVER       实例根地址
FIOLY_COMMUNITY_ACCOUNT      管理员指定的票务账号别名
FIOLY_COMMUNITY_TICKETS_URL  票务 HTTPS 接口，GET ?eventId=... 返回 {"remaining":3}
FIOLY_COMMUNITY_TICKETS_TOKEN  该票务账号的 Bearer 密钥
FIOLY_COMMUNITY_STATE        可选，每台登记设备使用独立的本地 SQLite 文件`)
    if (command !== '--help') process.exitCode = 1
    return
  }
  const stateFile = process.env.FIOLY_COMMUNITY_STATE || join(homedir(), '.fioly', 'community', 'device.sqlite')
  const client = openCommunityDevice({ server, account, ticketsUrl, ticketsToken, stateFile })
  try {
    if (command === 'pair') {
      const grant = await client.pair(await pairingCode())
      console.info('已配对', grant.name, '· 活动', grant.eventId, '· 授权截止', new Date(grant.expiresAt).toISOString())
      return
    }
    do {
      try {
        const receipt = await client.poll()
        if (receipt) console.info(receipt.late ? '迟到回执已留存' : '回执已提交')
      } catch (error) {
        if (command === 'once' || error instanceof CommunityConfigurationError) throw error
        if (error instanceof CommunityRequestError && [401, 404].includes(error.status)) throw error
        console.error(error instanceof CommunityRequestError && error.status === 403
          ? '授权已暂停或失效，请在管理面板核对。' : '设备连接中断，稍后重试。')
      }
      if (command === 'run') await delay(5_000)
    } while (command === 'run')
  } finally {
    client.close()
  }
}

main().catch(error => {
  const known = error instanceof CommunityRequestError || error instanceof CommunityConfigurationError
  console.error(known ? error.message : '社群设备启动失败，请核对配置、配对和网络。')
  process.exitCode = 1
})
