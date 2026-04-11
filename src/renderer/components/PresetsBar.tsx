import { useCallback, useEffect, useState } from 'react'
import { useAppStore } from '../state/store'
import type { Layout, PaneAssignment } from '@shared/types'
import type { MosaicNode } from 'react-mosaic-component'
import styles from './PresetsBar.module.css'

// Top-bar preset selector: load / save / delete named layouts. Saving uses
// a tiny inline prompt rather than a modal to keep scope small.

export default function PresetsBar(): JSX.Element {
  const mosaic = useAppStore((s) => s.mosaic)
  const panes = useAppStore((s) => s.panes)
  const replaceAll = useAppStore((s) => s.replaceAll)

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
          replaceAll(
            (layout.mosaic as MosaicNode<string> | null) ?? null,
            layout.panes as Record<string, PaneAssignment>
          )
          setSelected(name)
        }
      } catch (err) {
        window.api.log.error('layout load failed', { err: String(err), name })
      }
    },
    [replaceAll]
  )

  const onSave = useCallback(async () => {
    const name = draftName.trim()
    if (!name) return
    const layout: Layout = {
      name,
      mosaic,
      panes,
      savedAt: Date.now()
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
  }, [draftName, mosaic, panes, refresh])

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
