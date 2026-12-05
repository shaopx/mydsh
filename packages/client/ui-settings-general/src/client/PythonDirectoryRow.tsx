/** Host Python directory selection in General settings. */
import { useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import css from './DeveloperToolsRow.module.css'

/** Host form, folder chooser and preference writer. */
export interface PythonDirectoryInjected {
  hooks: { form: ConfigForm<{ pythonDirectory: string }> }
  pick(): Promise<string | null>
  save(path: string): Promise<boolean>
}

/** @param props Accepted settings and host folder chooser.
 * @returns The Python interpreter directory control.
 */
export function PythonDirectoryRow({ useForm, pick, save, t }:
  PropsRuntime<'settings.general.item'> & PropsLocale<'settings'> & InjectFace<PythonDirectoryInjected>) {
  const { writable, value } = useForm(snapshot => snapshot)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  async function change(clear: boolean) {
    setBusy(true)
    setFailed(false)
    try {
      const path = clear ? '' : await pick()
      if (path !== null) setFailed(!await save(path))
    } catch (_error) {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }
  return <div className={css.row}>
    <div>
      <div className={css.title}>{t('python.title')}</div>
      <div className={css.description}>{value?.pythonDirectory || t('python.default')}</div>
      {failed && <div role="alert">{t('python.error')}</div>}
    </div>
    <div>
      <Button size="sm" variant="outline" disabled={busy || !writable} onClick={() => void change(false)}>{t('python.choose')}</Button>
      {value?.pythonDirectory && <Button size="sm" variant="outline" disabled={busy || !writable} onClick={() => void change(true)}>{t('python.clear')}</Button>}
    </div>
  </div>
}
