import { useCallback, useEffect, useState } from 'react'

// B26.1 — the Members panel (admin).
//
// A collapsible section where the owner can:
//   • See all users (username, email, joined date, access toggles).
//   • Add a user manually (username + email).
//   • Update a user's email / add extra emails.
//   • Flip base toggle per member (ON/OFF).
//   • Flip exclusive toggle per member (ON/OFF).
//   • Delete an account.
//
// Data:
//   • GET    /api/admin/members               → { archiveId, members: [...] }
//   • POST   /api/admin/members               → { success, member }
//   • PUT    /api/admin/members/:id           → { success, member }
//   • PUT    /api/admin/members/:id/toggles   → { success, access }
//   • DELETE /api/admin/members/:id           → { success }

export default function MembersPanel({ csrfToken }) {
  const [members, setMembers] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState(null) // { ok, text }
  const [collapsed, setCollapsed] = useState(false)

  // Add-user form state.
  const [addUsername, setAddUsername] = useState('')
  const [addEmail, setAddEmail] = useState('')

  // Per-member extra-emails input (keyed by member id).
  const [extraEmailInputs, setExtraEmailInputs] = useState({})

  const load = useCallback(async () => {
    setError(null)
    try {
      const res = await fetch('/api/admin/members', { headers: { Accept: 'application/json' } })
      if (!res.ok) { setError(`members endpoint answered ${res.status}`); return }
      const data = await res.json()
      setMembers(data.members || [])
    } catch (err) {
      setError(err.message)
    }
  }, [])

  useEffect(() => { load() }, [load])

  const flash = (ok, text) => setStatus({ ok, text })

  // ---- add a user ----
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

  // ---- update emails for a member ----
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

  // ---- flip a toggle ----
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

  // ---- delete a member ----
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

  // ---- render ----
  if (members === null) {
    if (error) {
      return (
        <section>
          <h2>Members <span className="muted" style={{ fontWeight: 400 }}>— B26.1</span></h2>
          <div className="panel panel--warn">
            <p className="error" style={{ marginTop: 0 }}>Couldn't load members.</p>
            <p className="muted">{error}</p>
            <p><button onClick={() => load()}>Try again</button></p>
          </div>
        </section>
      )
    }
    return <p className="muted">Loading members…</p>
  }

  return (
    <section>
      <h2 style={{ marginBottom: '4px', cursor: 'pointer' }} onClick={() => setCollapsed(c => !c)}>
        Members
        <span className="muted" style={{ fontWeight: 400 }}> — B26.1 (add/remove users, flip toggles)</span>
        <span style={{ marginLeft: '8px', fontSize: '0.85em' }}>{collapsed ? '▸' : '▾'}</span>
      </h2>
      <p className="muted" style={{ marginTop: '4px' }}>
        See all users, add users manually, flip base/exclusive toggles, add extra emails, or delete accounts.
      </p>

      {!collapsed && (
        <>
          {/* ---- add a user ---- */}
          <div className="panel" style={{ marginTop: '14px' }}>
            <p style={{ marginTop: 0, fontWeight: 600 }}>Add a user</p>
            <div className="row">
              <input
                type="text"
                value={addUsername}
                onChange={e => setAddUsername(e.target.value)}
                placeholder="username"
                style={{ flex: 1, minWidth: '120px' }}
              />
              <input
                type="email"
                value={addEmail}
                onChange={e => setAddEmail(e.target.value)}
                placeholder="email@example.com"
                style={{ flex: 2, minWidth: '180px' }}
              />
              <button onClick={addUser} disabled={busy}>Add</button>
            </div>
            <p className="muted" style={{ marginBottom: 0, marginTop: '6px' }}>
              For members who signed up on Ko-fi/Patreon/FanSky but haven't registered on the site.
            </p>
          </div>

          {/* ---- member list ---- */}
          {members.length === 0 ? (
            <p className="muted" style={{ marginTop: '12px' }}>No users yet. Add one above.</p>
          ) : (
            <div style={{ marginTop: '14px' }}>
              {members.map(m => {
                const acc = m.access
                const extraVal = extraEmailInputs[m.id] || ''
                return (
                  <div key={m.id} className="panel" style={{ marginTop: '10px', padding: '12px 14px' }}>
                    <div className="row" style={{ justifyContent: 'space-between' }}>
                      <div>
                        <strong>{m.username}</strong>
                        <span className="muted"> — {m.email || '(no email)'}</span>
                        {m.memberSince && <span className="muted" style={{ marginLeft: '6px' }}>· joined {new Date(m.memberSince).toLocaleDateString()}</span>}
                      </div>
                      <div className="row">
                        {/* base toggle */}
                        <button
                          className={`preview-toggle ${acc && acc.base ? 'preview-toggle--on' : ''}`}
                          onClick={() => flipToggle(m, 'base')}
                          disabled={busy}
                          title="Base access (layer 2)"
                        >
                          base {acc && acc.base ? 'ON' : 'OFF'}
                        </button>
                        {/* exclusive toggle */}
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

                    {/* extra emails */}
                    <div className="row" style={{ marginTop: '8px' }}>
                      <span className="muted" style={{ fontSize: '0.9em' }}>Extra emails:</span>
                      <input
                        type="text"
                        value={extraVal}
                        onChange={e => setExtraEmailInputs(prev => ({ ...prev, [m.id]: e.target.value }))}
                        placeholder="comma-separated emails"
                        style={{ flex: 2, minWidth: '160px' }}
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

                    {/* exclusive grant timestamp (if set) */}
                    {acc && acc.lastExclusiveGrantedAt && (
                      <p className="muted" style={{ marginTop: '6px', fontSize: '0.85em' }}>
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

      {status && <p style={{ marginTop: '10px' }} className={status.ok ? 'success' : 'error'}>{status.text}</p>}
      {error && <p style={{ marginTop: '10px' }} className="error">{error}</p>}
    </section>
  )
}
