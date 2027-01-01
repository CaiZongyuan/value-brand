import { createRoot } from 'react-dom/client'
import { D2KyotoIsland } from './D2KyotoIsland.tsx'

export function mountD2(
  container: HTMLElement,
  props: { locale: 'en' | 'zh-CN'; baseUrl: string; autoStart: boolean },
) {
  const root = createRoot(container)
  root.render(
    <D2KyotoIsland
      locale={props.locale}
      baseUrl={props.baseUrl}
      autoStart={props.autoStart}
    />,
  )
}
