import { expect, test } from 'vitest'
import { realtimeUrl, serverAddress, serverUrl } from './index'

test.each([
  [' 203.0.113.8 ', 'https://203.0.113.8'],
  ['203.0.113.8:8443', 'https://203.0.113.8:8443'],
  ['https://203.0.113.8:443/', 'https://203.0.113.8'],
  ['2001:db8::8', 'https://[2001:db8::8]'],
  ['[2001:db8::8]:8443', 'https://[2001:db8::8]:8443'],
  ['https://[2001:db8::8]/', 'https://[2001:db8::8]'],
])('direct address %s uses one HTTPS and WSS authority', (input, expected) => {
  expect(serverAddress(input)).toEqual({ origin: expected, direct: true })
  expect(serverUrl(input)).toBe(expected)
  for (const realtime of [null, 'wss://proxy.example/connection/websocket', 'ws://other.example']) {
    expect(realtimeUrl(expected, { development: false, realtime })).toBe(expected.replace('https:', 'wss:') + '/connection/websocket')
  }
})

test.each([
  '', '203.0.113', '0x7f000001', '127.1', 'https://0127.0.0.1', '256.1.2.3', '203.0.113.8:65536',
  '203.0.113.8:0', '203.0.113.8:', '203.0.113.8:443/path', '203.0.113.8#', '203.0.113.8?token=secret',
  'https://203.0.113.8/..', 'https://user:pass@203.0.113.8', 'https://203.0.113.8@other.test',
  '203.0.113.8.example.org', 'http://203.0.113.8', 'http://[2001:db8::8]', 'ftp://203.0.113.8',
  'https://203.0.113.8\\other.test', '[2001:db8:::8]', '[2001:db8::8]:-1',
])('rejects ambiguous, malformed and insecure destinations such as %s', input => {
  expect(() => serverUrl(input)).toThrow()
})

test('saved HTTPS domains retain their configured realtime endpoint and local development still uses port 8000', () => {
  const site = serverUrl('https://Vivian.Example:443/')
  expect(site).toBe('https://vivian.example')
  const realtime = 'wss://events.example:8443/socket'
  expect(realtimeUrl(site, { development: false, realtime })).toBe(realtime)
  expect(realtimeUrl(site, { development: false, realtime: 'ws://events.example' })).toBe('wss://events.example/')
  for (const host of ['localhost', '127.0.0.1', '[::1]', '10.0.2.2']) {
    const local = serverUrl('http://' + host + ':4310')
    expect(realtimeUrl(local, { development: true, realtime: null })).toBe('ws://' + host + ':8000/connection/websocket')
  }
})
