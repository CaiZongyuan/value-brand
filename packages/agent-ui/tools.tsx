import type { Message } from '../contracts'
import type { RunInsights } from '../contracts/agent'
import { Check, LoaderCircle, X } from '../ui/icons'
import { t } from '../ui/i18n'
import { count, duration } from './format'

export function isQueued(message: Message) {
  return message.status === 'streaming' && (message.text === '排队中…' || message.text === '等待前一位助手完成…')
}

export function streamingStatus(message: Message) {
  if (message.text === '排队中…') return t('排队中…', 'Queued…')
  if (message.text === '等待前一位助手完成…') return t('等待前一位助手完成…', 'Waiting for the previous assistant…')
  if (message.toolSteps?.some(step => step.status === 'running')) return t('正在使用工具…', 'Using tools…')
  if (message.text) return t('正在回复…', 'Writing…')
  if (message.toolSteps?.length) return t('正在整理结果…', 'Processing results…')
  return t('思考中…', 'Thinking…')
}

export function toolLabel(name: string) {
  const labels: Record<string, string> = {
    list_contacts: t('查找联系人', 'Find contacts'),
    propose_group: t('准备建群邀请', 'Prepare group invitation'),
    list_my_groups: t('核对我的群聊', 'Check my groups'),
    list_group_members: t('查看群成员', 'Check group members'),
    list_my_invitations: t('查看待处理邀请', 'Check invitations'),
    list_personal_skills: t('查找技能', 'Find skills'),
    list_personal_plans: t('查找任务', 'Find tasks'),
    daily_brief: t('整理今日简报', 'Prepare daily brief'),
    device_time: t('核对设备时间', 'Check device time'),
    device_notes: t('查询本机备注', 'Check device notes'),
    health_today: t('读取今日健康摘要', 'Read health summary'),
    calendar_busy: t('核对日历忙闲', 'Check calendar availability'),
    folder_list: t('查看授权目录', 'List shared folder'),
    folder_read: t('读取授权文件', 'Read approved file'),
    mcp_list: t('查看可用外部工具', 'Discover external tools'),
    linux_shell: t('在本机整理文本', 'Process text on this device'),
    linux_python: t('在本机统计数字', 'Calculate on this device'),
    community_appointment: t('核对教练预约', 'Review coaching appointment'),
    ticket_availability: t('查询活动余票', 'Check ticket availability'),
    community_events: t('查询社群活动', 'Find community events'),
    community_knowledge: t('查阅社群资料', 'Read community resources'),
    community_attendance: t('核算活动到场率', 'Calculate attendance'),
    community_requests: t('查询服务请求', 'Find service requests'),
    community_draft: t('拟写顾问回复', 'Draft advisor reply'),
    community_poll_draft: t('起草群投票', 'Draft a group poll'),
    propose_calendar: t('准备日历确认卡', 'Prepare calendar request'),
    propose_plan: t('拟定持续任务', 'Plan recurring task'),
    propose_skill: t('整理个人技能', 'Organize skills'),
    propose_goal: t('拟定分步目标', 'Outline goal'),
    personal_memory: t('核对记忆', 'Check memory'),
    personal_skill: t('读取个人技能', 'Read skill'),
    web_search: t('搜索网页', 'Search the web'),
    read_webpage: t('阅读网页', 'Read webpage'),
    read_attachment: t('读取附件', 'Read attachment'),
    create_document: t('生成文档', 'Create document'),
    create_image: t('生成图片', 'Create image'),
    mcp_query: t('查询外部资料', 'Look up external sources'),
    codemode: t('处理数据', 'Process data'),
  }
  return Object.hasOwn(labels, name) ? labels[name] : name
}

export function ToolProgress({ steps, detailed = false }: { steps: RunInsights['tools']; detailed?: boolean }) {
  if (!steps.length) return null
  const active = steps.find(step => step.status === 'running')
  const visible = detailed ? steps : [active ?? steps.at(-1)!]
  const failed = steps.filter(step => step.status === 'failed').length
  const occurrences = new Map<string, number>()
  return (
    <ul className="vb-steps" aria-label={t('工具进度', 'Tool progress')}>
      {visible.map(({ name, status, durationMs }) => {
        const index = (occurrences.get(name) ?? 0) + 1
        occurrences.set(name, index)
        return (
          <li key={name + ':' + index} data-progress={status}>
            {status === 'running' ? <LoaderCircle size={16} className="vb-spin" />
              : status === 'done' ? <Check size={16} /> : <X size={16} />}
            {toolLabel(name)}
            <span>{status === 'running' ? t('进行中', 'In progress')
              : status === 'done' ? t('已完成', 'Done') : t('未完成', 'Failed')}</span>
            {detailed && durationMs != null && <span>{duration(durationMs)}</span>}
          </li>
        )
      })}
      {!detailed && steps.length > 1 && (
        <li>{t('共 ' + count(steps.length) + ' 步', count(steps.length) + ' steps')}
          {!!failed && <span className="vb-error">{t(count(failed) + ' 步未完成', count(failed) + ' failed')}</span>}
        </li>
      )}
    </ul>
  )
}
