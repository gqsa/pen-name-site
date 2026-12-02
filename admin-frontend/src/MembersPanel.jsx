import { useCallback, useEffect, useState } from 'react'
import ResizableSection from './ResizableSection.jsx'

// B26.1 — the Members section (admin).
//
// A single ResizableSection (same machinery as Comic editor, Story editor,
// Media editor) that contains TWO sub-panels:
//
//   1. Archive password (top) — the B26.0 gate: set / generate the shared
//      password for /comic-archive.
//   2. Members (below) — the user list with base / exclusive toggles,
//      extra-emails, add-user, delete.
//
// The minimise button (B2.8) collapses the whole section to a header bar,
// consistent with every other editor section on the admin page.
//
// Data:
//   • GET /api/admin/archives                    → archive list + has_password
//   • PUT /api/admin/archives/:id/password       → { password } or { generate: true }
//   • GET /api/admin/members                     → { archiveId, members: [...] }
//   • POST /api/admin/members                    → { success, member }
//   • PUT /api/admin/members/:id                 → { success, member }
//   • PUT /api/admin/members/:id/toggles         → { success, access }
//   • DELETE /api/admin/members/:id              → { success }

export default function MembersSection({ csrfToken }) {
  // ── shared state ──
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState(null) // { ok, text }

  // ── archive password state ──
  const [archives, setArchives] = useState(null)
  const [selectedId, setSelectedId] = useState(null)
  const [generated, setGenerated] = useState('')
  const [manualPw, setManualPw] = useState('')

  // ── members state ──
  const [members, setMembers] = useState(null)
  const [addUsername, setAddUsername] = useState('')
  const [addEmail, setAddEmail] = useState('')
  const [extraEmailInputs, setExtraEmailInputs] = useState({})

  const flash = (ok, text) => setStatus({ ok, text })

  // ── load all data ──
  const load = useCallback(async () => {
    setError(null)
    try {
      // archives
      const ar = await fetch('/api/admin/archives', { headers: { Accept: 'application/json' } })
      if (!ar.ok) throw new Error(`archives answered ${ar.status}`)
      const adata = await ar.json()
      setArchives(adata.archives)
      if (adata.archives && adata.archives.length > 0) {
        setSelectedId(prev => prev || adata.archives[0].id)
      }
      // members
      const mr = await fetch('/api/admin/members', { headers: { Accept: 'application/json' } })
      if (!mr.ok) throw new Error(`members answered ${mr.status}`)
      const mdata = await mr.json()
      setMembers(mdata.members || [])
    } catch (err) {
      setError(err.message)
    }
  }, [])

  useEffect(() => { load() }, [load])

  // ── archive: generate password ──
  const generate = useCallback(async () => {
    if (!selectedId || busy) return
    setBusy(true); setError(null); setStatus(null); setGenerated('')
    try {
      const res = await fetch(`/api/admin/archives/${selectedId}/password`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ generate: true }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || `password answered ${res.status}`)
      setGenerated(data.generated || '')
      flash(true, 'Password generated. Copy it now — it will NOT be shown again.')
      load()
    } catch (err) { setError(err.message) } finally { setBusy(false) }
  }, [selectedId, busy, csrfToken, load])

  // ── archive: set manual password ──
  const setManual = useCallback(async () => {
    if (!selectedId || busy) return
    if (!manualPw || manualPw.length < 6) { setError('Enter a password of at least 6 characters (or use Generate).'); return }
    setBusy(true); setError(null); setStatus(null); setGenerated('')
    try {
      const res = await fetch(`/api/admin/archives/${selectedId}/password`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ password: manualPw }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || `password answered ${res.status}`)
      setManualPw('')
      flash(true, 'Password set. Share it with your members in their platform posts.')
      load()
    } catch (err) { setError(err.message) } finally { setBusy(false) }
  }, [selectedId, busy, csrfToken, manualPw, load])

  // ── members: add a user ──
  const addUser = useCallback(async () => {
    if (busy) return
    const u = addUsername.trim()
    const e = addEmail.trim()
    if (!u) { setError('Enter a username.'); return }
    if (!e) { setError('Enter an email.'); return }
    setBusy(true); setError(null); setStatus(null)
    try {
      const res = await fetch('/api/admin/members', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ username: u, email: e }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || `add answered ${res.status}`)
      setAddUsername(''); setAddEmail('')
      flash(true, `Added ${data.member.username}.`)
      load()
    } catch (err) { setError(err.message) } finally { setBusy(false) }
  }, [busy, addUsername, addEmail, csrfToken, load])

  // ── members: update emails ──
  const updateEmails = useCallback(async (member) => {
    if (busy) return
    const extra = (extraEmailInputs[member.id] || '').split(',').map(s => s.trim()).filter(Boolean)
    setBusy(true); setError(null); setStatus(null)
    try {
      const res = await fetch(`/api/admin/members/${member.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ email: member.email, extra_emails: extra }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || `update answered ${res.status}`)
      flash(true, `Updated ${member.username}.`)
      setExtraEmailInputs(prev => { const n = { ...prev }; delete n[member.id]; return n })
      load()
    } catch (err) { setError(err.message) } finally { setBusy(false) }
  }, [busy, extraEmailInputs, csrfToken, load])

  // ── members: flip a toggle ──
  const flipToggle = useCallback(async (member, field) => {
    if (busy) return
    const val = !(member.access && member.access[field])
    setBusy(true); setError(null); setStatus(null)
    try {
      const res = await fetch(`/api/admin/members/${member.id}/toggles`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ [field]: val }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || `toggles answered ${res.status}`)
      flash(true, `${member.username}: ${field} → ${val ? 'ON' : 'OFF'}.`)
      load()
    } catch (err) { setError(err.message) } finally { setBusy(false) }
  }, [busy, csrfToken, load])

  // ── members: delete ──
  const deleteMember = useCallback(async (member) => {
    if (busy) return
    if (!window.confirm(`Delete ${member.username}? This removes their account and access.`)) return
    setBusy(true); setError(null); setStatus(null)
    try {
      const res = await fetch(`/api/admin/members/${member.id}`, {
        method: 'DELETE',
        headers: { 'X-CSRF-Token': csrfToken },
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || `delete answered ${res.status}`)
      flash(true, `Deleted ${member.username}.`)
      load()
    } catch (err) { setError(err.message) } finally { setBusy(false) }
  }, [busy, csrfToken, load])

  // ── render ──
  const loading = archives === null || members === null

  const selected = archives ? (archives.find(a => a.id === selectedId) || archives[0]) : null

  return (
    <ResizableSection
      storageKey="members"
      title="Members"
      initialHeight={600}
      minHeight={400}
    >
      {/* ═══════════════════════════════════════════════════════════ */}
      {/* 1. ARCHIVE PASSWORD (top sub-panel)                         */}
      {/* ═══════════════════════════════════════════════════════════ */}
      <h2>Members</h2>
      <p className="muted">
        Manage the archive gate and the users who have access.
        <a href="/comic-archive" target="_blank" rel="noopener" style={{ marginLeft: '4px' }}>Open /comic-archive</a>
      </p>

      <div className="panel" style={{ marginTop: '12px' }}>
        <p style={{ marginTop: 0, fontWeight: 600 }}>Archive password</p>
        <p className="muted" style={{ marginTop: '4px' }}>
          The shared password your members use to enter <a href="/comic-archive" target="_blank" rel="noopener">/comic-archive</a>.
          It is FIRST-TIME only: a member who enters it once gets a row in <code>member_access</code>
          (base ON, exclusive OFF) and can never re-use it after being revoked.
        </p>

        {loading ? (
          <p className="muted" style={{ marginTop: '10px' }}>Loading…</p>
        ) : selected ? (
          <>
            <p className="muted" style={{ marginTop: '8px' }}>
              {selected.title}
              <span style={{ marginLeft: '6px' }}>({selected.slug})</span>
              {' · '}
              {selected.has_password
                ? <>Password: <strong className="success">set</strong></>
                : <>Password: <strong className="error">not set</strong> — the archive door is closed until you set one.</>}
            </p>
            <div className="row" style={{ marginTop: '10px' }}>
              <button onClick={generate} disabled={busy}>Generate</button>
              <span className="muted" style={{ alignSelf: 'center' }}>— or —</span>
              <input
                type="text"
                value={manualPw}
                onChange={e => setManualPw(e.target.value)}
                placeholder="or type one (6+ chars)"
                style={{ flex: 1, minWidth: '160px' }}
              />
              <button onClick={setManual} disabled={busy}>Set</button>
            </div>
            {generated && (
              <div className="panel" style={{ marginTop: '10px', borderColor: 'var(--accent)' }}>
                <p style={{ marginTop: 0, fontWeight: 600 }}>Your new archive password</p>
                <code style={{ fontSize: '15px', letterSpacing: '1px', background: 'var(--accent-soft)', padding: '4px 10px', borderRadius: '6px', display: 'inline-block', wordBreak: 'break-all' }}>
                  {generated}
                </code>
                <p className="muted" style={{ marginBottom: 0, marginTop: '6px' }}>
                  Copy it now and share it with your members. It will NOT be shown again — the server stores only the hash.
                </p>
              </div>
            )}
          </>
        ) : (
          <p className="error" style={{ marginTop: '10px' }}>No archive found.</p>
        )}
      </div>

      {/* ═══════════════════════════════════════════════════════════ */}
      {/* 2. MEMBERS LIST (bottom sub-panel)                          */}
      {/* ═══════════════════════════════════════════════════════════ */}
      <div className="section-divider" style={{ marginTop: '16px' }} aria-hidden="true"></div>

      <div className="panel" style={{ marginTop: '0' }}>
        <p style={{ marginTop: 0, fontWeight: 600 }}>Members</p>

        {loading ? (
          <p className="muted" style={{ marginTop: '8px' }}>Loading members…</p>
        ) : (
          <>
            {/* add-user form */}
            <div className="row" style={{ marginTop: '10px' }}>
              <input
                type="text"
                value={addUsername}
                onChange={e => setAddUsername(e.target.value)}
                placeholder="username"
                style={{ flex: 1, minWidth: '100px' }}
              />
              <input
                type="email"
                value={addEmail}
                onChange={e => setAddEmail(e.target.value)}
                placeholder="email@example.com"
                style={{ flex: 2, minWidth: '160px' }}
              />
              <button onClick={addUser} disabled={busy}>Add</button>
            </div>
            <p className="muted" style={{ marginBottom: 0, marginTop: '4px', fontSize: '0.85em' }}>
              For members who signed up on Ko-fi/Patreon/FanSky but haven't registered on the site.
            </p>

            {/* member list */}
            {members.length === 0 ? (
              <p className="muted" style={{ marginTop: '10px' }}>No users yet. Add one above.</p>
            ) : (
              <div style={{ marginTop: '10px' }}>
                {members.map(m => {
                  const acc = m.access
                  const extraVal = extraEmailInputs[m.id] || ''
                  return (
                    <div key={m.id} className="panel" style={{ marginTop: '8px', padding: '10px 12px' }}>
                      <div className="row" style={{ justifyContent: 'space-between' }}>
                        <div>
                          <strong>{m.username}</strong>
                          <span className="muted"> — {m.email || '(no email)'}</span>
                          {m.memberSince && <span className="muted" style={{ marginLeft: '6px', fontSize: '0.85em' }}>· joined {new Date(m.memberSince).toLocaleDateString()}</span>}
                        </div>
                        <div className="row">
                          <button
                            className={`preview-toggle ${acc && acc.base ? 'preview-toggle--on' : ''}`}
                            onClick={() => flipToggle(m, 'base')}
                            disabled={busy}
                            title="Base access (layer 2)"
                          >
                            base {acc && acc.base ? 'ON' : 'OFF'}
                          </button>
                          <button
                            className={`preview-toggle ${acc && acc.exclusive ? 'preview-toggle--on' : ''}`}
                            onClick={() => flipToggle(m, 'exclusive')}
                            disabled={busy}
                            title="Exclusive access (layer 3)"
                          >
                            exclusive {acc && acc.exclusive ? 'ON' : 'OFF'}
                          </button>
                        </div>
                      </div>

                      <div className="row" style={{ marginTop: '6px' }}>
                        <span className="muted" style={{ fontSize: '0.85em' }}>Extra emails:</span>
                        <input
                          type="text"
                          value={extraVal}
                          onChange={e => setExtraEmailInputs(prev => ({ ...prev, [m.id]: e.target.value }))}
                          placeholder="comma-separated"
                          style={{ flex: 2, minWidth: '140px' }}
                        />
                        <button onClick={() => updateEmails(m)} disabled={busy}>Save</button>
                        <button
                          className="btn--danger"
                          style={{ padding: '4px 10px', fontSize: '0.85em' }}
                          onClick={() => deleteMember(m)}
                          disabled={busy}
                        >
                          Delete
                        </button>
                      </div>

                      {acc && acc.lastExclusiveGrantedAt && (
                        <p className="muted" style={{ marginTop: '4px', fontSize: '0.8em' }}>
                          Last exclusive grant: {new Date(acc.lastExclusiveGrantedAt).toLocaleString()}
                        </p>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </>
        )}
      </div>

      {/* status / error */}
      {status && <p style={{ marginTop: '10px' }} className={status.ok ? 'success' : 'error'}>{status.text}</p>}
      {error && <p style={{ marginTop: '10px' }} className="error">{error}</p>}
    </ResizableSection>
  )
}
