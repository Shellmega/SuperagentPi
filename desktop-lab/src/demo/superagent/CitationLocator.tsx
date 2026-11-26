import { useEffect, useRef, useState } from 'react'
import { MagnifyingGlassIcon, WarningCircleIcon } from '@phosphor-icons/react'
import type { CitationScan, LocatedCitation } from './citation-locate'

/**
 * S7: each citation in an Act result gets a "查看原文" action. The action opens the
 * material that was submitted for this item, scrolls its own scroll area to the line
 * the result names, and marks only the quoted fragment.
 *
 * The sealed result body is not touched here: this component receives it read-only.
 */
export function CitationLocator({
  scan,
  testId = 'act-citations',
}: {
  scan: CitationScan
  testId?: string
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const lineRefs = useRef(new Map<number, HTMLDivElement>())
  const selected = scan.citations.find((citation) => citation.id === selectedId) ?? null

  useEffect(() => {
    if (selectedId && !scan.citations.some((citation) => citation.id === selectedId)) {
      setSelectedId(null)
      setOpen(false)
    }
  }, [scan.citations, selectedId])

  useEffect(() => {
    if (!open || !selected) return
    rootRef.current?.scrollIntoView({ block: 'nearest' })
    const scroller = scrollRef.current
    const line = lineRefs.current.get(selected.line)
    if (!scroller || !line) return
    const centered = line.offsetTop - Math.max(0, (scroller.clientHeight - line.offsetHeight) / 2)
    const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
    scroller.scrollTop = Math.min(max, Math.max(0, centered))
  }, [open, selected?.id, selected?.line])

  if (!scan.citations.length) return null

  const openCitation = (citation: LocatedCitation) => {
    setSelectedId(citation.id)
    setOpen(true)
  }

  return (
    <div
      className="sa-citations"
      data-testid={testId}
      data-citation-count={scan.citations.length}
      data-material-found={scan.materialFound ? '1' : '0'}
    >
      <div className="sa-citations-head">
        <strong>
          <MagnifyingGlassIcon size={13} /> 正文引文 · {scan.citations.length} 条
        </strong>
        <span className="sa-muted">点「查看原文」可在该事项提交的材料里核对</span>
      </div>
      <ol className="sa-citation-list">
        {scan.citations.map((citation, index) => {
          const active = open && selectedId === citation.id
          return (
            <li
              key={citation.id}
              className={`sa-citation-row${active ? ' is-active' : ''}`}
              data-testid={`${testId}-item-${index}`}
              data-citation-line={citation.line}
              data-citation-quote={citation.quote}
              data-citation-status={citation.status}
              data-citation-reason={citation.reason}
            >
              <span className="sa-citation-rank">{index + 1}</span>
              <span className="sa-citation-text">
                <span className="sa-citation-line">第 {citation.line} 行</span>
                <span className="sa-citation-quote">「{citation.quote}」</span>
                {citation.status === 'unlocated' && (
                  <span className="sa-citation-flag" data-testid={`${testId}-flag-${index}`}>
                    <WarningCircleIcon size={11} /> 无法在所报行定位
                  </span>
                )}
              </span>
              <button
                className="sa-btn sa-citation-open"
                data-testid={`${testId}-open-${index}`}
                aria-expanded={active}
                aria-controls={`${testId}-source`}
                onClick={() => openCitation(citation)}
              >
                查看原文
              </button>
            </li>
          )
        })}
      </ol>

      {open && selected && (
        <div
          ref={rootRef}
          id={`${testId}-source`}
          className="sa-citation-source"
          data-testid={`${testId}-source`}
          data-open="1"
          data-selected-line={selected.line}
          data-locate-status={selected.status}
        >
          <header className="sa-citation-source-head">
            <strong>该事项当时提交的材料</strong>
            <span className="sa-muted">
              共 {scan.lines.length} 行 · 正文所报第 {selected.line} 行
            </span>
            <button className="sa-link" onClick={() => setOpen(false)}>
              收起材料
            </button>
          </header>
          {selected.status === 'located' ? (
            <p className="sa-citation-ok" data-testid={`${testId}-located`}>
              已定位：第 {selected.line} 行，高亮「{selected.quote}」
            </p>
          ) : (
            <p className="sa-citation-warning" data-testid={`${testId}-unlocated`}>
              <WarningCircleIcon size={14} /> 无法在所报行定位：
              {selected.reason === 'unverified' ? selected.detail ?? '宿主未验证此引用。' : selected.reason === 'range'
                ? `材料共 ${scan.lines.length} 行，没有第 ${selected.line} 行。`
                : selected.reason === 'empty'
                  ? '正文没有给出可定位的引文片段。'
                  : `第 ${selected.line} 行没有「${selected.quote}」这段文字。`}
            </p>
          )}
          <div
            ref={scrollRef}
            className="sa-citation-source-scroll"
            data-testid={`${testId}-source-scroll`}
          >
            {scan.lines.length === 0 && (
              <p className="sa-muted">没有可显示的材料正文；这条结果没有绑定当时的提交文本。</p>
            )}
            {scan.lines.map((text, index) => {
              const number = index + 1
              const isSelected = number === selected.line
              const marked = isSelected && selected.status === 'located'
              const mismatchTarget = isSelected && selected.status === 'unlocated'
              return (
                <div
                  key={number}
                  ref={(node) => {
                    if (node) lineRefs.current.set(number, node)
                    else lineRefs.current.delete(number)
                  }}
                  className={`sa-source-line${marked ? ' is-selected' : ''}${mismatchTarget ? ' is-unlocated-target' : ''}`}
                  data-testid={`${testId}-source-line-${number}`}
                  data-line={number}
                  data-selected={isSelected ? '1' : '0'}
                >
                  <span className="sa-source-ln" aria-hidden="true">
                    {number}
                  </span>
                  <span className="sa-source-text">
                    {marked ? (
                      <>
                        {text.slice(0, selected.start)}
                        <mark
                          className="sa-citation-mark"
                          data-testid={`${testId}-mark`}
                          data-line={selected.line}
                          data-quote={selected.quote}
                        >
                          {text.slice(selected.start, selected.end)}
                        </mark>
                        {text.slice(selected.end)}
                      </>
                    ) : (
                      text || ' '
                    )}
                  </span>
                </div>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
