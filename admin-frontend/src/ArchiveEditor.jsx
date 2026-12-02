import { useCallback, useEffect, useRef, useState } from 'react'
import ResizableSection from './ResizableSection.jsx'
import renderArchiveMarkdown from './archiveParser.js'

// B26.2r — the Archive editor (admin).
//
// A ResizableSection containing:
//   - a title input
//   - a split view: markdown <textarea> (left) + live preview (right)
//   - "Update" + "Discard" buttons
//
// Smart paste:
//   • Pasted text containing bare URLs → auto-wrapped in [link text](url)
//   • Pasted / dropped images → uploaded, then inserted as ![alt](/uploads/...)
//   • Rich text paste (Google Docs pills, etc.) → extracts <a href> from HTML
//
// Orphan cleanup:
//   • When a ![alt](/uploads/...) image is removed from the markdown,
//     the server-side file is deleted after a 60-second grace period.

export default function ArchiveEditor({ csrfToken }) {
  const [archive, setArchive] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState(null)

  const [title, setTitle] = useState('')
  const [markdown, setMarkdown] = useState('')
  const [dirty, setDirty] = useState(false)

  const textareaRef = useRef(null)
  const previewRef = useRef(null)

  // Orphaned image tracking: Map<url, timeoutId>
  const orphanTimers = useRef(new Map())
  const currentImageUrls = useRef(new Set())

  // ── image URL extraction ──
  const extractImageUrls = (md) => {
    const urls = new Set()
    const re = /!\[[^\]]*\]\(([^)\s]+)\)/g
    let m
    while ((m = re.exec(md)) !== null) {
      if (m[1].startsWith('/uploads/')) urls.add(m[1])
    }
    return urls
  }

  // ── orphan tracking ──
  const trackOrphans = useCallback((newMd) => {
    const newUrls = extractImageUrls(newMd)
    const prevUrls = currentImageUrls.current

    for (const url of prevUrls) {
      if (!newUrls.has(url) && !orphanTimers.current.has(url)) {
        const timer = setTimeout(async () => {
          orphanTimers.current.delete(url)
          try {
            await fetch(`/api/admin/archive-images/delete?path=${encodeURIComponent(url)}`, {
              method: 'DELETE',
              headers: { 'X-CSRF-Token': csrfToken },
            })
          } catch { /* best-effort */ }
        }, 60_000)
        orphanTimers.current.set(url, timer)
      }
    }

    for (const url of newUrls) {
      const timer = orphanTimers.current.get(url)
      if (timer) {
        clearTimeout(timer)
        orphanTimers.current.delete(url)
      }
    }

    currentImageUrls.current = newUrls
  }, [csrfToken])

  // ── load ──
  const load = useCallback(async () => {
    setError(null)
    try {
      const ar = await fetch('/api/admin/archives', { headers: { Accept: 'application/json' } })
      if (!ar.ok) throw new Error(`archive list answered ${ar.status}`)
      const list = await ar.json()
      const active = list.archives?.find(a => a.isActive) || list.archives?.[0]
      if (!active) { setArchive(null); return }

      const det = await fetch(`/api/admin/archives/${active.id}`, { headers: { Accept: 'application/json' } })
      if (!det.ok) throw new Error(`archive detail answered ${det.status}`)
      const data = await det.json()

      setArchive(data)
      setTitle(data.title || '')
      setMarkdown(data.markdownBody || '')
      setDirty(false)
      currentImageUrls.current = extractImageUrls(data.markdownBody || '')
    } catch (err) {
      setError(err.message)
    }
  }, [])

  useEffect(() => { load() }, [load])

  useEffect(() => {
    return () => {
      for (const timer of orphanTimers.current.values()) clearTimeout(timer)
      orphanTimers.current.clear()
    }
  }, [])

  // ── save ──
  const save = useCallback(async () => {
    if (!archive || busy) return
    setBusy(true); setError(null); setStatus(null)
    try {
      const res = await fetch(`/api/admin/archives/${archive.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ title, markdownBody: markdown }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || `save answered ${res.status}`)
      setDirty(false)
      setStatus({ ok: true, text: 'Archive saved.' })
      setTimeout(() => setStatus(null), 3000)
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }, [archive, busy, title, markdown, csrfToken])

  // ── discard ──
  const discard = useCallback(() => {
    if (!archive) return
    setTitle(archive.title)
    setMarkdown(archive.markdownBody)
    setDirty(false)
    currentImageUrls.current = extractImageUrls(archive.markdownBody || '')
    for (const [, timer] of orphanTimers.current) {
      clearTimeout(timer)
    }
    orphanTimers.current.clear()
    // Force the textarea to re-render with the new value.
    requestAnimationFrame(() => {
      const ta = textareaRef.current
      if (ta) {
        ta.value = archive.markdownBody || ''
        ta.focus()
      }
    })
    setError(null)
  }, [archive])

  // ── linkify: wrap bare URLs in [link text](url) ──
  const linkifyUrls = (text) => {
    const urlPattern = /(?<!\()\b(https?:\/\/[^\s<>"')\]]+)/g
    let result = ''
    let lastIdx = 0
    let match
    while ((match = urlPattern.exec(text)) !== null) {
      const url = match[1]
      const charBefore = text[match.index - 1]
      if (charBefore === '(') continue
      result += text.slice(lastIdx, match.index)
      result += `[link text](${url})`
      lastIdx = match.index + url.length
    }
    result += text.slice(lastIdx)
    return result
  }

  // ── extract links from rich text HTML (Google Docs pills, etc.) ──
  const extractLinksFromHtml = (html) => {
    const results = []
    const aTagPattern = /<a[^>]+href=["']([^"']+)["'][^>]*>([^<]*)<\/a>/gi
    let m
    while ((m = aTagPattern.exec(html)) !== null) {
      const url = m[1]
      const text = m[2].trim()
      if (url && (url.startsWith('http://') || url.startsWith('https://'))) {
        results.push(text ? `[${text}](${url})` : `[link text](${url})`)
      }
    }
    return results
  }

  // ── upload an image file and insert markdown ──
  const uploadAndInsertImage = useCallback(async (file) => {
    setStatus({ ok: false, text: 'Uploading image…' })
    try {
      const formData = new FormData()
      formData.append('kind', 'images')
      formData.append('file', file)

      const res = await fetch('/api/admin/upload', {
        method: 'POST',
        headers: { 'X-CSRF-Token': csrfToken },
        body: formData,
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || `upload answered ${res.status}`)

      const alt = file.name.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ')
      const md = `\n![${alt}](${data.file_path})\n`
      insertAtCursor(md)
      setStatus({ ok: true, text: `Image inserted: ${file.name}` })
      setTimeout(() => setStatus(null), 3000)
    } catch (err) {
      setError(err.message)
    }
  }, [csrfToken])

  // ── insert text at cursor position ──
  const insertAtCursor = useCallback((text) => {
    const ta = textareaRef.current
    if (!ta) {
      setMarkdown(prev => {
        const next = prev + text
        setDirty(true)
        trackOrphans(next)
        return next
      })
      return
    }
    const start = ta.selectionStart
    const end = ta.selectionEnd
    const before = ta.value.slice(0, start)
    const after = ta.value.slice(end)
    const next = before + text + after
    setMarkdown(next)
    setDirty(true)
    trackOrphans(next)
    requestAnimationFrame(() => {
      ta.focus()
      ta.selectionStart = ta.selectionEnd = start + text.length
    })
  }, [trackOrphans])

  // ── smart paste handler ──
  const handlePaste = useCallback((e) => {
    e.preventDefault()
    const clipboardData = e.clipboardData

    // 1. Check for images in the clipboard.
    const items = clipboardData.items || []
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        const file = item.getAsFile()
        if (file) {
          uploadAndInsertImage(file)
          return
        }
      }
    }

    // 2. Try to extract links from rich text HTML (Google Docs pills, etc.).
    const html = clipboardData.getData('text/html') || ''
    if (html) {
      const links = extractLinksFromHtml(html)
      if (links.length > 0) {
        insertAtCursor(links.join('\n') + '\n')
        return
      }
    }

    // 3. Plain text: linkify bare URLs.
    const text = clipboardData.getData('text/plain') || ''
    if (!text) return
    const linkified = linkifyUrls(text)
    insertAtCursor(linkified)
  }, [insertAtCursor, uploadAndInsertImage])

  // ── drag & drop ──
  const handleDrop = useCallback((e) => {
    e.preventDefault()
    const files = Array.from(e.dataTransfer?.files || []).filter(f => f.type.startsWith('image/'))
    for (const file of files) {
      uploadAndInsertImage(file)
    }
    const text = e.dataTransfer?.getData('text/plain') || ''
    if (text) {
      const linkified = linkifyUrls(text)
      if (linkified !== text) insertAtCursor(linkified)
    }
  }, [insertAtCursor, uploadAndInsertImage])

  const handleDragOver = useCallback((e) => {
    e.preventDefault()
  }, [])

  // ── render ──
  const loading = archive === null && !error

  // Key the textarea so it fully re-renders when the archive changes.
  const textareaKey = `${archive?.id}-${archive?.updatedAt || 0}`

  if (loading) {
    return (
      <ResizableSection storageKey="archiveEditor" title="Archive" initialHeight={500} minHeight={300}>
        <h2>Archive editor</h2>
        <p className="muted">Loading…</p>
      </ResizableSection>
    )
  }

  if (error && !archive) {
    return (
      <ResizableSection storageKey="archiveEditor" title="Archive" initialHeight={300} minHeight={200}>
        <h2>Archive editor</h2>
        <p className="error">{error}</p>
        <button onClick={load}>Try again</button>
      </ResizableSection>
    )
  }

  const previewHtml = renderArchiveMarkdown(markdown, null)

  return (
    <ResizableSection storageKey="archiveEditor" title="Archive" initialHeight={600} minHeight={400}>
      <h2>Archive editor</h2>
      <p className="muted">
        Edit the archive's title and markdown. Paste URLs or Google Docs links to auto-linkify them,
        or paste / drop images to upload and insert them. Ctrl+Z works for all edits including pastes.
        <a href="/comic-archive" target="_blank" rel="noopener" style={{ marginLeft: '8px' }}>Open /comic-archive</a>
      </p>

      <div style={{ display: 'flex', gap: '16px', marginTop: '14px', alignItems: 'flex-start' }}>
        {/* Left: editor */}
        <div style={{ flex: 1, minWidth: 0 }}>
          <label style={{ fontWeight: 600, display: 'block', marginBottom: '4px' }}>Title</label>
          <input
            type="text"
            value={title}
            onChange={e => { setTitle(e.target.value); setDirty(true) }}
            style={{ width: '100%', padding: '8px', marginBottom: '10px' }}
          />

          <label style={{ fontWeight: 600, display: 'block', marginBottom: '4px' }}>
            Markdown <span className="muted" style={{ fontWeight: 400, fontSize: '0.85em' }}>(paste links / drop images · Ctrl+Z works)</span>
          </label>
          <textarea
            key={textareaKey}
            ref={textareaRef}
            defaultValue={markdown}
            onChange={e => {
              setMarkdown(e.target.value)
              setDirty(true)
              trackOrphans(e.target.value)
            }}
            onPaste={handlePaste}
            onDrop={handleDrop}
            onDragOver={handleDragOver}
            rows={20}
            style={{
              width: '100%',
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
              fontSize: '13px',
              lineHeight: 1.5,
              padding: '10px',
              resize: 'vertical',
              minHeight: '200px',
            }}
            spellCheck={false}
          />

          <div style={{ marginTop: '10px', display: 'flex', gap: '8px', alignItems: 'center' }}>
            <button onClick={save} disabled={busy || !dirty}>
              {busy ? 'Saving…' : 'Update'}
            </button>
            <button onClick={discard} disabled={busy || !dirty}>Discard</button>
            {dirty && <span className="muted" style={{ fontSize: '0.85em' }}>Unsaved changes</span>}
            {status && <span style={{ fontSize: '0.85em' }} className={status.ok ? 'success' : 'error'}>{status.text}</span>}
          </div>
          {error && <p className="error" style={{ marginTop: '8px' }}>{error}</p>}
        </div>

        {/* Right: live preview */}
        <div style={{ flex: 1, minWidth: 0, maxWidth: '100%' }}>
          <label style={{ fontWeight: 600, display: 'block', marginBottom: '4px' }}>Preview</label>
          <div
            className="archive-page"
            ref={previewRef}
            style={{
              border: '1px solid var(--line)',
              borderRadius: '8px',
              padding: '16px',
              maxHeight: '480px',
              overflow: 'auto',
              background: 'var(--card)',
            }}
            dangerouslySetInnerHTML={{ __html: previewHtml }}
          />
        </div>
      </div>

      <div className="panel" style={{ marginTop: '14px' }}>
        <p style={{ marginTop: 0, fontSize: '0.85em' }} className="muted">
          <strong>Markdown syntax:</strong>{' '}
          <code># heading</code> · <code>## subheading</code> · <code>[text](url)</code> ·{' '}
          <code>![alt](url)</code> · <code>*bold*</code> · <code>_italic_</code> · <code>---</code> ·{' '}
          <code>[[gate:exclusive]]</code> … <code>[[/gate]]</code>
        </p>
        <p style={{ marginTop: '6px', fontSize: '0.85em' }} className="muted">
          <strong>Smart paste:</strong> Paste a URL → <code>[link text](url)</code>. Paste a Google Docs link → captures the title + URL.
          Paste or drop an image → uploads and inserts <code>![alt](/uploads/…)</code>.
          Remove an image → file deleted after 60 s (undo with Ctrl+Z within that window).
        </p>
      </div>
    </ResizableSection>
  )
}
