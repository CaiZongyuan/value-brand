import { readFileSync, realpathSync } from 'node:fs'
import { expect, test } from 'vitest'

const config = realpathSync(new URL('./config.json', import.meta.url))

test('个人频道由服务端订阅，客户端无法直接发布、查询设备或订阅其他账号', () => {
  const { client, channel, http_api } = JSON.parse(readFileSync(config, 'utf8'))
  expect(client.subscribe_to_user_personal_channel).toEqual({
    enabled: true, personal_channel_namespace: 'personal', single_connection: false,
  })
  expect(channel.namespaces).toEqual([{
    name: 'personal', presence: true,
    allow_subscribe_for_client: false, allow_user_limited_channels: false,
    allow_presence_for_client: false, allow_presence_for_subscriber: false,
    allow_publish_for_client: false, allow_publish_for_subscriber: false,
  }])
  expect(http_api.insecure).toBe(false)
  expect(client.allowed_origins).not.toContain('*')
})
