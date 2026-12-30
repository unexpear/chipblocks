import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { ProjectChoice } from './project-browser.tsx'
import { HelpTip } from './tooltip.tsx'
import './project-tabs.css'

export type ProjectTab = {
  id: string
  project: ProjectChoice
  edited?: boolean
  saving?: boolean
  system?: boolean
}

function projectLabel(tab: ProjectTab) {
  return tab.project.name || tab.project.templateName
}

export function ProjectTabBar({
  tabs,
  activeId,
  onSelect,
  onClose,
}: {
  tabs: ProjectTab[]
  activeId: string
  onSelect: (id: string) => void
  onClose: (id: string) => void
}) {
  const active = tabs.find((tab) => tab.id === activeId)
  const list = useRef<HTMLDivElement>(null)
  const selected = useRef<HTMLDivElement>(null)
  const [closing, setClosing] = useState<string | null>(null)
  const pending = tabs.find((tab) => tab.id === closing)
  const save = window.chipblocks?.requestCircuitSave
  const dialog = useRef<HTMLDialogElement>(null)
  // A resize, a rename or the unsaved marker can move the close button off-screen.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the selected ref follows the active id
  useLayoutEffect(() => {
    const tab = selected.current
    if (!tab || !list.current) return
    const reveal = () => tab.scrollIntoView({ inline: 'nearest', block: 'nearest' })
    reveal()
    const observer = new ResizeObserver(reveal)
    observer.observe(list.current)
    observer.observe(tab)
    return () => observer.disconnect()
  }, [activeId])
  const dismiss = useCallback(() => {
    // Close before unmounting so the browser can restore focus to the original button.
    dialog.current?.close()
    setClosing(null)
  }, [])
  useLayoutEffect(() => {
    if (!closing) return
    if (!pending?.edited || pending.saving || pending.id !== activeId) return dismiss()
    if (!dialog.current?.open) dialog.current?.showModal()
  }, [closing, pending, activeId, dismiss])

  return (
    <nav className="cb-projects" aria-label="Open projects">
      <button
        type="button"
        className="cb-projects-home"
        aria-current={!active ? 'page' : undefined}
        onClick={() => onSelect('home')}
      >
        ⌂ My Projects
      </button>
      <div className="cb-project-list" ref={list}>
        {tabs.map((tab) => {
          const label = projectLabel(tab)
          const current = activeId === tab.id
          return (
            <div
              key={tab.id}
              className="cb-project-tab"
              ref={current ? selected : undefined}
              data-active={current}
            >
              <button
                type="button"
                className="cb-project-name"
                onClick={() => onSelect(tab.id)}
                aria-current={current ? 'page' : undefined}
                title={label}
              >
                {label}
              </button>
              {tab.edited && (
                <span
                  role="img"
                  aria-label={`Unsaved changes in ${label}`}
                  className="cb-project-edited"
                />
              )}
              <HelpTip
                helpId="project.close"
                detail={tab.saving ? 'Wait for the save to finish before closing.' : undefined}
              >
                <button
                  type="button"
                  className="cb-project-close"
                  aria-label={`Close project ${label}`}
                  disabled={tab.saving}
                  title={tab.saving ? 'Saving…' : undefined}
                  onClick={() => {
                    if (!tab.edited) return onClose(tab.id)
                    onSelect(tab.id)
                    setClosing(tab.id)
                  }}
                >
                  ×
                </button>
              </HelpTip>
            </div>
          )
        })}
      </div>
      {active && save && (
        <button
          className="cb-project-save"
          type="button"
          disabled={active.saving}
          onClick={() => save(active.id, false)}
        >
          {active.saving ? 'Saving…' : 'Save'}
        </button>
      )}
      {pending && (
        <dialog
          className="cb-close-project"
          ref={dialog}
          aria-labelledby="close-project-heading"
          onKeyDown={(event) => event.stopPropagation()}
          onCancel={dismiss}
        >
          <h2 id="close-project-heading">Close “{projectLabel(pending)}”?</h2>
          <p>This project has unsaved changes. Closing it will discard them.</p>
          <div>
            <button type="button" onClick={dismiss}>
              Keep editing
            </button>
            <button
              type="button"
              className="cb-discard"
              onClick={() => {
                dismiss()
                onClose(pending.id)
              }}
            >
              Discard changes
            </button>
            {save && (
              <button
                type="button"
                className="cb-confirm-save"
                onClick={() => {
                  dismiss()
                  save(pending.id, true)
                }}
              >
                Save and close
              </button>
            )}
          </div>
        </dialog>
      )}
    </nav>
  )
}
