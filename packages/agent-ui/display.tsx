import { Switch, SwitchThumb } from '@ui-sdk/react/switch'
import { Radio, RadioGroup } from '@ui-sdk/react/radio'
import type { ActivityPreferences, DisplayMode } from '../contracts/agent'
import { Button, Modal } from '../ui/controls'
import { t } from '../ui/i18n'
import { Eye, Workflow } from '../ui/icons'

const modes: DisplayMode[] = ['hidden', 'folded', 'open']
export const defaults: ActivityPreferences = { thinking: 'folded', tools: 'folded', context: true, motion: true }

export function savedDisplay(key: string): ActivityPreferences {
  try {
    const data = JSON.parse(localStorage.getItem(key) ?? '{}')
    return {
      thinking: modes.includes(data.thinking) ? data.thinking : defaults.thinking,
      tools: modes.includes(data.tools) ? data.tools : defaults.tools,
      context: typeof data.context === 'boolean' ? data.context : defaults.context,
      motion: typeof data.motion === 'boolean' ? data.motion : defaults.motion,
    }
  } catch {
    return defaults
  }
}

type DisplayProps = {
  values: ActivityPreferences
  change: (next: ActivityPreferences) => void
  close: () => void
}

export function displayModeLabel(mode: DisplayMode) {
  const labels: Record<DisplayMode, string> = {
    hidden: t('隐藏', 'Hidden'), folded: t('折叠', 'Folded'), open: t('展开', 'Open'),
  }
  return labels[mode]
}

export function DisplaySettings({ values, change, close }: DisplayProps) {
  function choice(key: 'thinking' | 'tools', title: string, description: string) {
    return <fieldset>
      <legend>{key === 'thinking' ? <Eye size={18} /> : <Workflow size={18} />}{title}</legend>
      <RadioGroup<DisplayMode> className="vb-segments" aria-label={title} value={values[key]}
        onValueChange={mode => { if (mode) change({ ...values, [key]: mode }) }}>
        {modes.map(mode => <Radio key={mode} value={mode}>{displayModeLabel(mode)}</Radio>)}
      </RadioGroup>
      <p>{description}</p>
    </fieldset>
  }
  function toggle(key: 'context' | 'motion', label: string, detail: string) {
    return <label className="vb-display-toggle">
      <span>{label}<small>{detail}</small></span>
      <Switch checked={values[key]} aria-label={label} onCheckedChange={checked => change({ ...values, [key]: checked })}>
        <SwitchThumb />
      </Switch>
    </label>
  }
  return <Modal title={t('对话展示', 'Conversation display')} onClose={close}>
    <div className="vb-display-settings">
      {choice('thinking', t('思考内容', 'Thinking content'), t(
        '逐轮查看模型提供的思考正文或摘要。思考强度在「模型与用量」调整。',
        'Read the model’s text or summary by request. Change reasoning effort in Model and usage.',
      ))}
      {choice('tools', t('工具调用', 'Tool calls'), t(
        '查看每一步的状态、耗时和返回结果。', 'See the status, duration and results of each call.',
      ))}
      {toggle('context', t('显示上下文用量', 'Show context usage'), t(
        '点用量或输入 /context 查看组成、变化和历史设置。', 'Select the meter or type /context for the breakdown, changes and history settings.',
      ))}
      {toggle('motion', t('对话动效', 'Conversation motion'), t(
        '逐步显示新回复，遵循系统减少动态效果设置。', 'Reveal new replies gradually. Respects reduced motion.',
      ))}
      <div className="vb-display-actions">
        <Button variant="ghost" onClick={() => change(defaults)}>{t('恢复默认', 'Reset to defaults')}</Button>
        <Button variant="primary" onClick={close}>{t('完成', 'Done')}</Button>
      </div>
    </div>
  </Modal>
}
