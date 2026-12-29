import { useEffect, useState, type RefObject } from "react"

interface Props {
  editor: RefObject<HTMLTextAreaElement | null>
  count: number
  active: number
}

/** Only the visible numbers need DOM nodes, even for a file with thousands of lines. */
export function LineNumbers({ editor, count, active }: Props) {
  const [viewport, setViewport] = useState({ first: 0, rows: 1, offset: 0 })
  useEffect(() => {
    const el = editor.current
    if (!el) return
    let height = 0
    let padding = 0
    let rows = 0
    const scroll = () => {
      const top = el.scrollTop
      const first = Math.max(0, Math.floor((top - padding) / height))
      setViewport({ first, rows, offset: top - first * height })
    }
    const measure = () => {
      const style = getComputedStyle(el)
      height = parseFloat(style.lineHeight)
      padding = parseFloat(style.paddingTop)
      rows = Math.ceil(el.clientHeight / height) + 1
      scroll()
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    el.addEventListener("scroll", scroll)
    return () => {
      observer.disconnect()
      el.removeEventListener("scroll", scroll)
    }
  }, [editor])

  const { first, rows, offset } = viewport
  return (
    <div className="gutter" aria-hidden="true">
      <div style={{ width: `${Math.max(2, String(count).length)}ch`, transform: `translateY(-${offset}px)` }}>
        {Array.from({ length: Math.min(rows, count - first) }, (_, i) => {
          const n = first + i + 1
          return <div key={n} className={n === active ? "current" : undefined}>{n}</div>
        })}
      </div>
    </div>
  )
}
