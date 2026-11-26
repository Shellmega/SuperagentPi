export interface EnterKeyLike {
  key: string
  shiftKey?: boolean
  isComposing?: boolean
  keyCode?: number
}

export type EnterAction = 'submit' | 'newline' | 'ignore'

/**
 * Decide what Enter means in the composer.
 *
 * Chinese IME safety: while composition is active, Enter confirms the candidate
 * and must never submit. `keyCode === 229` is the legacy/compat signal that some
 * Windows IMEs still emit on the final keydown.
 */
export function resolveEnterAction(event: EnterKeyLike): EnterAction {
  if (event.key !== 'Enter') return 'ignore'
  if (event.isComposing || event.keyCode === 229) return 'ignore'
  if (event.shiftKey) return 'newline'
  return 'submit'
}
