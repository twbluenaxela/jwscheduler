'use client';
import { fetchRetry } from '../lib/fetchRetry.mjs';
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { getToken } from '../lib/auth-context';
import { generateIcal, downloadIcal } from '../lib/icalExport';
import { resolveRowDate } from '../lib/cnDate.mjs';
import { OFFICE_OPTIONS, DEFAULT_OFFICE } from '../lib/appointments.mjs';

function useIsMobile() {
  const [isMobile, setIsMobile] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 720px)');
    const update = () => setIsMobile(mq.matches);
    update();
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, []);
  return isMobile;
}

const QUAL_OPTIONS = [
  '傳道與生活主席',
  '週末聚會主席',
  '守望台主持人',
  '禱告',
  '寶藏演講',
  '經文寶石',
  '經文朗讀',
  '傳道示範',
  '傳道演講',
  '傳道討論主持',
  '助手',
  '生活演講',
  '研經班主持',
  '研經班朗讀',
  '守望台朗讀',
  '公眾演講',
];

const ASSIGNMENT_INTERVAL_OPTIONS = [0, 1, 2, 3, 4, 5, 6, 9, 12, 18, 24];


// Prefers a row's stored isoDate; falls back to inferring a year from the
// year-less display string. Was a third private copy of that inference — see
// cnDate.mjs, which is now the only one.
function parseDateForCompare(rowOrStr) {
  return resolveRowDate(rowOrStr);
}

// A week's three programme sections. A cancelled (暫停) week carries no parts at
// all, and the API can omit an empty section, so this is the one place that
// knows the fallback — the same `?? []` rule the card itself uses.
function weekParts(week) {
  return [...(week.treasures ?? []), ...(week.ministry ?? []), ...(week.living ?? [])];
}

function collectRecentAssignments(name, midweekWeeks, weekendRows) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const items = [];

  midweekWeeks.forEach((week) => {
    const d = parseDateForCompare(week);
    if (!d || d >= today) return;
    if (week.chairman === name) items.push({ date: week.date, isoDate: week.isoDate, label: '主席', context: week.weekdayPill, _d: d });
    if (week.openPrayer === name) items.push({ date: week.date, isoDate: week.isoDate, label: '開始禱告', context: week.weekdayPill, _d: d });
    if (week.closePrayer === name) items.push({ date: week.date, isoDate: week.isoDate, label: '結束禱告', context: week.weekdayPill, _d: d });
    for (const part of weekParts(week)) {
      if (part.assign?.includes(name)) items.push({ date: week.date, isoDate: week.isoDate, label: part.title, context: week.weekdayPill, _d: d });
    }
  });

  weekendRows.forEach((row) => {
    if (row.type === 'event') return;
    const d = parseDateForCompare(row);
    if (!d || d >= today) return;
    if (row.speaker === name) items.push({ date: row.date, isoDate: row.isoDate, label: '公眾演講', context: row.topic, _d: d });
    if (row.chair === name) items.push({ date: row.date, isoDate: row.isoDate, label: '主席', context: row.topic, _d: d });
    if (row.wt === name) items.push({ date: row.date, isoDate: row.isoDate, label: '守望台主持', context: row.topic, _d: d });
    if (row.read === name) items.push({ date: row.date, isoDate: row.isoDate, label: '朗讀', context: row.topic, _d: d });
    if (row.host === name) items.push({ date: row.date, isoDate: row.isoDate, label: '招待', context: row.topic, _d: d });
  });

  return items
    .sort((a, b) => b._d - a._d)
    .map(({ _d, ...rest }) => rest);
}

function collectUpcomingAssignments(name, midweekWeeks, weekendRows) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const items = [];

  midweekWeeks.forEach((week) => {
    const d = parseDateForCompare(week);
    if (!d || d < today) return;
    if (week.chairman === name) items.push({ date: week.date, isoDate: week.isoDate, label: '主席', context: week.weekdayPill });
    if (week.openPrayer === name) items.push({ date: week.date, isoDate: week.isoDate, label: '開始禱告', context: week.weekdayPill });
    if (week.closePrayer === name) items.push({ date: week.date, isoDate: week.isoDate, label: '結束禱告', context: week.weekdayPill });
    for (const part of weekParts(week)) {
      if (part.assign?.includes(name)) items.push({ date: week.date, isoDate: week.isoDate, label: part.title, context: week.weekdayPill });
    }
  });

  weekendRows.forEach((row) => {
    if (row.type === 'event') return;
    const d = parseDateForCompare(row);
    if (!d || d < today) return;
    if (row.speaker === name) items.push({ date: row.date, isoDate: row.isoDate, label: '公眾演講', context: row.topic });
    if (row.chair === name) items.push({ date: row.date, isoDate: row.isoDate, label: '主席', context: row.topic });
    if (row.wt === name) items.push({ date: row.date, isoDate: row.isoDate, label: '守望台主持', context: row.topic });
    if (row.read === name) items.push({ date: row.date, isoDate: row.isoDate, label: '朗讀', context: row.topic });
    if (row.host === name) items.push({ date: row.date, isoDate: row.isoDate, label: '招待', context: row.topic });
  });

  return items;
}

function createBlankPerson(nextId) {
  return {
    id: `new-${nextId}`,
    name: `未命名人員 ${nextId}`,
    g: 'M',
    appt: DEFAULT_OFFICE,
    quals: [],
    assignmentNote: '',
    assignmentIntervalMonths: 0,
    recent: [],
  };
}

export default function PeoplePage({ people, setPeople, midweekWeeks = [], weekendRows = [], loading = false, congCode = 'jwscheduler', canEdit = true }) {
  const RECENT_DEFAULT = 3;
  async function calendarFeed(reset = false) {
    try {
      const token = await getToken();
      const url = `/api/people/${selectedPerson.id}/calendar-feed`;
      const headers = { Authorization: `Bearer ${token}` };
      if (reset) {
        const response = await fetchRetry(url, { method: 'DELETE', headers });
        if (!response.ok) throw new Error('無法重設連結');
      }
      const response = await fetchRetry(url, { method: 'POST', headers });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || '無法取得連結');
      await navigator.clipboard.writeText(data.page);
      alert('已複製行事曆連結，傳給本人打開即可加入。');
    } catch (error) { setError(error.message); }
  }


  const [query, setQuery] = useState('');
  const [groupFilter, setGroupFilter] = useState('all');
  const [selectedId, setSelectedId] = useState('');
  const [nextId, setNextId] = useState(1);
  const [error, setError] = useState('');
  const [localName, setLocalName] = useState('');
  const [showAllRecent, setShowAllRecent] = useState(false);
  const [showAllUpcoming, setShowAllUpcoming] = useState(false);
  const [serviceResult, setServiceResult] = useState({ personId: '', items: [] });
  const prevSelectedIdRef = useRef('');
  const writeChainRef = useRef(Promise.resolve());
  const isMobile = useIsMobile();

  const filteredPeople = useMemo(() => {
    return people.filter(person => (!query || person.name.includes(query)) && (groupFilter === 'all' || (groupFilter === 'none' ? !person.serviceGroup : person.serviceGroup === groupFilter)));
  }, [people, query, groupFilter]);

  // No auto-fallback: when nothing is selected, selectedPerson is undefined and
  // the detail card is hidden (the list recenters). Selection is explicit.
  const selectedPerson = people.find((person) => person.id === selectedId);

  // Viewers get exactly one Person from the API (themselves), so open that
  // detail automatically — there is nothing to choose from. Admins keep the
  // explicit click-to-select behaviour (including click-to-deselect).
  useEffect(() => {
    if (canEdit || people.length !== 1) return;
    setSelectedId(people[0].id);
  }, [canEdit, people]);

  // Sync localName and reset history expansion when the selected person changes
  useEffect(() => {
    const currentId = selectedPerson?.id ?? '';
    if (prevSelectedIdRef.current !== currentId) {
      prevSelectedIdRef.current = currentId;
      setLocalName(selectedPerson?.name ?? '');
      setShowAllRecent(false);
      setShowAllUpcoming(false);
    }
  });

  useEffect(() => {
    const personId = selectedPerson?.id;
    if (!canEdit || !personId || String(personId).startsWith('new-')) return;
    let active = true;
    async function loadServices() {
      try {
        const token = await getToken();
        const response = await fetchRetry(`/api/services/person/${personId}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!response.ok) return;
        const data = await response.json();
        if (active) setServiceResult({ personId, items: data.items });
      } catch {
        // The rest of the person details remain available if services fail.
      }
    }
    loadServices();
    return () => { active = false; };
  }, [selectedPerson?.id, selectedPerson?.serviceGroup, canEdit]);

  const upcoming = useMemo(() => {
    if (!selectedPerson?.name) return [];
    const meetings = collectUpcomingAssignments(selectedPerson.name, midweekWeeks, weekendRows);
    const services = serviceResult.personId === selectedPerson.id ? serviceResult.items : [];
    return [...meetings, ...services].sort((a, b) => {
      const aDate = resolveRowDate(a);
      const bDate = resolveRowDate(b);
      return (aDate - bDate) || (a.time || '').localeCompare(b.time || '');
    });
  }, [selectedPerson, midweekWeeks, weekendRows, serviceResult]);

  const recent = useMemo(() => {
    if (!selectedPerson?.name) return [];
    return collectRecentAssignments(selectedPerson.name, midweekWeeks, weekendRows);
  }, [selectedPerson, midweekWeeks, weekendRows]);

  // Serialize PATCHes so rapid edits (e.g. toggling several quals quickly) are
  // applied to the DB in order. We keep the optimistic local state as the source
  // of truth and do NOT overwrite it with the server response — an out-of-order
  // stale response was what made quals appear to "deselect on their own".
  function persistPerson(person, changes) {
    if (!person || String(person.id).startsWith('new-')) return Promise.resolve();
    const personId = person.id;
    const run = async () => {
      const token = await getToken();
      const res = await fetchRetry(`/api/people/${personId}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(changes),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || '儲存人員失敗');
      }
    };
    const result = writeChainRef.current.then(run, run);
    writeChainRef.current = result.catch(() => {});
    return result;
  }

  function updateSelected(changes) {
    if (!selectedPerson) return;
    setError('');
    setPeople((prev) => prev.map((person) => (person.id === selectedPerson.id ? { ...person, ...changes } : person)));
    persistPerson(selectedPerson, changes).catch((err) => setError(err.message));
  }

  function toggleQualification(qual) {
    if (!selectedPerson) return;
    const next = selectedPerson.quals.includes(qual)
      ? selectedPerson.quals.filter((item) => item !== qual)
      : [...selectedPerson.quals, qual];
    updateSelected({ quals: next });
  }

  function setGender(gender) {
    const allowed = OFFICE_OPTIONS[gender] ?? OFFICE_OPTIONS.M;
    const current = selectedPerson.appt && selectedPerson.appt !== '—' ? selectedPerson.appt : DEFAULT_OFFICE;
    updateSelected({
      g: gender,
      appt: allowed.includes(current) ? current : DEFAULT_OFFICE,
    });
  }

  async function deletePerson(person) {
    if (!person || String(person.id).startsWith('new-')) return;
    if (!window.confirm(`確定要刪除「${person.name}」嗎？此操作無法復原。`)) return;
    setError('');
    try {
      const token = await getToken();
      const res = await fetchRetry(`/api/people/${person.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '刪除人員失敗');
      setPeople((prev) => prev.filter((p) => p.id !== person.id));
      setSelectedId('');
    } catch (err) {
      setError(err.message);
    }
  }

  async function addPerson() {
    setError('');
    const names = new Set(people.map((person) => person.name));
    let candidateId = nextId;
    while (names.has(`未命名人員 ${candidateId}`)) candidateId += 1;

    const fresh = createBlankPerson(candidateId);
    setPeople((prev) => [fresh, ...prev]);
    setSelectedId(fresh.id);
    setNextId(candidateId + 1);
    setQuery('');
    try {
      const token = await getToken();
      const res = await fetchRetry('/api/people', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(fresh),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '新增人員失敗');
      setPeople((prev) => prev.map((person) => (person.id === fresh.id ? data.person : person)));
      setSelectedId(data.person.id);
    } catch (err) {
      setPeople((prev) => prev.filter((person) => person.id !== fresh.id));
      setError(err.message);
    }
  }

  const detailBody = selectedPerson ? (
    <>
      <div className="people-detail__head">
        <div>
          <div className="people-detail__name">{selectedPerson.name || '未命名人員'}</div>
          <div className="people-detail__meta">
            {selectedPerson.g === 'M' ? '弟兄' : '姊妹'} · {selectedPerson.appt || '—'}
          </div>
        </div>
        {canEdit && !String(selectedPerson.id).startsWith('new-') && (
          <button
            className="btn btn--danger btn--sm"
            onClick={() => deletePerson(selectedPerson)}
          >
            刪除
          </button>
        )}
      </div>

      {!canEdit ? (
        <div className="people-detail__form">
          <div className="settings-row">
            <span className="settings-row__label">性別</span>
            <span className="settings-row__val">{selectedPerson.g === 'M' ? '弟兄' : '姊妹'}</span>
          </div>
          <div className="settings-row">
            <span className="settings-row__label">職務</span>
            <span className="settings-row__val">{selectedPerson.appt || '—'}</span>
          </div>
          <div className="settings-row">
            <span className="settings-row__label">指派間隔</span>
            <span className="settings-row__val">
              {selectedPerson.assignmentIntervalMonths
                ? `至少 ${selectedPerson.assignmentIntervalMonths} 個月`
                : '一般輪替'}
            </span>
          </div>
          {selectedPerson.assignmentNote && (
            <div className="people-preference-note">{selectedPerson.assignmentNote}</div>
          )}
        </div>
      ) : (
      <div className="people-detail__form">
        <label className="field">
          <span className="field__label">姓名</span>
          <input
            className="field__input"
            value={localName}
            onChange={(e) => setLocalName(e.target.value)}
            onBlur={() => {
              if (localName !== selectedPerson.name) updateSelected({ name: localName });
            }}
            placeholder="輸入中文姓名"
          />
        </label>

        <label className="field">
          <span className="field__label">LINE ID</span>
          <input
            className="field__input field__input--mono"
            defaultValue={selectedPerson.lineUserId ?? ''}
            key={selectedPerson.id}
            onBlur={(e) => {
              const val = e.target.value.trim();
              if (val !== (selectedPerson.lineUserId ?? '')) updateSelected({ lineUserId: val });
            }}
            placeholder="U…（選填，用於推播通知）"
          />
        </label>

        <div className="field">
          <span className="field__label">性別</span>
          <div className="chips">
            <button
              className="chip"
              aria-pressed={selectedPerson.g === 'M' ? 'true' : 'false'}
              onClick={() => setGender('M')}
            >
              弟兄
            </button>
            <button
              className="chip"
              aria-pressed={selectedPerson.g === 'F' ? 'true' : 'false'}
              onClick={() => setGender('F')}
            >
              姊妹
            </button>
          </div>
        </div>

        <label className="field">
          <span className="field__label">職務</span>
          <select
            className="field__input field__select"
            value={selectedPerson.appt || DEFAULT_OFFICE}
            onChange={(e) => updateSelected({ appt: e.target.value })}
          >
            {OFFICE_OPTIONS[selectedPerson.g ?? 'M'].map((office) => (
              <option key={office} value={office}>{office}</option>
            ))}
          </select>
        </label>

        <label className="field"><span className="field__label">小組</span><select className="field__input field__select" value={selectedPerson.serviceGroup || ''} onChange={e => updateSelected({ serviceGroup: e.target.value || null })}><option value="">未分組</option>{['A','B','C','D','E'].map(g => <option key={g} value={g}>{g}組</option>)}</select></label>
        <label className="field"><span className="field__label">小組職務</span><select className="field__input field__select" value={selectedPerson.groupRole || ''} onChange={e => updateSelected({ groupRole: e.target.value || null })}><option value="">無</option><option value="overseer">小組監督</option><option value="assistant">小組助手</option></select></label>
        <label className="field">
          <span className="field__label">建議指派間隔</span>
          <select
            className="field__input field__select"
            value={selectedPerson.assignmentIntervalMonths ?? 0}
            onChange={(e) => updateSelected({ assignmentIntervalMonths: Number(e.target.value) })}
          >
            {ASSIGNMENT_INTERVAL_OPTIONS.map((months) => (
              <option key={months} value={months}>
                {months === 0 ? '一般輪替' : `至少 ${months} 個月一次`}
              </option>
            ))}
          </select>
          <small className="field__hint">間隔內仍可指派，但會排在其他合資格人選之後。</small>
        </label>

        <label className="field">
          <span className="field__label">指派備註</span>
          <textarea
            className="field__input field__textarea"
            defaultValue={selectedPerson.assignmentNote ?? ''}
            key={`assignment-note-${selectedPerson.id}`}
            onBlur={(e) => {
              const value = e.target.value.trim();
              if (value !== (selectedPerson.assignmentNote ?? '')) updateSelected({ assignmentNote: value });
            }}
            maxLength={500}
            rows={3}
            placeholder="例如：工作輪班，盡量五個月才安排一次"
          />
        </label>
      </div>
      )}

      <div className="people-detail__section">
        <div className="people-detail__section-head">
          <span>資格</span>
          {canEdit && <small>點選切換</small>}
        </div>
        <div className="chips people-quals">
          {canEdit ? QUAL_OPTIONS.map((qual) => (
            <button
              key={qual}
              className="chip"
              aria-pressed={selectedPerson.quals.includes(qual) ? 'true' : 'false'}
              onClick={() => toggleQualification(qual)}
            >
              {qual}
            </button>
          )) : (
            selectedPerson.quals.length
              ? selectedPerson.quals.map((qual) => <span key={qual} className="qual">{qual}</span>)
              : <span className="people-empty people-empty--compact">未設定資格</span>
          )}
        </div>
      </div>

      <div className="people-detail__section">
        <div className="people-detail__section-head">
          <span>近期指派</span>
        </div>
        <div className="timeline">
          {recent.length ? (
            <>
              {(showAllRecent ? recent : recent.slice(0, RECENT_DEFAULT)).map((item, index) => (
                <div key={`${item.date}-${item.label}-${index}`} className="timeline__row">
                  <span className="timeline__date">{item.date}</span>
                  <span className="timeline__main">
                    <b>{item.label}</b>
                    <small>{item.context}</small>
                  </span>
                </div>
              ))}
              {recent.length > RECENT_DEFAULT && (
                <button
                  className="timeline__expand"
                  onClick={() => setShowAllRecent((v) => !v)}
                >
                  {showAllRecent
                    ? '▲ 收起'
                    : `＋ ${recent.length - RECENT_DEFAULT} 筆更多記錄`}
                </button>
              )}
            </>
          ) : (
            <div className="people-empty people-empty--compact">目前沒有過去的指派記錄。</div>
          )}
        </div>
      </div>

      <div className="people-detail__section">
        <div className="people-detail__section-head">
          <span>未來安排</span>
          {canEdit && selectedPerson && !String(selectedPerson.id).startsWith('new-') && (
            <span>行事曆訂閱：
              <button className="btn btn--sm btn--ghost" onClick={() => calendarFeed()}>複製行事曆連結</button>
              <button className="btn btn--sm btn--ghost" onClick={() => calendarFeed(true)}>重設連結</button>
            </span>
          )}
          {upcoming.length > 0 && (
            <button
              className="btn btn--sm btn--ghost"
              onClick={() => {
                const ical = generateIcal(upcoming, selectedPerson.name, congCode);
                downloadIcal(ical, `${selectedPerson.name}-schedule.ics`);
              }}
            >↓ iCal ({upcoming.length})</button>
          )}
        </div>
        <div className="timeline">
          {upcoming.length ? (showAllUpcoming ? upcoming : upcoming.slice(0, RECENT_DEFAULT)).map((item, index) => (
            <div key={`${item.isoDate || item.date}-${item.label}-${index}`} className={`timeline__row${item.category ? ' timeline__row--service' : ''}`}>
              <span className="timeline__date">{item.date || `${Number(item.isoDate.slice(5, 7))}/${Number(item.isoDate.slice(8, 10))}`}</span>
              <span className="timeline__main">
                <b>{item.label}</b>
                {item.category && <small className="timeline__service-tag">{item.category.name}</small>}
                <small>{[item.time, item.context].filter(Boolean).join(' · ')}</small>
              </span>
            </div>
          )) : (
            <div className="people-empty people-empty--compact">目前沒有排定的未來項目。</div>
          )}
        </div>
        {upcoming.length > RECENT_DEFAULT && <button className="btn btn--sm btn--ghost" onClick={() => setShowAllUpcoming(!showAllUpcoming)}>{showAllUpcoming ? '收合' : `顯示全部（${upcoming.length}）`}</button>}
      </div>
    </>
  ) : (
    <div className="people-empty">
      選擇一位人員來查看與編輯資料。
    </div>
  );

  return (
    <section>
      <div className="wide-grid">
      <div className="people-header page-bar">
        <div className="page-bar__id">
          <span className="page-bar__title">人員</span>
          <span className="page-bar__meta">共 {people.length} 位</span>
        </div>

        <div className="page-bar__actions">
          {canEdit && (
            <button className="btn btn--primary" aria-label="新增人員" onClick={addPerson}>
              ＋ 新增
            </button>
          )}
        </div>

        {canEdit && (
          <div className="people-tools page-filters">
            <div className="search">
              <span className="search__ic">⌕</span>
              <input
                placeholder="搜尋姓名…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
            <select className="settings-role-select" aria-label="小組篩選" value={groupFilter} onChange={e => setGroupFilter(e.target.value)}><option value="all">全部小組</option>{['A','B','C','D','E'].map(g => <option key={g} value={g}>{g}組</option>)}<option value="none">未分組</option></select>
          </div>
        )}
      </div>

      {error && <div className="imp-error">{error}</div>}

      {(loading || (canEdit && (query || people.length === 0))) && (
        <div className="people-subtitle">
          {loading ? (
            <span>正在載入會眾人員資料…</span>
          ) : query ? (
            <span>搜尋「{query}」· 找到 {filteredPeople.length} 位</span>
          ) : (
            <span>目前這個會眾還沒有建立人員資料。</span>
          )}
        </div>
      )}

      <div className={`people-layout${selectedPerson ? '' : ' people-layout--solo'}`}>
        <div className="people-list">
          {filteredPeople.length > 0 ? filteredPeople.map((person) => (
            <Fragment key={person.id}>
            <button
              className={`person${selectedPerson?.id === person.id ? ' is-selected' : ''}`}
              onClick={() => setSelectedId((id) => (id === person.id ? '' : person.id))}
            >
              <span className={`avatar ${person.g === 'M' ? 'g-m' : 'g-f'}`}>
                {person.name.slice(0, 1) || '＋'}
              </span>
              <div className="person__body">
                <div className="person__top">
                  <span className="person__name">{person.name || '未命名人員'}</span>
                  <span className={`g-badge ${person.g === 'M' ? 'g-m' : 'g-f'}`}>
                    {person.g === 'M' ? '弟兄' : '姊妹'}
                  </span>
                  {person.serviceGroup && <span className="settings-badge">{person.serviceGroup}組</span>}
                  {person.appt && person.appt !== '—' && <span className="appt">{person.appt}</span>}
                  {person.assignmentIntervalMonths > 0 && (
                    <span className="preference-tag">間隔 {person.assignmentIntervalMonths} 個月</span>
                  )}
                </div>
                {person.assignmentNote && <div className="person__note">{person.assignmentNote}</div>}
                <div className="quals">
                  {person.quals.slice(0, 4).map((qual) => (
                    <span key={qual} className="qual">{qual}</span>
                  ))}
                </div>
              </div>
              <span className="ov-caret">›</span>
            </button>
            {isMobile && selectedPerson?.id === person.id && (
              <aside className="people-detail people-detail--inline">{detailBody}</aside>
            )}
            </Fragment>
          )) : (
            <div className="people-empty">
              {canEdit
                ? '沒有符合條件的人員。'
                : '找不到與您帳號名稱相符的成員，請聯絡管理員確認您的姓名是否與人員名單一致。'}
            </div>
          )}
        </div>

        {!isMobile && selectedPerson && (
          <aside className="people-detail">{detailBody}</aside>
        )}
      </div>
      </div>
    </section>
  );
}
