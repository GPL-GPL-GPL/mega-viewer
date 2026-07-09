import { useCallback, useEffect, useState } from 'react'
import { useAppStore } from '../state/store'
import type { Layout } from '@shared/types'
import styles from './PresetsBar.module.css'

// Top-bar preset selector: load / save / delete named layouts. Saving uses
// a tiny inline prompt rather than a modal to keep scope small.

export default function PresetsBar(): JSX.Element {
  const replaceAll = useAppStore((s) => s.replaceAll)
  const collectLanes = useAppStore((s) => s.collectLanes)
  const restoreSession = useAppStore((s) => s.restoreSession)
  const baseWidth = useAppStore((s) => s.baseWidth)

  const [presets, setPresets] = useState<string[]>([])
  const [selected, setSelected] = useState('')
  const [editing, setEditing] = useState(false)
  const [draftName, setDraftName] = useState('')

  const refresh = useCallback(async () => {
    try {
      const list = await window.api.layouts.list()
      setPresets(list)
    } catch (err) {
      window.api.log.error('layouts list failed', { err: String(err) })
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const onLoad = useCallback(
    async (name: string) => {
      if (!name) return
      try {
        const layout = await window.api.layouts.load(name)
        if (layout) {
          // Multi-lane presets restore every canvas; older single-lane
          // presets (only `windows`) drop into the active lane as before.
          if (layout.lanes && layout.lanes.length > 0) {
            restoreSession(layout.lanes, layout.activeLane, layout.baseWidth)
          } else {
            replaceAll(layout.windows ?? [])
          }
          setSelected(name)
        }
      } catch (err) {
        window.api.log.error('layout load failed', { err: String(err), name })
      }
    },
    [replaceAll, restoreSession]
  )

  const onSave = useCallback(async () => {
    const name = draftName.trim()
    if (!name) return
    // Capture the whole workspace — every lane plus which one is active —
    // not just the canvas currently on screen.
    const { lanes: allLanes, activeLane: active } = collectLanes()
    const layout: Layout = {
      name,
      windows: allLanes[active]?.windows ?? [],
      lanes: allLanes,
      activeLane: active,
      savedAt: Date.now(),
      ...(baseWidth != null ? { baseWidth } : {})
    }
    try {
      await window.api.layouts.save(name, layout)
      setEditing(false)
      setDraftName('')
      setSelected(name)
      await refresh()
    } catch (err) {
      window.api.log.error('layout save failed', { err: String(err), name })
    }
  }, [draftName, collectLanes, baseWidth, refresh])

  const onDelete = useCallback(async () => {
    if (!selected) return
    try {
      await window.api.layouts.delete(selected)
      setSelected('')
      await refresh()
    } catch (err) {
      window.api.log.error('layout delete failed', { err: String(err) })
    }
  }, [selected, refresh])

  return (
    <div className={styles.bar}>
      <select
        className={styles.select}
        value={selected}
        onChange={(e) => {
          const name = e.target.value
          setSelected(name)
          if (name) void onLoad(name)
        }}
      >
        <option value="">(no preset)</option>
        {presets.map((name) => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
      </select>

      {!editing && (
        <button className={styles.btn} onClick={() => setEditing(true)}>
          save as...
        </button>
      )}

      {editing && (
        <>
          <input
            className={styles.input}
            placeholder="preset name"
            value={draftName}
            autoFocus
            onChange={(e) => setDraftName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void onSave()
              if (e.key === 'Escape') {
                setEditing(false)
                setDraftName('')
              }
            }}
          />
          <button className={styles.btn} onClick={() => void onSave()}>
            save
          </button>
          <button
            className={styles.btn}
            onClick={() => {
              setEditing(false)
              setDraftName('')
            }}
          >
            cancel
          </button>
        </>
      )}

      {selected && !editing && (
        <button className={`${styles.btn} ${styles.danger}`} onClick={() => void onDelete()}>
          delete
        </button>
      )}
    </div>
  )
}
