import { t } from '../../packages/ui/i18n'
import { localizeError } from '../../packages/ui/errors'
export function Bloom() {
  return (
    <span className="vb-bloom" aria-hidden="true">
      {Array.from({ length: 10 }, (_, index) => (
        <i key={index} />
      ))}
    </span>
  )
}

export const errorMessage = (e: unknown) =>
  e instanceof Error ? localizeError(e.message) : t('操作失败，请重试', 'Please try again.')
