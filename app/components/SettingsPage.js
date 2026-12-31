'use client';
import { fetchRetry } from '../lib/fetchRetry.mjs';
import { useState, useEffect } from 'react';
import { useAuth, getToken } from '../lib/auth-context';
import { syncWeeksToDrive } from '../lib/driveSync';
import { signOut } from 'firebase/auth';
import { auth } from '../lib/firebase-client';
import { readTheme, saveTheme } from '../lib/theme.mjs';

const DAY_SHORT = ['一','二','三','四','五','六','日'];

function addException(list, defaults) {
  return [...list, { id: Date.now(), fromMonth: 1, fromDay: 1, toMonth: 12, toDay: 31, dayOffset: defaults.dayOffset, time: defaults.time }];
}

export default function SettingsPage({ congSettings, setCongSettings, onReapplySchedule, existingWeeks = [], getAssign }) {
  const { dbUser, setDbUser } = useAuth();
  const [cong, setCong] = useState(null);
  const [mcpTokens, setMcpTokens] = useState([]);
  const [mcpName, setMcpName] = useState('我的 AI 助理');
  const [mcpUrl, setMcpUrl] = useState('');
  const [mcpError, setMcpError] = useState('');
  const canUseMcp = ['ADMIN', 'SYSADMIN'].includes(dbUser?.role) || dbUser?.canLiterature;
  async function mcpRequest(path, options = {}) {
    const token = await getToken();
    const res = await fetchRetry(path, { ...options, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '操作失敗');
    return data;
  }
  async function loadMcpTokens() {
    try { setMcpTokens((await mcpRequest('/api/mcp-tokens')).tokens); }
    catch (error) { setMcpError(error.message); }
  }
  useEffect(() => { if (canUseMcp) loadMcpTokens(); }, [canUseMcp]);
  async function createMcpToken() {
    try {
      const data = await mcpRequest('/api/mcp-tokens', { method: 'POST', body: JSON.stringify({ name: mcpName }) });
      setMcpUrl(data.url);
      setMcpError('');
      await loadMcpTokens();
    } catch (error) { setMcpError(error.message); }
  }
  async function revokeMcpToken(id) {
    if (!window.confirm('確定撤銷這個連結？')) return;
    try { await mcpRequest(`/api/mcp-tokens/${id}`, { method: 'DELETE' }); await loadMcpTokens(); }
    catch (error) { setMcpError(error.message); }
  }
  const [members, setMembers] = useState([]);
  const [saving, setSaving] = useState(false);
  const [saveStatus, setSaveStatus] = useState(''); // '' | 'ok' | 'err'
  const [copied, setCopied] = useState(false);
  const [nameEdit, setNameEdit] = useState('');
  const [displayNameEdit, setDisplayNameEdit] = useState(dbUser?.displayName ?? '');
  const [nameSaving, setNameSaving] = useState(false);
  const [nameStatus, setNameStatus] = useState(''); // '' | 'ok' | 'err'
  const [theme, setTheme] = useState(readTheme);

  const [driveSyncing, setDriveSyncing] = useState(false);
  const [driveResult, setDriveResult] = useState(null); // { ok, msg, results }

  const isAdmin = dbUser?.role === 'ADMIN' || dbUser?.role === 'SYSADMIN';

  useEffect(() => {
    loadSettings();
  }, []);

  async function loadSettings() {
    if (!isAdmin) return; // settings (invite/members/schedule) are admin-only
    try {
      const token = await getToken();
      const res = await fetchRetry('/api/congregations/settings', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        const { congregation } = await res.json();
        setCong(congregation);
        setMembers(congregation.users ?? []);
        setNameEdit(congregation.name ?? '');
        setDisplayNameEdit(dbUser?.displayName ?? '');
        // Sync congSettings from DB
        setCongSettings({
          dayOffset: congregation.meetingDayOffset ?? 2,
          time: congregation.meetingTime ?? '19:30',
          exceptions: congregation.exceptions ?? [],
        });
      }
    } catch {}
  }

  async function saveSchedule() {
    setSaving(true);
    setSaveStatus('');
    try {
      const token = await getToken();
      const res = await fetchRetry('/api/congregations/settings', {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: nameEdit,
          meetingDayOffset: congSettings.dayOffset,
          meetingTime: congSettings.time,
          exceptions: congSettings.exceptions ?? [],
        }),
      });
      setSaveStatus(res.ok ? 'ok' : 'err');
      if (res.ok) setTimeout(() => setSaveStatus(''), 3000);
    } catch {
      setSaveStatus('err');
    } finally {
      setSaving(false);
    }
  }

  async function saveDisplayName() {
    if (!displayNameEdit.trim()) return;
    setNameSaving(true);
    setNameStatus('');
    try {
      const token = await getToken();
      const res = await fetchRetry('/api/users/me', {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName: displayNameEdit }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setDbUser((prev) => ({ ...prev, displayName: data.user.displayName }));
      setNameStatus('ok');
      setTimeout(() => setNameStatus(''), 3000);
    } catch {
      setNameStatus('err');
    } finally {
      setNameSaving(false);
    }
  }

  async function syncDrive() {
    setDriveSyncing(true);
    setDriveResult(null);
    try {
      const results = await syncWeeksToDrive(existingWeeks, getAssign);
      const created = results.filter((r) => r.action === 'created').length;
      const updated = results.filter((r) => r.action === 'updated').length;
      setDriveResult({
        ok: true,
        msg: `已同步 ${results.length} 個月（新增 ${created}、更新 ${updated}）`,
        results,
      });
    } catch (err) {
      setDriveResult({ ok: false, msg: err?.message || '同步失敗', results: [] });
    } finally {
      setDriveSyncing(false);
    }
  }

  function copyCode() {
    if (!cong?.code) return;
    navigator.clipboard.writeText(cong.code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  }

  async function changeRole(userId, role) {
    try {
      const token = await getToken();
      const res = await fetchRetry('/api/congregations/members', {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId, role }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setMembers((prev) => prev.map((m) => (m.id === userId ? { ...m, role } : m)));
    } catch (err) {
      window.alert(err.message || '變更角色失敗');
    }
  }

  async function changeLiterature(userId, canLiterature) {
    try {
      const token = await getToken();
      const res = await fetchRetry('/api/congregations/members', { method: 'PATCH', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ userId, canLiterature }) });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setMembers(prev => prev.map(m => m.id === userId ? { ...m, canLiterature: data.user.canLiterature } : m));
      if (userId === dbUser?.id) setDbUser(prev => ({ ...prev, canLiterature: data.user.canLiterature }));
    } catch (err) { window.alert(err.message || '變更書刊權限失敗'); }
  }

  const roleLabel = (r) => (r === 'SYSADMIN' ? '系統管理員' : r === 'ADMIN' ? '管理員' : '檢視者');

  const profileCard = (
    <>
      <h3 className="settings-h" style={{ marginBottom: 10 }}>我的資訊</h3>
      <div className="settings-card">
        <div className="settings-row">
          <span className="settings-row__label">顯示名稱</span>
          <input
            className="settings-input"
            value={displayNameEdit}
            onChange={(e) => setDisplayNameEdit(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && saveDisplayName()}
            placeholder="輸入你的姓名"
          />
        </div>
        <div className="settings-row">
          <span className="settings-row__label">電子郵件</span>
          <span className="settings-row__val">{dbUser?.email}</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 12 }}>
          <button className="btn btn--primary" onClick={saveDisplayName} disabled={nameSaving || !displayNameEdit.trim()}>
            {nameSaving ? '儲存中…' : '儲存名稱'}
          </button>
          {nameStatus === 'ok' && <span className="settings-save-ok">✓ 已儲存</span>}
          {nameStatus === 'err' && <span className="settings-save-err">儲存失敗，請重試</span>}
        </div>
      </div>
      <h3 className="settings-h" style={{ marginTop: 20 }}>外觀</h3>
      <div className="settings-card">
        <div className="settings-theme" role="group" aria-label="外觀">
          {[['system', '跟隨系統'], ['light', '淺色'], ['dark', '深色']].map(([value, label]) => (
            <button key={value} type="button" className="chip" aria-pressed={theme === value}
              onClick={() => { saveTheme(value); setTheme(value); }}>{label}</button>
          ))}
        </div>
      </div>
    </>
  );

  return (
    <section>
      <div className="toolbar">
        <span className="toolbar__title">設定</span>
        <button className="btn" onClick={() => signOut(auth)}>登出</button>
      </div>

      {/* Viewers: just profile + their role */}
      {!isAdmin && (
        <div style={{ maxWidth: 480 }}>
          {profileCard}
          <div className="settings-card" style={{ marginTop: 16 }}>
            <div className="settings-row">
              <span className="settings-row__label">你的身份</span>
              <span className="settings-badge">{roleLabel(dbUser?.role)}</span>
            </div>
            <p className="settings-hint" style={{ marginTop: 8 }}>你是唯讀檢視者，編排權限由管理員授予。</p>
          </div>
        </div>
      )}

      {/* ── Admin: profile + congregation (left) · schedule (top-right) · members ── */}
      {isAdmin && (<>
      <div className="settings-grid">
        <div className="settings-section">
          {profileCard}
          <h3 className="settings-h" style={{ marginTop: 20 }}>會眾資訊</h3>
          <div className="settings-card">
            <div className="settings-row">
              <span className="settings-row__label">會眾名稱</span>
              <input className="settings-input" value={nameEdit} onChange={e => setNameEdit(e.target.value)} />
            </div>
          </div>

          {/* Share code — others join (read-only) by entering this code at sign-in */}
          <h3 className="settings-h" style={{ marginTop: 20 }}>邀請檢視者</h3>
          <div className="settings-card settings-invite">
            <div className="settings-invite__url settings-row__val--mono">{cong?.code || '載入中…'}</div>
            <button className="btn btn--primary" onClick={copyCode} disabled={!cong?.code}>
              {copied ? '已複製！' : '複製代碼'}
            </button>
          </div>
          <p className="settings-hint">將此會眾代碼分享給他人，登入後輸入即可以唯讀身份檢視安排。編排權限由管理員在下方成員列表授予。</p>
        </div>

        {/* ── Meeting schedule ── */}
        <div className="settings-section">
          <h3 className="settings-h">聚會排程設定</h3>
          <div className="settings-card">
            <div className="cong-settings__label">預設平日聚會</div>
            <div className="cong-settings__row" style={{ marginTop: 8 }}>
              <div className="cong-settings__days">
                {DAY_SHORT.map((d, i) => (
                  <button key={i}
                    className={`cong-day-btn${congSettings.dayOffset === i ? ' is-active' : ''}`}
                    onClick={() => setCongSettings(s => ({ ...s, dayOffset: i }))}>
                    {d}
                  </button>
                ))}
              </div>
              <input className="cong-settings__time" type="time"
                value={congSettings.time}
                onChange={e => setCongSettings(s => ({ ...s, time: e.target.value }))} />
            </div>

            {(congSettings.exceptions ?? []).length > 0 && (
              <div className="cong-exc-list" style={{ marginTop: 12 }}>
                {congSettings.exceptions.map(exc => (
                  <div key={exc.id} className="cong-exc">
                    <span className="cong-exc__label">從</span>
                    <input className="cong-exc__num" type="number" min="1" max="12" value={exc.fromMonth}
                      onChange={e => setCongSettings(s => ({ ...s, exceptions: s.exceptions.map(x => x.id === exc.id ? { ...x, fromMonth: +e.target.value } : x) }))} />
                    <span className="cong-exc__label">月</span>
                    <input className="cong-exc__num" type="number" min="1" max="31" value={exc.fromDay}
                      onChange={e => setCongSettings(s => ({ ...s, exceptions: s.exceptions.map(x => x.id === exc.id ? { ...x, fromDay: +e.target.value } : x) }))} />
                    <span className="cong-exc__label">日 至</span>
                    <input className="cong-exc__num" type="number" min="1" max="12" value={exc.toMonth}
                      onChange={e => setCongSettings(s => ({ ...s, exceptions: s.exceptions.map(x => x.id === exc.id ? { ...x, toMonth: +e.target.value } : x) }))} />
                    <span className="cong-exc__label">月</span>
                    <input className="cong-exc__num" type="number" min="1" max="31" value={exc.toDay}
                      onChange={e => setCongSettings(s => ({ ...s, exceptions: s.exceptions.map(x => x.id === exc.id ? { ...x, toDay: +e.target.value } : x) }))} />
                    <span className="cong-exc__label">改為</span>
                    <div className="cong-settings__days">
                      {DAY_SHORT.map((d, i) => (
                        <button key={i}
                          className={`cong-day-btn cong-day-btn--sm${exc.dayOffset === i ? ' is-active' : ''}`}
                          onClick={() => setCongSettings(s => ({ ...s, exceptions: s.exceptions.map(x => x.id === exc.id ? { ...x, dayOffset: i } : x) }))}>
                          {d}
                        </button>
                      ))}
                    </div>
                    <input className="cong-settings__time" type="time" value={exc.time}
                      onChange={e => setCongSettings(s => ({ ...s, exceptions: s.exceptions.map(x => x.id === exc.id ? { ...x, time: e.target.value } : x) }))} />
                    <button className="cong-exc__del"
                      onClick={() => setCongSettings(s => ({ ...s, exceptions: s.exceptions.filter(x => x.id !== exc.id) }))}>✕</button>
                  </div>
                ))}
              </div>
            )}

            <div className="cong-settings__actions" style={{ marginTop: 12 }}>
              <button className="btn btn--ghost"
                onClick={() => setCongSettings(s => ({ ...s, exceptions: addException(s.exceptions ?? [], s) }))}>
                + 新增例外期間
              </button>
              {existingWeeks.some(w => w.weekStart) && (
                <button className="btn btn--ghost" onClick={onReapplySchedule}>
                  重新套用至所有週次
                </button>
              )}
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 14 }}>
            <button className="btn btn--primary" onClick={saveSchedule} disabled={saving}>
              {saving ? '儲存中…' : '儲存設定'}
            </button>
            {saveStatus === 'ok' && <span className="settings-save-ok">✓ 已儲存</span>}
            {saveStatus === 'err' && <span className="settings-save-err">儲存失敗，請重試</span>}
          </div>
        </div>
      </div>

      {/* ── Google Drive sync (sysadmin only) ── */}
      {dbUser?.role === 'SYSADMIN' && (<>
      <h3 className="settings-h" style={{ marginTop: 20 }}>Google Drive 同步</h3>
      <div className="settings-card">
        <p className="settings-hint" style={{ marginTop: 0 }}>
          將每月課表自動上傳至 Google Drive 資料夾（每月一個 XLSX，重複執行不會產生重複檔案）。
          登入時會自動同步；也可手動觸發。
        </p>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 10, flexWrap: 'wrap' }}>
          <button className="btn btn--primary" onClick={syncDrive} disabled={driveSyncing || !existingWeeks?.length}>
            {driveSyncing ? '同步中…' : '立即同步'}
          </button>
          {driveResult && (
            <span className={driveResult.ok ? 'settings-save-ok' : 'settings-save-err'}>
              {driveResult.ok ? '✓ ' : ''}{driveResult.msg}
            </span>
          )}
        </div>
        {driveResult?.results?.length > 0 && (
          <ul style={{ marginTop: 10, fontSize: 13, color: 'var(--text-2)', paddingLeft: 18 }}>
            {driveResult.results.map((r) => (
              <li key={r.id}>{r.name} — {r.action === 'created' ? '已新增' : '已更新'}</li>
            ))}
          </ul>
        )}
        {!process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID && (
          <p className="settings-hint" style={{ marginTop: 8, color: 'var(--special)' }}>
            尚未設定 NEXT_PUBLIC_GOOGLE_CLIENT_ID，同步功能停用。
          </p>
        )}
      </div>

      </>)}

      {/* ── Members ── */}
      <h3 className="settings-h" style={{ marginTop: 28 }}>成員列表</h3>
      <div className="settings-members">
        {members.map(m => (
          <div key={m.id} className="settings-member">
            <div className="settings-member__avatar">{(m.displayName || m.email)?.[0]?.toUpperCase()}</div>
            <div className="settings-member__info">
              <div className="settings-member__name">{m.displayName || m.email} {m.canLiterature && <span className="settings-badge">書刊</span>}</div>
              {m.displayName && m.email && <div className="settings-member__email">{m.email}</div>}
            </div>
            {isAdmin && <label className="lit-permission"><input type="checkbox" checked={!!m.canLiterature} onChange={e => changeLiterature(m.id, e.target.checked)} /> 書刊</label>}
            {isAdmin && m.id !== dbUser?.id && m.role !== 'SYSADMIN' ? (
              <select
                className="settings-role-select"
                value={m.role === 'ADMIN' ? 'ADMIN' : 'VIEWER'}
                onChange={(e) => changeRole(m.id, e.target.value)}
                aria-label={`${m.displayName || m.email} 的角色`}
              >
                <option value="ADMIN">管理員</option>
                <option value="VIEWER">檢視者</option>
              </select>
            ) : (
              <span className={`settings-badge ${(m.role === 'ADMIN' || m.role === 'SYSADMIN') ? 'settings-badge--admin' : ''}`}>
                {roleLabel(m.role)}
              </span>
            )}
          </div>
        ))}
      </div>
      </>)}
      {canUseMcp && <div className="settings-mcp">
        <h3 className="settings-h">Claude／Gemini 連線</h3>
        <p>用 Claude 或 Gemini 語音或文字管理書刊與聚會委派。建議每個 AI 各建一個連結，方便分別撤銷。</p>
        <p>Claude：設定 → 連接器 → 新增自訂連接器，貼上連結。</p>
        <p>Gemini：用瀏覽器開啟 gemini.google.com/customize/connectors → + Custom，貼上連結；若詢問驗證方式，選「No authentication」。對話時輸入 @ 選取此連接器。</p>
        {mcpTokens.map((item) => <div className="settings-mcp__row" key={item.id}>
          <span>{item.name} · {item.prefix}… · 建立 {new Date(item.createdAt).toLocaleDateString('zh-TW')}
            {' · '}最後使用 {item.lastUsedAt ? new Date(item.lastUsedAt).toLocaleString('zh-TW') : '尚未使用'}
            {item.revokedAt && ' · 已撤銷'}</span>
          {!item.revokedAt && <button type="button" onClick={() => revokeMcpToken(item.id)}>撤銷</button>}
        </div>)}
        <div className="settings-mcp__row">
          <input aria-label="連結名稱" value={mcpName} onChange={(event) => setMcpName(event.target.value)} />
          <button type="button" onClick={createMcpToken}>建立連結</button>
        </div>
        {mcpUrl && <div>
          <p>這個連結等同密碼，只會顯示一次，請勿分享</p>
          <div className="settings-mcp__row">
            <input aria-label="AI 連結" readOnly value={mcpUrl} />
            <button type="button" onClick={() => navigator.clipboard.writeText(mcpUrl)}>複製</button>
          </div>
        </div>}
        {mcpError && <p role="alert">{mcpError}</p>}
      </div>}
    </section>
  );
}
