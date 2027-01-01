import { createContext, useCallback, useRef, useState } from 'react'
import { flushSync } from 'react-dom'

type TrackField = (input: HTMLInputElement, changed: boolean) => void
export const SystemFieldContext = createContext<TrackField | null>(null)

/** Native menu events can save without moving focus. Each tab owns its own draft fields. */
export function useSystemFields() {
  const drafts = useRef(new Set<HTMLInputElement>())
  const [pending, setPending] = useState(false)
  const track = useCallback<TrackField>((input, changed) => {
    if (changed) drafts.current.add(input)
    else drafts.current.delete(input)
    setPending(drafts.current.size > 0)
  }, [])
  const hasPending = useCallback(() => drafts.current.size > 0, [])
  const commit = useCallback(() => {
    for (const input of drafts.current) {
      if (!input.reportValidity()) {
        input.focus()
        return false
      }
    }
    // Commit through the normal blur path, including undo and validation, before
    // reading the project's latest snapshot. A field typed during a save stays dirty.
    for (const input of drafts.current) flushSync(() => input.blur())
    return !hasPending()
  }, [hasPending])
  return { track, pending, hasPending, commit }
}
