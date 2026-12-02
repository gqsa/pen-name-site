import { useCallback, useEffect, useRef, useState } from 'react'
import ResizableSection from './ResizableSection.jsx'
import renderArchiveMarkdown from './archiveParser.js'

// B26.2 — the Archive editor (admin).
//
// A ResizableSection (same machinery as the Comic / Story / Media / Members
// sections) containing:
//   - a title input
//   - a split view: markdown <textarea> (left) + live preview (right)
//   - an "Update" button → PUT /api/admin/archives/:id
//
// The preview renders with the SAME parser the public page uses
// (archiveParser.js). Links are resolved against the archive's registered
// link registry (fetched from the API) so the preview shows real buttons
// vs plain <a> tags exactly like the public page.

export default function ArchiveEditor({ csrfToken }) {
  const [archive, setArchive] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState(null)

  const [title, setTitle] = useState('')
  const [markdown, setMarkdown] = useState('')
  const [dirty, setDirty] = useState(false)

  // Link registry: Map<url, { id, isGated }> — fetched from the archive
  // detail endpoint (the server returns the registered links).
  const [linkMap, setLinkMap] = useState(new Map())

  const previewRef = useRef(null)

  // ── load ──
  const load = useCallback(async () => {
    setError(null)
    try {
      // First find the active archive id.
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

      // Build the link registry from the registered links.
      // We don't have a dedicated endpoint for links; the public page
      // resolves them server-side. For the preview we'll just pass null
      // (links render as plain <a> tags — good enough for a preview).
      // B26.2 will add a /api/admin/archives/:id/links endpoint for
      // proper button rendering in the preview.
      setLinkMap(new Map())
    } catch (err) {
      setError(err.message)
    }
  }, [])

  useEffect(() => { load() }, [load])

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
    setError(null)
  }, [archive])

  if (!archive && !error) {
    return (
      <ResizableSection storageKey="archiveEditor" title="Archive" initialHeight={500} minHeight={300}>
        <h2>Archive</h2>
        <p className="muted">Loading…</p>
      </ResizableSection>
    )
  }

  if (error) {
    return (
      <ResizableSection storageKey="archiveEditor" title="Archive" initialHeight={300} minHeight={200}>
        <h2>Archive</h2>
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
        Edit the archive's title and markdown. The preview on the right renders
        with the same parser as the public page.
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

          <label style={{ fontWeight: 600, display: 'block', marginBottom: '4px' }}>Markdown</label>
          <textarea
            value={markdown}
            onChange={e => { setMarkdown(e.target.value); setDirty(true) }}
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
      </div>
    </ResizableSection>
  )
}
