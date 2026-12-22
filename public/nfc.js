'use strict';
// Management of attendance by NFC stickers. Uses the helpers of app.js.

const nfcState = { tab: 'day', date: null, week: null };
const NFC_RESULT = { unknown: 'מדבקה לא מוכרת', rejected: 'תלמיד לא בניסוי', closed: 'אין פעילות פתוחה' };
const NFC_ANSWER = { present: 'נקלט בזמן', late: 'נקלט באיחור', already: 'כבר דווח', assign: 'נקראה לשיוך', ...NFC_RESULT };
const nfcTime = iso => iso ? new Date(iso).toLocaleString('he-IL', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Jerusalem' }) : '';

async function adminNfc() {
  clearTimeout(adminNfc.poll);
  const d = await api('/api/admin/nfc');
  const tabs = [['day', 'נוכחות'], ['tags', 'שיוך מדבקות'], ['compare', 'השוואה למורים'], ['stations', 'עמדות']];
  if (isAdmin()) tabs.push(['items', 'פעילויות ושעות'], ['pilot', 'קבוצת הניסוי']);
  if (!tabs.some(([k]) => k === nfcState.tab)) nfcState.tab = 'day';
  const main = shell(`<h1>מדבקות NFC</h1>
    <p class="sub">${nfcStatusLine(d)}</p>
    <div class="tabs nfc-tabs">${tabs.map(([k, t]) => `<a href="#" data-tab="${k}" class="${k === nfcState.tab ? 'active' : ''}">${t}</a>`).join('')}</div>
    <div id="nfc" class="nfc"></div>`);
  main.querySelectorAll('[data-tab]').forEach(a => a.onclick = ev => { ev.preventDefault(); nfcState.tab = a.dataset.tab; adminNfc(); });
  const views = { day: nfcDay, tags: nfcTags, compare: nfcCompare, stations: nfcStations, items: nfcItems, pilot: nfcPilot };
  await views[nfcState.tab](main.querySelector('#nfc'), d);
}

function nfcStatusLine(d) {
  if (!d.students.length) return 'עדיין לא נבחרה קבוצת ניסוי.';
  const live = d.students.filter(s => s.nfc_from && s.nfc_from <= d.today).length;
  const next = d.students.find(s => s.nfc_from > d.today)?.nfc_from;
  const n = `${d.students.length} תלמידים בניסוי`;
  if (live === d.students.length) return `${n}. המדבקות מעניקות נקודות.`;
  if (next) return `${n}. המדבקות יעניקו נקודות מיום ראשון ${shortDate(next)}.`;
  return live ? `${n}. אצל ${live} מהם המדבקות מעניקות נקודות, והשאר בהרצה.` : `${n}. הרצה: הנוכחות נרשמת, והנקודות לא משתנות.`;
}

const nfcRun = fn => async (...a) => { try { await fn(...a); } catch (err) { toast(err.message, 5000); } };

// ---------- attendance of a day ----------

async function nfcDay(box, d) {
  nfcState.date ||= d.today;
  const r = await api('/api/admin/nfc/day?date=' + nfcState.date);
  const label = { present: 'בזמן', late: 'איחור' };
  const cell = (s, w) => {
    const m = r.marks[`${s.id}:${w.item_id}`];
    return `<td class="num"><button class="mark ${m?.status || ''}" data-s="${s.id}" data-i="${w.item_id}" ${r.future ? 'disabled' : ''}>
      ${m ? `${label[m.status]}<small>${m.source === 'manual' ? 'ידני' : esc(m.at)}</small>` : '—'}</button></td>`;
  };
  const count = (w, st) => r.students.filter(s => r.marks[`${s.id}:${w.item_id}`]?.status === st).length;
  box.innerHTML = `<div class="card"><div class="toolbar">
      <button class="btn secondary" id="prev" title="יום קודם">→</button>
      <input type="date" id="date" value="${r.date}">
      <button class="btn secondary" id="next" title="יום הבא">←</button>
      <span>${dayName(r.date)} · ${hebDate(r.date)}</span><span class="spacer"></span>
      <input type="text" id="q" placeholder="חיפוש תלמיד">
      <button class="btn secondary" id="refresh">רענון</button></div>
    ${!r.windows.length ? '<div class="empty">אין ביום הזה פעילויות שמדווחות במדבקות.</div>' : !r.students.length ? '<div class="empty">אין תלמידים בניסוי.</div>' : `
    <p class="muted">לתיקון ידני לוחצים על התא. כל תיקון נשמר ביומן השינויים.</p>
    <div class="table-wrap"><table><thead><tr><th class="name">תלמיד</th>${r.windows.map(w => `<th class="num">${esc(w.name)}
      <div dir="ltr">${w.start}–${w.late_until}</div><div>${count(w, 'present')} בזמן · ${count(w, 'late')} איחור · ${r.students.length - count(w, 'present') - count(w, 'late')} חסרים</div></th>`).join('')}</tr></thead>
      <tbody>${r.students.map(s => `<tr data-name="${esc(s.name)}"><td class="name">${esc(s.name)}</td>${r.windows.map(w => cell(s, w)).join('')}</tr>`).join('')}</tbody></table></div>`}</div>
    ${r.rejected.length ? `<div class="card"><h2>דיווחים שנדחו</h2><div class="table-wrap"><table><thead><tr><th>זמן</th><th>עמדה</th><th>תלמיד</th><th>סיבה</th><th>מספר המדבקה</th></tr></thead><tbody>
      ${r.rejected.map(x => `<tr><td>${nfcTime(x.scanned_at)}</td><td>${esc(x.station)}</td><td>${esc(x.name) || '—'}</td><td>${NFC_RESULT[x.result]}</td><td dir="ltr">${esc(x.uid)}</td></tr>`).join('')}
    </tbody></table></div></div>` : ''}`;
  const go = date => { if (date) { nfcState.date = date; adminNfc(); } };
  box.querySelector('#prev').onclick = () => go(addDays(r.date, -1));
  box.querySelector('#next').onclick = () => go(addDays(r.date, 1));
  box.querySelector('#date').onchange = ev => go(ev.target.value);
  box.querySelector('#refresh').onclick = () => adminNfc();
  box.querySelector('#q').oninput = ev => box.querySelectorAll('[data-name]').forEach(tr => { tr.hidden = !tr.dataset.name.includes(ev.target.value.trim()); });
  box.querySelectorAll('.mark').forEach(b => b.onclick = () => {
    const [s, w] = [r.students.find(x => x.id === Number(b.dataset.s)), r.windows.find(x => x.item_id === Number(b.dataset.i))];
    const cur = r.marks[`${s.id}:${w.item_id}`]?.status || '';
    openDialog('תיקון נוכחות', `<p>${esc(s.name)} · ${esc(w.name)} · ${dayName(r.date)} ${shortDate(r.date)}</p>
      ${[['present', 'הגיע בזמן'], ['late', 'הגיע באיחור'], ['', 'לא הגיע']].map(([v, t]) =>
        `<label class="check"><input type="radio" name="status" value="${v}" ${v === cur ? 'checked' : ''}> ${t}</label>`).join('')}`, async f => {
      await api('/api/admin/nfc/day', { method: 'PUT', body: { student_id: s.id, item_id: w.item_id, date: r.date, status: f.status || null } });
      toast('התיקון נשמר'); adminNfc();
    });
  });
}

// ---------- stickers ----------

async function nfcTags(box, d) {
  const { rows } = await api('/api/admin/nfc/tags');
  const stations = d.stations.filter(s => s.active && s.paired);
  box.innerHTML = `<div class="card"><h2>תלמידי הניסוי</h2>
    ${stations.length ? '' : '<div class="notice">כדי לשייך מדבקה צריך קודם לחבר עמדה, בלשונית "עמדות".</div>'}
    <div class="toolbar"><input type="text" id="q" placeholder="חיפוש תלמיד"><span class="muted">${d.students.filter(s => s.tag).length} מתוך ${d.students.length} עם מדבקה</span></div>
    ${d.students.length ? `<div class="table-wrap"><table><thead><tr><th>תלמיד</th><th>מדבקה</th><th></th></tr></thead><tbody>
      ${d.students.map(s => `<tr data-name="${esc(s.name)}"><td>${esc(s.name)}<div class="muted">${esc(s.groups)}</div></td>
        <td>${s.tag ? `<span class="badge ok">פעילה</span> <span dir="ltr">${esc(s.tag.uid)}</span>` : '<span class="muted">אין</span>'}</td>
        <td><button class="btn" data-assign="${s.id}" ${stations.length ? '' : 'disabled'}>${s.tag ? 'החלפה' : 'שיוך'}</button>
          ${s.tag ? `<button class="btn danger" data-cancel="${s.tag.id}">ביטול</button>` : ''}</td></tr>`).join('')}</tbody></table></div>`
      : '<div class="empty">אין תלמידים בניסוי.</div>'}</div>
    <div class="card"><h2>היסטוריית שיוכים</h2>${rows.length ? `<div class="table-wrap"><table><thead><tr><th>תלמיד</th><th>מדבקה</th><th>שויכה</th><th>הסתיימה</th></tr></thead><tbody>
      ${rows.map(t => `<tr><td>${esc(t.name)}</td><td dir="ltr">${esc(t.uid)}</td><td>${nfcTime(t.assigned_at)} · ${esc(t.assigned_name || '')}</td>
        <td>${t.active ? '<span class="badge ok">פעילה</span>' : `${nfcTime(t.ended_at)} · ${esc(t.reason)}${t.ended_name ? ' · ' + esc(t.ended_name) : ''}`}</td></tr>`).join('')}</tbody></table></div>`
      : '<div class="empty">עדיין לא שויכו מדבקות.</div>'}</div>`;
  box.querySelector('#q').oninput = ev => box.querySelectorAll('[data-name]').forEach(tr => { tr.hidden = !tr.dataset.name.includes(ev.target.value.trim()); });
  box.querySelectorAll('[data-assign]').forEach(b => b.onclick = nfcRun(() => nfcAssign(d.students.find(s => s.id === Number(b.dataset.assign)), stations)));
  box.querySelectorAll('[data-cancel]').forEach(b => b.onclick = () => openDialog('ביטול מדבקה', `
    <p>המדבקה תפסיק לעבוד מיד. אפשר לשייך לתלמיד מדבקה חדשה.</p>
    <label class="field">סיבה<select name="reason"><option>אבדה</option><option>התקלקלה</option><option>אחר</option></select></label>`, async f => {
    await api(`/api/admin/nfc/tags/${b.dataset.cancel}/cancel`, { body: f }); toast('המדבקה בוטלה'); adminNfc();
  }, 'ביטול המדבקה'));
}

async function nfcAssign(student, stations) {
  let station = stations.find(s => s.online) || stations[0];
  let uid = null, timer, open = true;
  const begin = () => api('/api/admin/nfc/assign', { body: { student_id: student.id, station_id: station.id } });
  await begin();
  const dlg = openDialog(`שיוך מדבקה ל${student.name}`, `
    ${stations.length > 1 ? `<label class="field">עמדה<select id="st">${stations.map(s => `<option value="${s.id}" ${s === station ? 'selected' : ''}>${esc(s.name)}${s.online ? '' : ' (מנותקת)'}</option>`).join('')}</select></label>` : `<p>עמדה: ${esc(station.name)}</p>`}
    ${student.tag ? '<p class="muted">המדבקה הקודמת תבוטל לאחר האישור.</p>' : ''}
    <div class="notice" id="wait">הצמד את המדבקה החדשה לעמדה.</div>`, async () => {
    if (!uid) throw new Error('עדיין לא נקראה מדבקה');
    await api(`/api/admin/nfc/assign/${station.id}/confirm`, { body: { uid, student_id: student.id } });
    uid = 'done'; toast('המדבקה שויכה'); adminNfc();
  }, 'אישור השיוך');
  const ok = dlg.querySelector('.actions .btn');
  ok.disabled = true;
  const poll = async () => {
    try {
      const r = await api('/api/admin/nfc/assign/' + station.id);
      if (!open) return;
      const w = dlg.querySelector('#wait');
      uid = r.uid && !r.owner ? r.uid : null;
      ok.disabled = !uid;
      w.className = 'notice' + (r.owner || !r.waiting ? ' bad' : r.uid ? ' ok' : '');
      w.textContent = !r.waiting ? 'הזמן לשיוך עבר. סגור את החלון ונסה שוב.' : r.owner ? `המדבקה הזו כבר משויכת ל${r.owner.name}. הצמד מדבקה אחרת.`
        : r.uid ? `נקראה מדבקה ${r.uid}. לאשר את השיוך?` : 'הצמד את המדבקה החדשה לעמדה.';
      if (!r.waiting) return;
    } catch (err) { dlg.querySelector('.error').textContent = err.message; }
    if (open) timer = setTimeout(poll, 1000);
  };
  dlg.querySelector('#st')?.addEventListener('change', nfcRun(async ev => {
    await api('/api/admin/nfc/assign/' + station.id, { method: 'DELETE' });
    station = stations.find(s => s.id === Number(ev.target.value));
    await begin();
  }));
  dlg.addEventListener('close', () => {
    open = false; clearTimeout(timer);
    if (uid !== 'done') api('/api/admin/nfc/assign/' + station.id, { method: 'DELETE' }).catch(() => {});
  });
  poll();
}

// ---------- comparison with what teachers typed ----------

async function nfcCompare(box, d) {
  nfcState.week ||= weekStart(d.today);
  const r = await api('/api/admin/nfc/compare?date=' + nfcState.week);
  let diff = 0;
  const body = r.students.map(s => `<tr><td class="name">${esc(s.name)}</td>${r.items.map(i => {
    const c = r.cells[`${s.id}:${i.id}`] || { present: 0, late: 0, typed: null };
    const bad = c.present + c.late !== (c.typed || 0);
    if (bad) diff++;
    return `<td class="num ${bad && !r.live ? 'differs' : ''}">${c.present + c.late}${c.late ? ` <span class="muted">(${c.late} באיחור)</span>` : ''} / ${c.typed ?? 0}</td>`;
  }).join('')}</tr>`).join('');
  box.innerHTML = `<div class="card"><div class="toolbar"><button class="btn secondary" id="prev" title="שבוע קודם">→</button>
      <strong>שבוע ${dateRange(r.week_start, addDays(r.week_start, 6))}</strong><button class="btn secondary" id="next" title="שבוע הבא">←</button>
      <span class="spacer"></span>${r.live || !r.items.length ? '' : `<span class="badge ${diff ? 'bad' : 'ok'}">${diff ? `${diff} הבדלים` : 'אין הבדלים'}</span>`}</div>
    <p class="muted">${r.live ? 'בשבוע הזה המדבקות כבר מעניקות נקודות, ולכן אין הזנה של מורים להשוות אליה.' : 'בכל תא: מספר הימים שדווחו במדבקה / המספר שהזין המורה. הבדלים מסומנים.'}</p>
    ${r.items.length && r.students.length ? `<div class="table-wrap"><table><thead><tr><th class="name">תלמיד</th>${r.items.map(i => `<th class="num">${esc(i.name)}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table></div>`
      : '<div class="empty">אין עדיין נתונים להשוואה.</div>'}</div>`;
  box.querySelector('#prev').onclick = () => { nfcState.week = addDays(r.week_start, -7); adminNfc(); };
  box.querySelector('#next').onclick = () => { nfcState.week = addDays(r.week_start, 7); adminNfc(); };
}

// ---------- stations ----------

function nfcStations(box, d) {
  box.innerHTML = `<div class="card"><div class="toolbar"><h2>עמדות</h2><span class="spacer"></span>${isAdmin() ? '<button class="btn" id="add">+ עמדה</button>' : ''}</div>
    ${d.stations.length ? `<div class="table-wrap"><table><thead><tr><th>עמדה</th><th>מצב</th><th>דיווח אחרון</th>${isAdmin() ? '<th></th>' : ''}</tr></thead><tbody>
      ${d.stations.map(s => `<tr><td>${esc(s.name)}<div class="muted">${esc(s.location)}</div></td>
        <td>${!s.active ? '<span class="badge bad">מושבתת</span>' : !s.paired ? '<span class="badge gold">ממתינה לחיבור</span>' : s.online ? '<span class="badge ok">מחוברת</span>' : '<span class="badge bad">מנותקת</span>'}</td>
        <td>${nfcTime(s.last_scan) || '—'}</td>
        ${isAdmin() ? `<td><button class="btn secondary" data-code="${s.id}">קוד חיבור</button> <button class="btn secondary" data-edit="${s.id}">עריכה</button></td>` : ''}</tr>`).join('')}
    </tbody></table></div>` : '<div class="empty">עדיין אין עמדות.</div>'}</div>
    ${d.demo && isAdmin() && d.stations.length ? `<div class="card"><h2>הצמדה מדומה</h2><p class="muted">קיים רק בעותק הניסיון. אפשר לבחור כל תאריך ושעה.</p>
      <form id="sim" class="form-row"><label class="field">עמדה<select name="station_id">${d.stations.map(s => `<option value="${s.id}">${esc(s.name)}</option>`).join('')}</select></label>
      <label class="field">מספר מדבקה<input type="text" name="uid" dir="ltr" value="04A1B2C3D4E580" required></label>
      <label class="field">זמן (ריק = עכשיו)<input type="datetime-local" name="at"></label><button class="btn">הצמדה</button></form><div id="simout"></div></div>` : ''}`;
  const showCode = r => { adminNfc(); openDialog('קוד חיבור לעמדה', `<p>באפליקציה שבעמדה מקלידים את כתובת האתר ואת הקוד:</p>
    <p dir="ltr" class="pair-url">${esc(location.origin)}</p><p dir="ltr" class="pair-code">${r.code}</p>
    <p class="muted">הקוד תקף ל-${r.minutes} דקות ולשימוש אחד. מכשיר שהיה מחובר לעמדה הזו יתנתק.</p>`, async () => adminNfc(), 'סיימתי'); };
  const form = s => `<label class="field">שם העמדה<input type="text" name="name" value="${esc(s?.name)}" required></label>
    <label class="field">מיקום<input type="text" name="location" value="${esc(s?.location)}"></label>
    ${s ? `<label class="check"><input type="checkbox" name="active" ${s.active ? 'checked' : ''}> פעילה</label>` : ''}`;
  box.querySelector('#add')?.addEventListener('click', () => openDialog('עמדה חדשה', form(null), async f => showCode(await api('/api/admin/nfc/stations', { body: f })), 'המשך'));
  box.querySelectorAll('[data-code]').forEach(b => b.onclick = nfcRun(async () => showCode(await api(`/api/admin/nfc/stations/${b.dataset.code}/code`, { body: {} }))));
  box.querySelectorAll('[data-edit]').forEach(b => b.onclick = () => openDialog('עריכת עמדה', form(d.stations.find(s => s.id === Number(b.dataset.edit))), async f => {
    await api('/api/admin/nfc/stations/' + b.dataset.edit, { method: 'PUT', body: { ...f, active: !!f.active } }); adminNfc();
  }));
  box.querySelector('#sim')?.addEventListener('submit', nfcRun(async ev => {
    ev.preventDefault();
    const f = Object.fromEntries(new FormData(ev.target));
    const r = await api('/api/admin/nfc/demo-scan', { body: { ...f, at: f.at ? new Date(f.at).toISOString() : undefined } });
    box.querySelector('#simout').innerHTML = `<div class="notice ${['present', 'late'].includes(r.result) ? 'ok' : r.result === 'already' ? '' : 'bad'}" style="margin-top:12px">
      ${esc([r.name, r.item, NFC_ANSWER[r.result], r.trial ? 'הרצה, בלי נקודות' : r.points != null ? `נוספו ${r.points}, סך הכול ${fmt(r.total)}` : ''].filter(Boolean).join(' · '))}</div>`;
  }));
}

// ---------- activities and hours ----------

function nfcItems(box, d) {
  const hours = w => `${w.weekday == null ? '' : `יום ${DAYS[w.weekday]}: `}<span dir="ltr">${w.start} – ${w.present_until} – ${w.late_until}</span>`;
  box.innerHTML = `<div class="card"><h2>פעילויות ושעות</h2>
    <p class="muted">כאן קובעים אילו סעיפים מדווחים במדבקות. הנקודות להגעה בזמן הן הנקודות הרגילות של הסעיף.</p>
    <div class="table-wrap"><table><thead><tr><th>סעיף</th><th>במדבקות</th><th>פתיחה – בזמן עד – סיום</th><th class="num">בזמן</th><th class="num">באיחור</th><th></th></tr></thead><tbody>
    ${d.items.map(i => `<tr><td>${esc(i.name)}</td><td>${i.nfc ? '<span class="badge ok">כן</span>' : '<span class="muted">לא</span>'}</td>
      <td>${i.windows.map(hours).join('<br>') || '—'}</td><td class="num">${i.points}</td><td class="num">${i.nfc ? i.late_points : '—'}</td>
      <td><button class="btn secondary" data-edit="${i.id}">עריכה</button></td></tr>`).join('')}</tbody></table></div></div>`;
  const row = w => `<div class="hours"><label class="field">יום<select name="weekday"><option value="">כל הימים</option>${DAYS.map((x, n) => `<option value="${n}" ${w?.weekday === n ? 'selected' : ''}>יום ${x}</option>`).join('')}</select></label>
    ${[['start', 'פתיחה'], ['present_until', 'בזמן עד'], ['late_until', 'סיום']].map(([k, t]) => `<label class="field">${t}<input type="time" name="${k}" value="${w?.[k] || ''}"></label>`).join('')}
    <button type="button" class="btn danger" data-del>הסרה</button></div>`;
  box.querySelectorAll('[data-edit]').forEach(b => b.onclick = () => {
    const i = d.items.find(x => x.id === Number(b.dataset.edit));
    const dlg = openDialog(i.name, `<label class="check"><input type="checkbox" name="nfc" ${i.nfc ? 'checked' : ''}> מדווח במדבקות</label>
      <label class="field">נקודות להגעה באיחור (בזמן: ${i.points})<input type="number" name="late_points" min="0" value="${i.late_points}"></label>
      <div class="field">שעות דיווח, כולל הדקה עצמה</div><div id="hours">${(i.windows.length ? i.windows : [null]).map(row).join('')}</div>
      <button type="button" class="btn secondary" id="more">+ שעות ליום מסוים</button>`, async (f, form) => {
      const windows = [...form.querySelectorAll('.hours')].map(h => Object.fromEntries(['weekday', 'start', 'present_until', 'late_until'].map(k => [k, h.querySelector(`[name=${k}]`).value])))
        .filter(w => w.start || w.present_until || w.late_until);
      await api('/api/admin/nfc/items/' + i.id, { method: 'PUT', body: { nfc: !!f.nfc, late_points: f.late_points, windows } });
      toast('נשמר'); adminNfc();
    });
    dlg.querySelector('#more').onclick = () => dlg.querySelector('#hours').insertAdjacentHTML('beforeend', row(null));
    dlg.querySelector('#hours').onclick = ev => { if (ev.target.matches('[data-del]')) ev.target.closest('.hours').remove(); };
  });
}

// ---------- pilot group ----------

function nfcPilot(box, d) {
  const scheduled = d.students.find(s => s.nfc_from > d.today)?.nfc_from;
  const waiting = d.students.filter(s => !s.nfc_from).length;
  const sunday = weekday(d.today) === 0 ? d.today : addDays(weekStart(d.today), 7);
  box.innerHTML = `<div class="card"><h2>קבוצת הניסוי</h2>
    <p class="muted">רק תלמידים בקבוצה שנבחרה מדווחים במדבקות. כל השאר ממשיכים כרגיל. תלמיד חדש שנוסף לקבוצה נכנס לניסוי בלחיצה על "הוספה".</p>
    <div class="table-wrap"><table><thead><tr><th>קבוצה</th><th class="num">בניסוי</th><th></th></tr></thead><tbody>
    ${d.classes.map(c => `<tr><td>${esc(c.name)} · ${SHIFT[c.shift]}</td><td class="num">${c.pilot} מתוך ${c.total}</td><td>
      ${c.pilot < c.total ? `<button class="btn" data-on="${c.id}">הוספה</button>` : ''} ${c.pilot ? `<button class="btn danger" data-off="${c.id}">חזרה לדיווח רגיל</button>` : ''}</td></tr>`).join('')}</tbody></table></div></div>
    <div class="card"><h2>מתי המדבקות מתחילות להעניק נקודות</h2><p>${nfcStatusLine(d)}</p>
    ${scheduled ? '<button class="btn secondary" id="unstart">ביטול המועד</button>' : waiting ? `<div class="form-row"><label class="field">יום ראשון<input type="date" id="from" step="7" min="${sunday}" value="${sunday}"></label>
      <button class="btn" id="start">קביעת מועד</button></div><p class="muted">מהמועד הזה המורים לא יזינו לתלמידי הניסוי את הסעיפים שמדווחים במדבקות.</p>` : ''}</div>`;
  const group = id => d.classes.find(c => c.id === Number(id));
  box.querySelectorAll('[data-on]').forEach(b => b.onclick = nfcRun(async () => { await api('/api/admin/nfc/pilot', { body: { class_id: b.dataset.on, on: true } }); adminNfc(); }));
  box.querySelectorAll('[data-off]').forEach(b => b.onclick = () => openDialog('חזרה לדיווח רגיל', `<p>תלמידי ${esc(group(b.dataset.off).name)} יחזרו לדיווח של המורים. הנקודות שכבר ניתנו נשמרות.</p>`, async () => {
    await api('/api/admin/nfc/pilot', { body: { class_id: b.dataset.off, on: false } }); adminNfc();
  }, 'אישור'));
  const start = date => nfcRun(async () => { await api('/api/admin/nfc/start', { body: { date: date() } }); adminNfc(); });
  box.querySelector('#start')?.addEventListener('click', start(() => box.querySelector('#from').value));
  box.querySelector('#unstart')?.addEventListener('click', start(() => ''));
}
