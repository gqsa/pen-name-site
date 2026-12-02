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

  // localStorage persistence so orphan timers + unsaved edits survive a page refresh.
  const ORPHAN_KEY = 'gqsa-archive-orphans'
  const DRAFT_KEY = 'gqsa-archive-draft'

  // Store { url: deadlineTimestamp } so a refresh can resume the timer.
  const persistOrphans = () => {
    const entries = {}
    for (const [url, entry] of orphanTimers.current) {
      entries[url] = entry.deadline
    }
    try { localStorage.setItem(ORPHAN_KEY, JSON.stringify(entries)) } catch { /* quota */ }
  }

  // Persist unsaved title + markdown so a refresh doesn't lose them.
  const saveDraft = (t, m) => {
    try { localStorage.setItem(DRAFT_KEY, JSON.stringify({ title: t, markdown: m })) } catch { /* quota */ }
  }
  const clearDraft = () => {
    try { localStorage.removeItem(DRAFT_KEY) } catch { /* ignore */ }
  }

  // On load, resume any orphan timers that were pending before the refresh.
  const resumeOrphans = (currentUrls, csrf) => {
    try {
      const raw = localStorage.getItem(ORPHAN_KEY)
      if (!raw) return
      const stored = JSON.parse(raw)
      const now = Date.now()
      for (const [url, deadline] of Object.entries(stored)) {
        if (currentUrls.has(url)) continue // still referenced — skip
        const remaining = deadline - now
        if (remaining <= 0) {
          // Deadline already passed — delete immediately.
          orphanTimers.current.delete(url)
          persistOrphans()
          fetch(`/api/admin/archive-images/delete?path=${encodeURIComponent(url)}`, {
            method: 'DELETE',
            headers: { 'X-CSRF-Token': csrf },
          }).catch(() => {})
        } else {
          const timer = setTimeout(async () => {
            orphanTimers.current.delete(url)
            persistOrphans()
            try {
              await fetch(`/api/admin/archive-images/delete?path=${encodeURIComponent(url)}`, {
                method: 'DELETE',
                headers: { 'X-CSRF-Token': csrf },
              })
            } catch { /* best-effort */ }
          }, remaining)
          orphanTimers.current.set(url, deadline)
        }
      }
    } catch { /* corrupt data — ignore */ }
  }

  // ── media URL extraction (images + videos) ──
  const extractMediaUrls = (md) => {
    const urls = new Set()
    const re = /!\[[^\]]*\]\(([^)]+)\)/g
    let m
    while ((m = re.exec(md)) !== null) {
      if (m[1].startsWith('/uploads/')) urls.add(m[1])
    }
    return urls
  }

  // ── orphan tracking ──
  // orphanTimers stores url → { deadline, timerId } so we can persist the
  // deadline to localStorage and resume after a refresh.
  const trackOrphans = useCallback((newMd) => {
    const newUrls = extractMediaUrls(newMd)
    const prevUrls = currentImageUrls.current
    let changed = false

    for (const url of prevUrls) {
      if (!newUrls.has(url) && !orphanTimers.current.has(url)) {
        const deadline = Date.now() + 60_000
        const timerId = setTimeout(async () => {
          orphanTimers.current.delete(url)
          persistOrphans()
          try {
            await fetch(`/api/admin/archive-images/delete?path=${encodeURIComponent(url)}`, {
              method: 'DELETE',
              headers: { 'X-CSRF-Token': csrfToken },
            })
          } catch { /* best-effort */ }
        }, 60_000)
        orphanTimers.current.set(url, { deadline, timerId })
        changed = true
      }
    }

    for (const url of newUrls) {
      const entry = orphanTimers.current.get(url)
      if (entry) {
        clearTimeout(entry.timerId)
        orphanTimers.current.delete(url)
        changed = true
      }
    }

    if (changed) persistOrphans()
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
      // Restore unsaved draft if present (survives refresh).
      let draftTitle = data.title || ''
      let draftMd = data.markdownBody || ''
      let hasDraft = false
      try {
        const raw = localStorage.getItem(DRAFT_KEY)
        if (raw) {
          const draft = JSON.parse(raw)
          if (draft.markdown !== undefined && draft.markdown !== data.markdownBody) {
            draftTitle = draft.title || ''
            draftMd = draft.markdown
            hasDraft = true
          }
        }
      } catch { /* corrupt — use server data */ }

      setTitle(draftTitle)
      setMarkdown(draftMd)
      setDirty(hasDraft)
      const urls = extractMediaUrls(draftMd)
      currentImageUrls.current = urls
      resumeOrphans(urls, csrfToken)
    } catch (err) {
      setError(err.message)
    }
  }, [csrfToken])

  useEffect(() => { load() }, [load])

  // Restore scroll position on mount.
  useEffect(() => {
    const saved = sessionStorage.getItem('gqsa-archive-scroll')
    if (saved) window.scrollTo(0, parseInt(saved, 10))
  }, [])

  // Persist scroll position before unload.
  useEffect(() => {
    const save = () => sessionStorage.setItem('gqsa-archive-scroll', String(window.scrollY))
    window.addEventListener('beforeunload', save)
    return () => window.removeEventListener('beforeunload', save)
  }, [])

  useEffect(() => {
    return () => {
      for (const entry of orphanTimers.current.values()) clearTimeout(entry.timerId)
      orphanTimers.current.clear()
    }
  }, [])

  // ── video mute toggle (event delegation — survives innerHTML replacement) ──
  useEffect(() => {
    const preview = previewRef.current
    if (!preview) return

    // Click handler — delegated to the preview container.
    const onClick = (e) => {
      const btn = e.target.closest('.media-mute')
      if (!btn) return
      e.preventDefault()
      const wrap = btn.closest('.media-wrap')
      const video = wrap?.querySelector('video')
      if (!video) return

      const before = video.muted
      video.muted = !before
      video.setAttribute('muted', video.muted ? 'true' : 'false')
      let playResult = 'n/a'
      if (!video.muted) {
        video.play().then(() => { playResult = 'ok' }).catch(e => { playResult = e.name + ': ' + e.message })
      }
      requestAnimationFrame(() => {
        const actual = video.muted
        btn.textContent = actual ? '\uD83D\uDD07' : '\uD83D\uDD0A'
        btn.title = actual ? 'Unmute' : 'Mute'
        const dbg = document.getElementById('media-debug')
        if (dbg) dbg.textContent = `muted: ${before}\u2192${actual}  play: ${playResult}  readyState: ${video.readyState}  paused: ${video.paused}`
      })
    }
    preview.addEventListener('click', onClick)

    // Hide mute buttons for videos with no audio track.
    const checkAudio = (video) => {
      const btn = video.parentElement?.querySelector('.media-mute')
      if (!btn) return
      if (video.muted) {
        video.muted = false
        setTimeout(() => {
          if (video.muted) { btn.style.display = 'none' }
          else { video.muted = true }
        }, 80)
      }
    }

    const onMeta = (e) => {
      if (e.target.tagName === 'VIDEO') checkAudio(e.target)
    }
    preview.addEventListener('loadedmetadata', onMeta, true)

    return () => {
      preview.removeEventListener('click', onClick)
      preview.removeEventListener('loadedmetadata', onMeta, true)
    }
  }, [archive])

  // ── sweep orphaned media files (safety net on save/discard) ──
  const sweepOrphans = useCallback(async (keptUrls) => {
    // Cancel any pending live-timer deletions for URLs that are still kept.
    for (const [url, entry] of orphanTimers.current) {
      if (keptUrls.has(url)) {
        clearTimeout(entry.timerId)
        orphanTimers.current.delete(url)
      }
    }

    // Collect URLs to delete: anything in the timer that's no longer kept,
    // plus anything that was in the saved markdown but is gone now.
    const toDelete = new Set()
    for (const [url] of orphanTimers.current) toDelete.add(url)
    for (const url of extractMediaUrls(archive.markdownBody || '')) {
      if (!keptUrls.has(url)) toDelete.add(url)
    }

    // Fire deletion requests (best-effort, non-blocking).
    const promises = [...toDelete].map(url =>
      fetch(`/api/admin/archive-images/delete?path=${encodeURIComponent(url)}`, {
        method: 'DELETE',
        headers: { 'X-CSRF-Token': csrfToken },
      }).catch(() => {})
    )
    if (promises.length) await Promise.allSettled(promises)

    orphanTimers.current.clear()
    persistOrphans()
  }, [archive, csrfToken])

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

      // Sweep orphaned files (safety net alongside the 60s live timer).
      const keptUrls = extractMediaUrls(markdown)
      currentImageUrls.current = keptUrls
      sweepOrphans(keptUrls)

      setDirty(false)
      clearDraft()
      setStatus({ ok: true, text: 'Archive saved.' })
      setTimeout(() => setStatus(null), 3000)
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }, [archive, busy, title, markdown, csrfToken, sweepOrphans])

  // ── discard ──
  const discard = useCallback(() => {
    if (!archive) return
    const savedUrls = extractMediaUrls(archive.markdownBody || '')
    setTitle(archive.title)
    setMarkdown(archive.markdownBody)
    setDirty(false)
    currentImageUrls.current = savedUrls

    // Sweep orphaned files: anything that was in the editor but not in the saved markdown.
    sweepOrphans(savedUrls)

    clearDraft()
    clearDraft()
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

  // ── linkify: wrap bare URLs in [label](url) ──
  // If there's text immediately before the URL (same line), use it as the label.
  const linkifyUrls = (text) => {
    const urlPattern = /(?<!\()\b(https?:\/\/[^\s<>"')\]]+)/g
    let result = ''
    let lastIdx = 0
    let match
    while ((match = urlPattern.exec(text)) !== null) {
      const url = match[1]
      const charBefore = text[match.index - 1]
      if (charBefore === '(') continue

      // Try to find a label: text on the same line before the URL.
      let label = ''
      const lineStart = text.lastIndexOf('\n', match.index - 1) + 1
      const before = text.slice(lineStart, match.index).trim()
      // Use the last word/phrase (up to 40 chars) as the label.
      if (before) {
        const words = before.split(/\s+/)
        label = words.slice(-3).join(' ')
        if (label.length > 40) label = label.slice(-40).trim()
        // Strip trailing punctuation.
        label = label.replace(/[.,;:!?]+$/, '')
      }

      result += text.slice(lastIdx, lineStart)
      if (before) {
        // Preserve the text before the URL, then add the link.
        result += before + ' '
      }
      result += `[${label || 'link'}](${url})`
      lastIdx = match.index + url.length
    }
    result += text.slice(lastIdx)
    return result
  }

  // ── convert rich text HTML to markdown (preserving formatting) ──
  const htmlToMarkdown = (html) => {
    const doc = new DOMParser().parseFromString(html, 'text/html')
    const body = doc.body

    // Recursively convert a node to markdown text.
    const convert = (node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        return node.textContent
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return ''

      const tag = node.tagName.toLowerCase()

      // Convert this node's children (never the node itself — that would
      // recurse infinitely).
      const inner = () => {
        let out = ''
        node.childNodes.forEach(child => { out += convert(child) })
        return out
      }

      // Links → [text](url)
      if (tag === 'a') {
        const url = node.getAttribute('href') || ''
        const text = inner().trim()
        if (url && /^https?:\/\//i.test(url)) {
          return text ? `[${text}](${url})` : `[link](${url})`
        }
        return inner()
      }
      // Bold → **text**
      if (tag === 'b' || tag === 'strong') {
        const text = inner().trim()
        return text ? `**${text}**` : ''
      }
      // Italic → *text*
      if (tag === 'i' || tag === 'em') {
        const text = inner().trim()
        return text ? `*${text}*` : ''
      }
      // Superscript → ^text^ (Pandoc-style markdown)
      if (tag === 'sup') {
        const text = inner().trim()
        return text ? `^${text}^` : ''
      }
      // Some apps mark superscript via vertical-align instead of <sup>.
      if (tag === 'span' && /vertical-align\s*:\s*super/i.test(node.getAttribute('style') || '')) {
        const text = inner().trim()
        return text ? `^${text}^` : ''
      }
      // Line breaks
      if (tag === 'br') return '\n'
      // Paragraphs → newline
      if (tag === 'p') return inner() + '\n'
      // Divs/spans/tables → just their content
      if (tag === 'div' || tag === 'span' || tag === 'table' || tag === 'tr' || tag === 'td' || tag === 'th') {
        return inner()
      }
      // Lists → markdown bullets
      if (tag === 'ul' || tag === 'ol') {
        let out = ''
        node.querySelectorAll(':scope > li').forEach((li, idx) => {
          const prefix = tag === 'ol' ? `${idx + 1}. ` : '- '
          let liText = ''
          li.childNodes.forEach(child => { liText += convert(child) })
          out += prefix + liText.trim() + '\n'
        })
        return out
      }
      // Headings
      if (/^h[1-6]$/.test(tag)) {
        const level = parseInt(tag[1])
        const text = inner().trim()
        return text ? '#'.repeat(level) + ' ' + text + '\n\n' : ''
      }
      // Default: recurse into children
      return inner()
    }

    return convert(body).replace(/\n{3,}/g, '\n\n').trim()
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

  // ── upload a video file and insert markdown ──
  const uploadAndInsertVideo = useCallback(async (file) => {
    setStatus({ ok: false, text: 'Uploading video…' })
    try {
      const formData = new FormData()
      formData.append('kind', 'videos')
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
      setStatus({ ok: true, text: `Video inserted: ${file.name}` })
      setTimeout(() => setStatus(null), 3000)
    } catch (err) {
      setError(err.message)
    }
  }, [csrfToken])

  // ── insert text at cursor position ──
  // Goes through the browser's edit pipeline (execCommand 'insertText'), so
  // the insertion is a NORMAL undo step: Ctrl+Z walks back through edits in
  // reverse order and the paste undoes as a single step, together with
  // everything typed around it. (Direct value splicing is invisible to the
  // browser undo stack, which is why pastes used to "skip" typed edits.)
  const insertAtCursor = useCallback((text) => {
    const ta = textareaRef.current
    if (!ta) {
      setMarkdown(prev => {
        const next = prev + text
        setDirty(true)
        trackOrphans(next)
        saveDraft(title, next)
        return next
      })
      return
    }
    ta.focus()
    let ok = false
    try { ok = document.execCommand('insertText', false, text) } catch { ok = false }
    if (!ok) {
      // Fallback: manual splice (not undoable).
      const start = ta.selectionStart
      const end = ta.selectionEnd
      const before = ta.value.slice(0, start)
      const after = ta.value.slice(end)
      const next = before + text + after
      setMarkdown(next)
      setDirty(true)
      trackOrphans(next)
      saveDraft(title, next)
      requestAnimationFrame(() => {
        ta.value = next
        ta.focus()
        ta.selectionStart = ta.selectionEnd = start + text.length
      })
    }
    // On success the input event fires onChange → state/dirty/draft sync.
  }, [trackOrphans])

  // ── smart paste handler ──
  const handlePaste = useCallback(async (e) => {
    e.preventDefault()
    const clipboardData = e.clipboardData
    const dbg = document.getElementById('media-debug')
    const log = (m) => { if (dbg) dbg.textContent = m }

    // (Undo: insertAtCursor goes through the browser edit pipeline, so the
    // paste is a normal, in-order Ctrl+Z step — no custom stack needed.)

    // Capture HTML + plain text FIRST. Calling item.getAsFile() in the media
    // loop below can "consume" the DataTransfer in some browsers, making a
    // later getData('text/html') return empty — so grab it up front.
    let html = '', plain = '', types = []
    try {
      types = Array.from(clipboardData.types || [])
      html = clipboardData.getData('text/html') || ''
      plain = clipboardData.getData('text/plain') || ''
    } catch { /* ignore */ }

    // 1. Check for media files in the clipboard (images + short video clips).
    const items = clipboardData.items || []
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        const file = item.getAsFile()
        if (file) { uploadAndInsertImage(file); return }
      }
      if (item.type.startsWith('video/')) {
        const file = item.getAsFile()
        if (file) { uploadAndInsertVideo(file); return }
      }
    }

    // Try to convert whatever HTML/text we have into markdown and insert it.
    const insertBest = (useHtml, usePlain, src) => {
      let md = '', err = ''
      if (useHtml) { try { md = htmlToMarkdown(useHtml) } catch (ex) { err = ex.message } }
      if (!md && usePlain) md = linkifyUrls(usePlain)
      // Debug: how does the source represent superscript? Count candidate
      // markups and grab a sample around the first one (or the head).
      let supInfo = ''
      if (useHtml) {
        const c = (re) => (useHtml.match(re) || []).length
        const idx = useHtml.search(/<sup[\s>]/i)
        const sample = idx >= 0
          ? useHtml.slice(Math.max(0, idx - 120), idx + 240)
          : useHtml.slice(0, 300)
        supInfo = ` supTags=${c(/<sup[\s>]/gi)} subTags=${c(/<sub[\s>]/gi)} vAlign=${c(/vertical-align/gi)} htmlSample=${JSON.stringify(sample)}`
      }
      if (md) {
        insertAtCursor(md + '\n')
        log(`OK via ${src} | types=[${types.join(', ')}] html=${useHtml ? useHtml.length : 0} plain=${usePlain ? usePlain.length : 0} md=${md.length}${err ? ' (conv-err: ' + err + ')' : ''}${supInfo}`)
        return true
      }
      log(`FAIL via ${src} | types=[${types.join(', ')}] html=${useHtml ? useHtml.length : 0} plain=${usePlain ? usePlain.length : 0}${err ? ' err=' + err : ''}${supInfo}`)
      return false
    }

    // 2. Fast path: HTML came with the paste event.
    if (insertBest(html, plain, 'event')) return

    // 3. Fallback: paste-bin. Focus a hidden contenteditable and let the
    //    browser render the clipboard into it — the most reliable way to
    //    recover rich HTML when getData() came up empty.
    const bin = document.createElement('div')
    bin.contentEditable = 'true'
    bin.style.cssText = 'position:fixed;left:-99999px;top:0;width:1px;height:1px;overflow:hidden;opacity:0.01;'
    document.body.appendChild(bin)
    let done = false
    const cleanup = () => { try { document.body.removeChild(bin) } catch { /* ignore */ } }
    bin.addEventListener('paste', (pe) => {
      pe.preventDefault()
      let bh = '', bt = ''
      try { bh = pe.clipboardData.getData('text/html') || ''; bt = pe.clipboardData.getData('text/plain') || '' } catch { /* ignore */ }
      done = true
      cleanup()
      insertBest(bh, bt, 'paste-bin')
    })
    bin.focus()
    const timeout = setTimeout(() => {
      if (done) return
      done = true
      const bh = bin.innerHTML || ''
      const bt = bin.textContent || ''
      cleanup()
      if (insertBest(bh, bt, 'paste-bin')) return
      // 4. Last resort: async Clipboard API.
      if (navigator.clipboard && navigator.clipboard.read) {
        navigator.clipboard.read().then(async (cls) => {
          for (const it of cls) {
            if (it.types.includes('text/html')) {
              const blob = await it.getType('text/html')
              insertBest(await blob.text(), plain, 'clipboard-api')
              return
            }
          }
          log('clipboard API: no HTML format present. types=' + cls.map(c => (c.types || []).join('/')).join(' | '))
        }).catch((err) => log('clipboard API error: ' + err.message))
      } else {
        log('no HTML source available — clipboard only had: ' + (types.join(', ') || 'nothing'))
      }
    }, 250)
    try { document.execCommand('paste') } catch { /* not allowed — timeout will handle it */ }
  }, [insertAtCursor, uploadAndInsertImage, uploadAndInsertVideo])

  // ── drag & drop ──
  const handleDrop = useCallback((e) => {
    e.preventDefault()
    for (const file of Array.from(e.dataTransfer?.files || [])) {
      if (file.type.startsWith('image/')) { uploadAndInsertImage(file) }
      else if (file.type.startsWith('video/')) { uploadAndInsertVideo(file) }
    }
    const text = e.dataTransfer?.getData('text/plain') || ''
    if (text) {
      const linkified = linkifyUrls(text)
      if (linkified !== text) insertAtCursor(linkified)
    }
  }, [insertAtCursor, uploadAndInsertImage, uploadAndInsertVideo])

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

  const previewHtml = renderArchiveMarkdown(markdown, true)

  return (
    <ResizableSection storageKey="archiveEditor" title="Archive" initialHeight={600} minHeight={400}>
      <h2>Archive editor</h2>
      <p className="muted">
        Edit the archive's title and markdown. Paste URLs or Google Docs links to auto-linkify them,
        or paste / drop images and short video clips to upload and insert them. Ctrl+Z works for all edits including pastes.
        <a href="/comic-archive" target="_blank" rel="noopener" style={{ marginLeft: '8px' }}>Open /comic-archive</a>
      </p>

      <div style={{ display: 'flex', gap: '16px', marginTop: '14px', alignItems: 'flex-start' }}>
        {/* Left: editor */}
        <div style={{ flex: 1, minWidth: 0 }}>
          <label style={{ fontWeight: 600, display: 'block', marginBottom: '4px' }}>Title</label>
          <input
            type="text"
            value={title}
            onChange={e => { setTitle(e.target.value); setDirty(true); saveDraft(e.target.value, markdown) }}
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
              saveDraft(title, e.target.value)
            }}
            onKeyDown={e => {
              // Tab → insert tab character (don't move focus). Uses the
              // browser edit pipeline so it's a normal, undoable step.
              if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) {
                e.preventDefault()
                const ta = e.target
                let ok = false
                try { ok = document.execCommand('insertText', false, '\t') } catch { ok = false }
                if (!ok) {
                  // Fallback: manual splice (not undoable).
                  const start = ta.selectionStart
                  const before = ta.value.slice(0, start)
                  const after = ta.value.slice(ta.selectionEnd)
                  const next = before + '\t' + after
                  ta.value = next
                  ta.selectionStart = ta.selectionEnd = start + 1
                  setMarkdown(next)
                  setDirty(true)
                  trackOrphans(next)
                  saveDraft(title, next)
                }
                return
              }
              // Ctrl+Z: native browser undo — everything (typing, tabs,
              // pastes) is an undoable edit now, in the right order.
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
            {dirty && <span className="unsaved-badge">● Unsaved changes</span>}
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
          <div id="media-debug" style={{ marginTop: '8px', fontSize: '12px', fontFamily: 'monospace', color: 'var(--muted, #888)', whiteSpace: 'pre-wrap', minHeight: '16px' }}></div>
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
          Paste or drop an image or video → uploads and inserts <code>![alt](/uploads/…)</code>.
          Video files (.mp4, .webm, .ogv, .mov) render as a silent looping clip with no controls.
          Remove a file → deleted after 60 s (undo with Ctrl+Z within that window).
        </p>
      </div>
    </ResizableSection>
  )
}
