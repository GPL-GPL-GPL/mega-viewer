import { useCallback, useMemo } from 'react'
import {
  Mosaic,
  MosaicWindow,
  type MosaicNode,
  type MosaicBranch
} from 'react-mosaic-component'
import { useAppStore } from '../state/store'
import MediaPane from './MediaPane'
import styles from './MosaicWorkspace.module.css'

// Collects all leaf ids under a mosaic tree. We use this to (a) know which
// ids are currently alive so we can garbage-collect pane assignments and
// (b) mint a fresh id that doesn't collide when the user splits a pane.
function collectLeaves(node: MosaicNode<string> | null, out: string[]): void {
  if (node === null) return
  if (typeof node === 'string') {
    out.push(node)
    return
  }
  collectLeaves(node.first, out)
  collectLeaves(node.second, out)
}

function nextPaneId(existing: Set<string>): string {
  let i = 1
  while (existing.has(`pane-${i}`)) i++
  return `pane-${i}`
}

export default function MosaicWorkspace(): JSX.Element {
  const mosaic = useAppStore((s) => s.mosaic)
  const setMosaic = useAppStore((s) => s.setMosaic)
  const panes = useAppStore((s) => s.panes)
  const clearPane = useAppStore((s) => s.clearPane)

  const liveIds = useMemo(() => {
    const ids: string[] = []
    collectLeaves(mosaic, ids)
    return new Set(ids)
  }, [mosaic])

  const onChange = useCallback(
    (next: MosaicNode<string> | null) => {
      // Garbage-collect assignments whose panes have been removed.
      const nextIdsArr: string[] = []
      collectLeaves(next, nextIdsArr)
      const nextIds = new Set(nextIdsArr)
      for (const paneId of Object.keys(panes)) {
        if (!nextIds.has(paneId)) clearPane(paneId)
      }
      setMosaic(next)
    },
    [panes, clearPane, setMosaic]
  )

  const splitCurrent = useCallback(() => {
    const fresh = nextPaneId(liveIds)
    if (mosaic === null) {
      setMosaic(fresh)
      return
    }
    setMosaic({
      direction: 'row',
      first: mosaic,
      second: fresh
    })
  }, [mosaic, liveIds, setMosaic])

  const renderTile = useCallback(
    (id: string, path: MosaicBranch[]) => (
      <MosaicWindow<string>
        path={path}
        title={panes[id]?.name ?? `Pane ${id}`}
        toolbarControls={[]}
      >
        <MediaPane paneId={id} />
      </MosaicWindow>
    ),
    [panes]
  )

  return (
    <div className={styles.wrap}>
      <div className={styles.toolbar}>
        <button className={styles.btn} onClick={splitCurrent}>
          + add pane
        </button>
        <span className={styles.hint}>
          drag the border between panes to resize · drag a file from the sidebar onto a pane to play it
        </span>
      </div>
      <div className={styles.mosaicHost}>
        <Mosaic<string>
          className="mosaic-blueprint-theme"
          value={mosaic}
          onChange={onChange}
          renderTile={renderTile}
          zeroStateView={
            <div className={styles.zero}>
              <p>No panes.</p>
              <button className={styles.btn} onClick={splitCurrent}>
                create first pane
              </button>
            </div>
          }
        />
      </div>
    </div>
  )
}
