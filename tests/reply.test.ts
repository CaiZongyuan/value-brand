import {test, expect} from 'vitest'
import {replyBody} from '../packages/contracts/reply.ts'

test('strips echoed transport metadata in progress, on completion and in history',()=>{
  const header = JSON.stringify({id:'m',sender:{id:'user',name:'sample'},time:'2026-12-28T12:00:00Z',mentions:[]})
  expect(replyBody(header.slice(0,23),true)).toEqual('')
  expect(replyBody(header+'\n活动', true)).toEqual('活动')
  expect(replyBody(header+'\n活动信息')).toEqual('活动信息')
  for(const body of ['{"matched":true,"result":"结果"}', '{"id":"foo"}', '{ a: 7 }']){
    expect(replyBody(body)).toBe(body)
  }
})
