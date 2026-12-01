import { useCallback, useEffect, useState } from 'react'

// B26.0 — the archive password panel (admin).
//
// A SMALL, focused panel (not a full editor — B26.2 adds the archive editor).
// Its one job: let the owner SET / CHANGE the archive password, with a
// "generate" button that produces a fresh 20-char hex secret (the owner
// copies it ONCE — the server stores only the bcrypt hash and never returns
// the plaintext again).
//
// The archive itself (title, markdown body, links) is managed in B26.2. For
// B26.0 the owner pastes the archive content into the DB directly (or via a
// quick SQL update) and uses THIS panel for the password only.
//
// Data:
//   • GET /api/admin/archives — the list of archives (id, slug, title,
//     has_password, link count). (Admin-gated, GET = CSRF-exempt.)
//   • PUT /api/admin/archives/:id/password — { password } or { generate: true }
//     → { success, generated? } (the generated plaintext is returned ONCE).
//
// Security posture: the panel NEVER stores the password in localStorage or
// the DOM beyond the input's own value. The "generated" secret is shown in a
// read-only field (the owner copies it) and is NOT persisted — a page refresh
// loses it (the owner should have copied it; the server only keeps the hash).

export default function ArchivePasswordPanel({ csrfToken }) {
  // archives: [{ id, slug, title, has_password, link_count }] — null until loaded
  const [archives, setArchives] = useState(null)
  const [selectedId, setSelectedId] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState(null) // { ok, text }
  const [generated, setGenerated] = useState('') // the fresh secret (shown once)
  const [manualPw, setManualPw] = useState('') // a manually-typed password

  const load = useCallback(async () => {
    setError(null)
    try {
      const res = await fetch('/api/admin/archives', { headers: { Accept: 'application/json' } })
      if (!res.ok) { setError(`archives endpoint answered ${res.status}`); return }
      const data = await res.json()
      setArchives(data.archives)
      // Default to the first archive (B26.0 has one: slug 'main').
      if (data.archives && data.archives.length > 0) {
        setSelectedId(data.archives[0].id)
      }
    } catch (err) {
      setError(err.message)
    }
  }, [])

  useEffect(() => { load() }, [load])

  const generate = useCallback(async () => {
    if (!selectedId || busy) return
    setBusy(true)
    setError(null)
    setStatus(null)
    setGenerated('')
    try {
      const res = await fetch(`/api/admin/archives/${selectedId}/password`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ generate: true }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || `password endpoint answered ${res.status}`)
      setGenerated(data.generated || '')
      setStatus({ ok: true, text: 'Password generated. Copy it now — it will NOT be shown again.' })
      // Refresh the archive list (has_password flips to true).
      load()
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }, [selectedId, busy, csrfToken, load])

  const setManual = useCallback(async () => {
    if (!selectedId || busy) return
    if (!manualPw || manualPw.length < 6) {
      setError('Enter a password of at least 6 characters (or use Generate).')
      return
    }
    setBusy(true)
    setError(null)
    setStatus(null)
    setGenerated('')
    try {
      const res = await fetch(`/api/admin/archives/${selectedId}/password`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ password: manualPw }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || `password endpoint answered ${res.status}`)
      setManualPw('') // clear the field (hygiene)
      setStatus({ ok: true, text: 'Password set. Share it with your members in their platform posts.' })
      load()
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }, [selectedId, busy, csrfToken, manualPw, load])

  if (archives === null) {
    if (error) {
      return (
        <div className="panel panel--warn">
          <p className="error" style={{ marginTop: 0 }}>Couldn't load the archive.</p>
          <p className="muted">{error}</p>
          <p><button onClick={() => load()}>Try again</button></p>
        </div>
      )
    }
    return <p className="muted">Loading archive…</p>
  }

  if (archives.length === 0) {
    return (
      <div className="panel panel--warn">
        <p className="error" style={{ marginTop: 0 }}>No archive yet.</p>
        <p className="muted">The archive table is empty. Seed it (B26.0 auto-seeds a 'main' archive on first boot — if you see this, the DB may have been reset).</p>
      </div>
    )
  }

  const selected = archives.find(a => a.id === selectedId) || archives[0]

  return (
    <section>
      <h2 style={{ marginBottom: '4px' }}>
        Archive password
        <span className="muted" style={{ fontWeight: 400 }}> — B26.0 (the gate)</span>
      </h2>
      <p className="muted" style={{ marginTop: '4px' }}>
        The shared password your members use to enter <a href="/comic-archive" target="_blank" rel="noopener">/comic-archive</a>.
        It is FIRST-TIME only: a member who enters it once gets a row in <code>member_access</code>
        (base ON, exclusive OFF) and can never re-use it after being revoked.
      </p>

      {/* Archive selector (B26.0 has one; B26.2+ will have many). */}
      {archives.length > 1 && (
        <label>
          Archive
          <select value={selectedId} onChange={e => setSelectedId(Number(e.target.value))}>
            {archives.map(a => (
              <option key={a.id} value={a.id}>{a.title} ({a.slug})</option>
            ))}
          </select>
        </label>
      )}

      <div className="panel" style={{ marginTop: '14px' }}>
        <p style={{ marginTop: 0, fontWeight: 600 }}>
          {selected.title}
          <span className="muted" style={{ fontWeight: 400 }}> — {selected.slug}</span>
        </p>
        <p className="muted" style={{ marginTop: '4px' }}>
          {selected.has_password
            ? <>Password: <strong className="success">set</strong> · {selected.link_count} link{selected.link_count === 1 ? '' : 's'} registered</>
            : <>Password: <strong className="error">not set</strong> — the archive door is closed until you set one.</>}
        </p>

        {/* The two ways to set the password. */}
        <div className="row" style={{ marginTop: '12px' }}>
          <button onClick={generate} disabled={busy}>Generate a password</button>
          <span className="muted" style={{ alignSelf: 'center' }}>— or —</span>
          <input
            type="text"
            value={manualPw}
            onChange={e => setManualPw(e.target.value)}
            placeholder="or type one (6+ chars)"
            style={{ flex: 1, minWidth: '180px' }}
          />
          <button onClick={setManual} disabled={busy}>Set</button>
        </div>

        {/* The generated secret (shown ONCE — the owner copies it). */}
        {generated && (
          <div className="panel" style={{ marginTop: '12px', borderColor: 'var(--accent)' }}>
            <p style={{ marginTop: 0, fontWeight: 600 }}>Your new archive password</p>
            <p style={{ marginBottom: '6px' }}>
              <code style={{ fontSize: '15px', letterSpacing: '1px', background: 'var(--accent-soft)', padding: '4px 10px', borderRadius: '6px', display: 'inline-block', wordBreak: 'break-all' }}>
                {generated}
              </code>
            </p>
            <p className="muted" style={{ marginBottom: 0 }}>
              Copy it now and share it with your members. It will NOT be shown again — the server stores only the hash.
            </p>
          </div>
        )}

        {status && (
          <p style={{ marginTop: '10px' }} className={status.ok ? 'success' : 'error'}>{status.text}</p>
        )}
        {error && (
          <p style={{ marginTop: '10px' }} className="error">{error}</p>
        )}
      </div>

      <p className="muted" style={{ marginTop: '10px' }}>
        <a href="/comic-archive" target="_blank" rel="noopener">Open /comic-archive (the member door)</a>
        {' '}· B26.1 adds the Members panel (flip the toggles) · B26.2 adds the archive editor (title, body, links).
      </p>
    </section>
  )
}
