/* releasd — one feed for the Rinse FM shows + Bandcamp labels you follow.
   Vanilla JS, no build step. Rinse is queried live (its API allows CORS);
   Bandcamp comes from data/bandcamp.json, prebuilt by build.py. */
(() => {
  'use strict';

  const RINSE_API = 'https://admin.rinse.fm/api';
  const API_URL = 'https://releasd-api.gmbt.workers.dev';  // Cloudflare Worker from worker/
  const LS = { seen: 'releasd.seen', saved: 'releasd.saved', settings: 'releasd.settings', cfg: 'releasd.cfg', ui: 'releasd.ui', shows: 'releasd.shows' };
  const DEFAULT_CFG = { days_back: 30, rinse: { shows: [] }, bandcamp: { fan: '', labels: [], exclude: [] } };

  const $ = (sel, el = document) => el.querySelector(sel);
  const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
  const load = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v ?? d; } catch { return d; } };
  const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage unavailable */ } };
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const STAR_ICON = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M12 2.5l2.9 6 6.6.9-4.8 4.6 1.2 6.5L12 17.4 6.1 20.5l1.2-6.5L2.5 9.4l6.6-.9z"/></svg>';
  const COPY_ICON = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
  const nonEmpty = (o) => Object.fromEntries(Object.entries(o || {}).filter(([, v]) => v));

  function migrateSeen(m) {
    for (const [k, v] of Object.entries(m)) if (typeof v === 'number') m[k] = { t: v, s: 1 };
    return m;
  }

  // the personal sync link carries the backend key: https://…/releasd/#k=<key>
  function keyFromUrl() {
    const m = location.hash.match(/[#&]k=([A-Za-z0-9_-]{16,})/);
    return m ? m[1] : '';
  }

  const state = {
    cfg: null,
    rinse: [], bc: null,
    seen: migrateSeen(load(LS.seen, {})),
    saved: load(LS.saved, {}),
    ui: Object.assign({ hideSeen: false, showUpcoming: false, tab: 'rinse', bcTab: 'released', rinseSort: 'added', bpm: false, rinseTab: 'feed' }, load(LS.ui, {})),
    settings: Object.assign({ api: API_URL, key: '', session: '', sessionExp: 0 }, nonEmpty(load(LS.settings, {})), nonEmpty({ key: keyFromUrl() })),
  };

  /* ---------- ui helpers ---------- */
  let toastTimer;
  function toast(msg, ms = 3500) {
    let el = $('.toast');
    if (!el) { el = document.createElement('div'); el.className = 'toast'; document.body.appendChild(el); }
    el.textContent = msg; el.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.hidden = true; }, ms);
  }
  const fmtDur = (s) => (s >= 3600 ? `${Math.floor(s / 3600)}h ${String(Math.round((s % 3600) / 60)).padStart(2, '0')}m` : `${Math.round(s / 60)} min`);
  const fmtDay = (d, tz) => d.toLocaleDateString('en-GB', { timeZone: tz, day: '2-digit', month: 'short' });

  /* ---------- backend: Cloudflare Worker (worker/) ---------- */
  const authToken = () => state.settings.session || state.settings.key;
  const apiReady = () => !!(state.settings.api && authToken());
  const apiBase = () => (state.settings.api || API_URL).replace(/\/$/, '');
  async function api(path, opts = {}) {
    const r = await fetch(apiBase() + path, {
      ...opts,
      headers: { Authorization: `Bearer ${authToken()}`, 'Content-Type': 'application/json', ...(opts.headers || {}) },
    });
    if (!r.ok) {
      let msg = ''; try { msg = (await r.json()).error || ''; } catch { /* no body */ }
      if (r.status === 401 && state.settings.session) {  // session expired or secret rotated
        state.settings = { ...state.settings, session: '', sessionExp: 0 }; save(LS.settings, state.settings);
        showLogin('Session expired — please log in again.');
      }
      throw new Error(`API ${r.status}${msg ? ': ' + msg : ''}`);
    }
    return r.json();
  }

  /* ---------- login ---------- */
  function showLogin(msg = '') {
    document.body.classList.add('locked');
    const el = $('#login'); el.hidden = false; $('#loginErr').textContent = msg;
    setTimeout(() => $('input', el)?.focus(), 50);
  }
  function hideLogin() { document.body.classList.remove('locked'); $('#login').hidden = true; }
  async function doLogin(password) {
    const r = await fetch(apiBase() + '/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `login failed (${r.status})`);
    state.settings = { ...state.settings, session: j.token, sessionExp: j.exp };
    save(LS.settings, state.settings);
  }
  function logout() {
    state.settings = { ...state.settings, session: '', sessionExp: 0, key: '' }; save(LS.settings, state.settings);
    history.replaceState(null, '', location.pathname);
    showLogin('Logged out.');
  }
  $('#loginForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const f = ev.target, btn = $('button', f); btn.disabled = true; $('#loginErr').textContent = '';
    try { await doLogin(f.password.value); f.reset(); hideLogin(); await init(); }
    catch (e) { $('#loginErr').textContent = e.message; }
    finally { btn.disabled = false; }
  });
  const syncErr = (e, what) => toast(/API 401/.test(e.message) ? 'Sync key rejected — check settings.' : `${what}: ${e.message}`, 6000);

  async function loadConfig() {
    const local = load(LS.cfg, null);
    try {
      const { config } = await api('/config');
      if (local?._localEdits) return local;   // edits made while offline: keep them until they are pushed
      save(LS.cfg, config);
      return config;
    } catch (e) { console.warn('config via API failed', e); syncErr(e, 'config'); return local || structuredClone(DEFAULT_CFG); }
  }

  async function commitConfig(msg) {
    const cfg = { ...state.cfg }; delete cfg._localEdits;
    if (!apiReady()) {
      state.cfg._localEdits = true; save(LS.cfg, state.cfg);
      toast('Saved in this browser only. Open your personal sync link to sync (see settings).', 5000);
      return false;
    }
    try {
      await api('/config', { method: 'PUT', body: JSON.stringify({ config: cfg, message: msg }) });
      delete state.cfg._localEdits; save(LS.cfg, state.cfg);
      toast('Committed: ' + msg);
      return true;
    } catch (e) {
      state.cfg._localEdits = true; save(LS.cfg, state.cfg);
      toast('Commit failed, kept locally. ' + e.message, 7000);
      return false;
    }
  }

  /* ---------- rinse ---------- */
  async function rinseQuery(q) {
    const r = await fetch(RINSE_API, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: q }) });
    const j = await r.json();
    if (j.errors) throw new Error(j.errors.map((e) => e.message).join('; '));
    return j.data;
  }

  async function fetchRinse() {
    const shows = state.cfg.rinse?.shows || [];
    if (!shows.length) { state.rinse = []; return; }
    const since = new Date(Date.now() - (state.cfg.days_back || 30) * 864e5).toISOString().slice(0, 10);
    const rel = `relatedToEntries: [{slug: ${JSON.stringify(shows)}}]`;
    const fields = `{ title slug dateUpdated ... on episode_Entry { displayTitle extract episodeDate episodeTime episodeLength fileUrl isRebroadcast channel { title }
      featuredImage { filename } parentShow { slug title ... on show_Entry { featuredImage { filename } defaultEpisodeImage { filename } } } } }`;
    // a: aired inside the window; b: aired before it but audio attached (entry updated) inside it -> late backfills
    const d = await rinseQuery(`{
      a: episodeEntries(limit: 500, orderBy: "episodeDate DESC", episodeDate: ${JSON.stringify('>= ' + since)}, ${rel}) ${fields}
      b: episodeEntries(limit: 100, orderBy: "dateUpdated DESC", dateUpdated: ${JSON.stringify('>= ' + since)}, episodeDate: ${JSON.stringify('< ' + since)}, fileUrl: ":notempty:", ${rel}) ${fields}
    }`);
    const seen = new Set();
    state.rinse = [...(d.a || []), ...(d.b || [])].filter((e) => !seen.has(e.slug) && seen.add(e.slug)).map(normRinse);
    migrateSlugMarks();
  }
  function migrateSlugMarks() {
    let moved = 0;
    for (const it of state.rinse) {
      const legacy = state.seen['r:' + it.slug];
      if (it.file && legacy?.s === 1 && !state.seen[it.id]) { state.seen[it.id] = { ...legacy }; moved++; }
    }
    if (moved) { save(LS.seen, state.seen); scheduleSeenPush(); }
  }

  const rinseArt = (f) => (f ? `https://image.rinse.fm/_/${encodeURIComponent(f)}?w=112&h=112` : null);

  function normRinse(e) {
    const show = e.parentShow?.[0] || {};
    const day = new Date(e.episodeDate);                 // midnight London, as UTC instant
    const hm = (e.episodeTime || '').slice(11, 16);      // episodeTime carries only the time of day
    const [h, m] = hm ? hm.split(':').map(Number) : [0, 0];
    const when = new Date(day.getTime() + (h * 60 + m) * 60000);
    const updated = new Date(e.dateUpdated);
    const available = e.fileUrl ? updated : when;          // audio arrives with the entry update
    const backfilled = !!e.fileUrl && updated - when > 2 * 864e5;
    const img = e.featuredImage?.[0]?.filename || show.featuredImage?.[0]?.filename || show.defaultEpisodeImage?.[0]?.filename;  // episode art first
    return {
      // one seen-state per audio file: a rebroadcast shares its mp3 with the original, so ticking either ticks both.
      // Pending episodes (no audio yet) get a slug key so a tick there does not stick once the audio lands.
      id: e.fileUrl ? 'r:f:' + e.fileUrl : 'r:' + e.slug + ':pending', slug: e.slug,
      available, backfilled, addedStr: fmtDay(updated, 'Europe/London'), art: rinseArt(img),
      showSlug: show.slug || e.slug.replace(/-\d{2}-\d{2}-\d{4}-\d{4}(-\d+)?$/, ''),
      showTitle: show.title || e.title.split(' - ')[0],
      sub: e.displayTitle || '',
      dateStr: fmtDay(day, 'Europe/London'), time: hm, when,
      length: e.episodeLength, file: e.fileUrl, rebroadcast: !!e.isRebroadcast,
      channel: e.channel?.[0]?.title || '', extract: e.extract || '',
      url: `https://rinse.fm/episodes/${e.slug}`,
      upcoming: when.getTime() > Date.now(),
    };
  }

  function visibleRinse() {
    const key = state.ui.rinseSort === 'aired' ? 'when' : 'available';
    return state.rinse.filter((it) => state.ui.showUpcoming || !it.upcoming).sort((a, b) => b[key] - a[key]);
  }

  function rinseItem(it, mode = 'feed') {
    const seen = isSeen(it.id);
    const saved = state.saved[it.slug]?.s === 1;
    const badges = [
      it.rebroadcast && '<span class="badge rb">rebroadcast</span>',
      it.backfilled && '<span class="badge bf">backfilled</span>',
      it.upcoming && '<span class="badge up">upcoming</span>',
      !it.file && !it.upcoming && '<span class="badge">not archived yet</span>',
    ].filter(Boolean).join('');
    const meta = [it.backfilled ? `aired ${it.dateStr} ${it.time} · added ${it.addedStr}` : `${it.dateStr} · ${it.time}`, it.channel, it.length ? `${it.length} min` : '',
      `<a href="${esc(it.url)}" target="_blank" rel="noopener">rinse.fm</a>`,
      it.file ? `<a href="${esc(it.file)}" target="_blank" rel="noopener">mp3</a>` : '',
      `<button type="button" class="btn ghost mini icon" data-copy="${esc(it.url)}" title="copy link to this episode" aria-label="copy link">${COPY_ICON}</button>`,
      `<button type="button" class="btn ghost mini icon star${saved ? ' on' : ''}" data-save="${esc(it.slug)}" title="${saved ? 'remove from saved' : 'save this set'}" aria-label="save">${STAR_ICON}</button>`].filter(Boolean).join(' · ');
    const notes = (mode === 'saved' || saved) ? notesHtml(it.slug, mode === 'saved' ? it.note : state.saved[it.slug]?.note || '', undefined, !!it.file) : '';
    return `<li class="item has-art${seen ? ' seen' : ''}" data-id="${esc(it.id)}" data-key="${esc(it.slug)}">
      <label class="seenbox" title="seen"><input type="checkbox"${seen ? ' checked' : ''}></label>
      ${it.art ? `<img class="art" src="${esc(it.art)}" alt="" loading="lazy">` : '<div class="art"></div>'}
      <div class="body">
        <div class="line1"><a class="show" href="https://rinse.fm/shows/${esc(it.showSlug)}" target="_blank" rel="noopener">${esc(it.showTitle)}</a>${it.sub ? ` <span class="sub">${esc(it.sub)}</span>` : ''}${badges}</div>
        <div class="meta">${meta}</div>
        ${it.extract ? `<div class="extract">${esc(it.extract)}</div>` : ''}
        ${it.file ? `<audio controls preload="none"${bpmOn() ? ` crossorigin="anonymous" src="${esc(relayUrl(it.file))}"` : ` src="${esc(it.file)}"`}></audio>` : ''}
        ${notes}
      </div></li>`;
  }

  /* ---------- saved sets + notes ---------- */
  const notesHtml = (key, note = '', ph = 'e.g. 1:31 nice track', now = false) => `<div class="notes">
          <div class="noterow"><button type="button" class="btn ghost mini notebtn" data-notetoggle="${esc(key)}" title="show / hide the notes editor">✎ notes</button>${now ? '<button type="button" class="btn ghost mini" data-stampnow title="add the current playback time to the notes">⏱ now</button>' : ''}<span class="stamps">${stampsHtml(note)}</span></div>
          <textarea class="note" data-note="${esc(key)}" rows="2" spellcheck="false" hidden placeholder="${esc(ph)}">${esc(note)}</textarea>
        </div>`;
  // "1:31 bassy track" -> clickable chip that seeks the row's player; the text after the timestamp (same line) is its label
  function stampsHtml(note) {
    const out = [];
    for (const line of String(note).split(/\n/)) {
      const re = /(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?!\d)/g; let m; const found = [];
      while ((m = re.exec(line))) found.push({ idx: m.index, len: m[0].length, sec: (Number(m[1] || 0) * 3600) + Number(m[2]) * 60 + Number(m[3]), text: m[0] });
      // text with no timestamp (a comment about the whole set, or words before the first stamp) is shown as plain text on its own line
      const lead = line.slice(0, found.length ? found[0].idx : line.length).trim();
      if (lead) out.push(`<span class="notetext">${esc(lead)}</span>`);
      found.forEach((f, i) => {
        const end = i + 1 < found.length ? found[i + 1].idx : line.length;
        const label = line.slice(f.idx + f.len, end).replace(/^[\s\-–:,.]+|[\s\-–:,.]+$/g, '').slice(0, 60);
        out.push(`<button type="button" class="stamp" data-sec="${f.sec}" title="jump to ${esc(f.text)}"><b>${esc(f.text)}</b>${esc(label)}</button>`);
      });
    }
    return out.join('');
  }
  const snapshot = (it) => ({ id: it.id, slug: it.slug, showSlug: it.showSlug, showTitle: it.showTitle, sub: it.sub, dateStr: it.dateStr, time: it.time,
    length: it.length, file: it.file, channel: it.channel, extract: it.extract, url: it.url, art: it.art, rebroadcast: it.rebroadcast });

  function toggleSave(slug) {
    const cur = state.saved[slug];
    if (cur?.s === 1) state.saved[slug] = { ...cur, t: Date.now(), s: 0 };          // tombstone; note kept for a later re-save
    else if (slug.startsWith('bc:')) {
      const r = allBc().find((x) => 'bc:' + x.rid === slug);
      const ep = r ? snapshotBc(r) : cur?.ep;
      if (!ep) return toast('cannot save: release not loaded');
      state.saved[slug] = { t: Date.now(), s: 1, note: cur?.note || '', ep };
      toast('Saved — find it under Bandcamp › Saved');
    } else {
      const it = state.rinse.find((x) => x.slug === slug);
      const ep = it ? snapshot(it) : cur?.ep;
      if (!ep) return toast('cannot save: episode not loaded');
      state.saved[slug] = { t: Date.now(), s: 1, note: cur?.note || '', ep };
      toast('Saved — find it under Rinse › Saved');
    }
    save(LS.saved, state.saved); scheduleSavedPush();
    const on = state.saved[slug].s === 1;
    $$(`[data-save="${CSS.escape(slug)}"]`).forEach((b) => {
      b.classList.toggle('on', on); b.title = on ? 'remove from saved' : 'save this';
      const li = b.closest('.item'); if (!li || li.closest('#rinseSaved, #bcSaved')) return;
      const box = $('.notes', li);
      if (!on) { box?.remove(); return; }
      if (box) return;
      const isBc = slug.startsWith('bc:');
      tpl.innerHTML = notesHtml(slug, state.saved[slug].note || '', isBc ? 'e.g. track 2 is nice' : undefined, !isBc && !!$('audio', li));
      $('.body', li).appendChild(tpl.content.firstElementChild);
    });
    renderSaved();
  }
  const savedList = () => Object.values(state.saved).filter((r) => r.s === 1 && r.ep && r.ep.kind !== 'bc').sort((a, b) => b.t - a.t)
    .map((r) => ({ ...r.ep, key: r.ep.slug, note: r.note || '', savedT: r.t }));
  // bandcamp snapshot (kept forever, like rinse); id = released seen-key so the Worker never prunes its tick
  const snapshotBc = (r) => ({ kind: 'bc', id: r.rid, rid: r.rid, item_id: r.item_id, item_type: r.item_type, title: r.title, artist: r.artist,
    url: r.url, art: r.art, release_date: r.release_date, label: r.label, tracks: r.tracks, duration: r.duration,
    via: (r.via || []).map((v) => ({ name: v.name, url: v.url })) });
  function bcSavedList() {
    const live = new Map(allBc().map((r) => [r.rid, r]));   // prefer current data (pre-order -> released, track counts)
    return Object.entries(state.saved).filter(([k, r]) => k.startsWith('bc:') && r.s === 1 && r.ep).sort((a, b) => b[1].t - a[1].t)
      .map(([k, r]) => { const cur = live.get(r.ep.rid); return { ...r.ep, ...(cur || {}), id: r.ep.rid, rid: r.ep.rid, key: k, note: r.note || '' }; });
  }
  function renderSaved() {
    const items = savedList();
    const ol = $('#rinseSaved');
    reconcile(ol, items, (it) => rinseItem(it, 'saved'));
    const bcItems = bcSavedList();
    reconcile($('#bcSaved'), bcItems, (r) => bcItem(r, 'saved'));
    $('#bcSavedCount').textContent = bcItems.length || '';
    if (state.ui.bcTab === 'saved') renderBcStatus();
    $$('textarea.note').forEach((ta) => {   // reused rows (feed + saved): refresh note text unless it is being edited right now
      const n = state.saved[ta.dataset.note]?.note ?? '';
      if (document.activeElement !== ta && ta.value !== n) { ta.value = n; $('.stamps', ta.parentElement).innerHTML = stampsHtml(n); }
      if (!ta.hidden) autosize(ta);
    });
    $('#rinseSavedCount').textContent = items.length || '';
    $('#savedStatus').textContent = items.length ? `${items.length} saved sets · notes sync across devices` : 'Nothing saved yet — use the ★ on a set in the feed.';
    renderRinseTabs();
  }
  function renderRinseTabs() {
    const tab = state.ui.rinseTab || 'feed';
    $$('.subtab[data-rtab]').forEach((b) => b.classList.toggle('active', b.dataset.rtab === tab));
    $('#rinseItems').hidden = tab !== 'feed'; $('#rinseStatus').hidden = tab !== 'feed';
    $('#rinseSaved').hidden = tab !== 'saved'; $('#savedStatus').hidden = tab !== 'saved';
  }
  const autosize = (ta) => { ta.style.height = 'auto'; ta.style.height = `${Math.max(44, ta.scrollHeight)}px`; };
  const noteTimers = new Map();
  function noteInput(ta) {
    autosize(ta);
    const slug = ta.dataset.note;
    $('.stamps', ta.parentElement).innerHTML = stampsHtml(ta.value);
    $$(`textarea.note[data-note="${CSS.escape(slug)}"]`).forEach((o) => {   // the same set may be open in Feed and Saved
      if (o === ta) return; o.value = ta.value; $('.stamps', o.parentElement).innerHTML = stampsHtml(ta.value);
    });
    clearTimeout(noteTimers.get(slug));
    noteTimers.set(slug, setTimeout(() => {
      const cur = state.saved[slug]; if (!cur) return;
      if (cur.note === ta.value) return;
      state.saved[slug] = { ...cur, note: ta.value, t: Date.now() };
      save(LS.saved, state.saved); scheduleSavedPush();
    }, 1200));
  }

  // sync, same shape as seen marks
  let savedTimer = null, savedPushing = false, savedDirty = false;
  function mergeSaved(items) {
    let changed = false;
    for (const [id, rec] of Object.entries(items || {})) {
      const cur = state.saved[id];
      if (!cur || (rec.t || 0) > (cur.t || 0)) { state.saved[id] = rec; changed = true; }
    }
    return changed;
  }
  async function pullSaved() {
    if (!apiReady()) return false;
    try { const changed = mergeSaved((await api('/saved')).items); if (changed) save(LS.saved, state.saved); return changed; }
    catch (e) { syncErr(e, 'saved sync'); return false; }
  }
  function scheduleSavedPush() {
    if (!apiReady()) return;
    savedDirty = true; clearTimeout(savedTimer); savedTimer = setTimeout(pushSaved, 1500);
  }
  async function pushSaved() {
    if (!apiReady() || savedPushing) return;
    savedPushing = true; savedDirty = false;
    try {
      const merged = await api('/saved', { method: 'PUT', body: JSON.stringify({ items: state.saved }) });
      if (mergeSaved(merged.items)) { save(LS.saved, state.saved); renderSaved(); }
    } catch (e) {
      syncErr(e, 'saved sync');
      if (!/API 401/.test(e.message)) savedTimer = setTimeout(() => { savedDirty = true; pushSaved(); }, 15000);
    } finally {
      savedPushing = false;
      if (savedDirty) scheduleSavedPush();
    }
  }

  /* Re-render a list by reusing existing rows (keyed) and only reordering them. Moving a node within one task does
     not pause its <audio>, so filters/sorting no longer interrupt playback. fresh=true rebuilds every row. */
  const tpl = document.createElement('template');
  function reconcile(ol, items, html, fresh = false) {
    if (fresh) ol.replaceChildren();
    const existing = new Map($$(':scope > .item', ol).map((li) => [li.dataset.key, li]));
    let cur = ol.firstElementChild;
    for (const it of items) {
      let li = existing.get(it.key);
      if (li) {
        existing.delete(it.key);
        const on = isSeen(it.id); li.classList.toggle('seen', on);
        const cb = $('.seenbox input', li); if (cb) cb.checked = on;
        if (li === cur) { cur = cur.nextElementSibling; continue; }  // already in place: never detach (an <iframe> reloads when moved)
      } else {
        tpl.innerHTML = html(it); li = tpl.content.firstElementChild;
      }
      ol.insertBefore(li, cur);
    }
    // rows no longer in the data: drop them, except one that is still playing (kept at the end until it stops)
    for (const li of existing.values()) { if (li.classList.contains('playing')) ol.appendChild(li); else li.remove(); }
  }

  function renderRinse(fresh = false) {
    const items = visibleRinse();
    reconcile($('#rinseItems'), items.map((it) => Object.assign(it, { key: it.slug })), rinseItem, fresh);
    const shows = state.cfg.rinse?.shows || [];
    $('#rinseStatus').textContent = shows.length
      ? `${items.length} episodes · ${shows.length} shows · last ${state.cfg.days_back || 30} days`
      : 'No shows yet — click “edit shows”.';
    updateCounts();
  }

  /* ---------- bandcamp ---------- */
  async function fetchBandcamp() {  // built data lives in the Worker (only replaced by successful builds)
    const d = await api('/bandcamp');
    if (!d?.bands?.length) throw new Error(d?.errors?.[0] || 'no data yet');
    state.bc = d; migratePreMarks();
  }

  // pre-order = release date still ahead, or Bandcamp says so (data can be up to 3 h stale)
  const isPre = (r) => new Date(r.release_date).getTime() > Date.now() || (!!r.is_preorder && (r.streamable ?? 0) < (r.tracks ?? 0));

  function allBc() {
    if (!state.bc) return [];
    const ex = new Set((state.cfg.bandcamp?.exclude || []).map(String));
    return state.bc.releases
      .filter((r) => !(r.via || []).every((v) => ex.has(v.subdomain || '') || ex.has(v.url)))
      // seen-state: a pre-order gets its own key, so a tick on the preview does not stick once the album is fully out
      .map((r) => ({ ...r, rid: r.id, id: isPre(r) ? r.id + ':pre' : r.id }));
  }
  // one-time: ticks made on pre-orders before this rule move to the ':pre' key, so the release will show up fresh
  function migratePreMarks() {
    let moved = 0;
    for (const r of allBc()) {
      // copy the tick to the ':pre' key and *tombstone* the plain one (a delete never reaches the server; an s:0 record does)
      if (r.id !== r.rid && state.seen[r.rid]?.s === 1 && !state.seen[r.id]) { state.seen[r.id] = { ...state.seen[r.rid] }; state.seen[r.rid] = { t: Date.now(), s: 0 }; moved++; }
    }
    if (moved) { save(LS.seen, state.seen); scheduleSeenPush(); }
  }
  function visibleBc(tab = state.ui.bcTab) {
    if (tab === 'saved') return bcSavedList();
    const items = allBc().filter((r) => isPre(r) === (tab === 'preorders'));
    // released: newest first (build order); pre-orders: soonest out first
    return tab === 'preorders' ? items.sort((a, b) => new Date(a.release_date) - new Date(b.release_date)) : items;
  }

  function bcItem(r, mode = 'feed') {
    const seen = isSeen(r.id);
    const skey = 'bc:' + (r.rid || r.id), saved = state.saved[skey]?.s === 1;
    const via = (r.via || []).map((v) => `<a href="${esc(v.url)}" target="_blank" rel="noopener">${esc(v.name)}</a>`).join(', ');
    const label = r.label && !(r.via || []).some((v) => v.name === r.label) ? esc(r.label) : '';
    const pre = isPre(r);
    const date = fmtDay(new Date(r.release_date), 'UTC');
    const tracks = pre
      ? (r.tracks ? `${r.streamable ?? '?'} of ${r.tracks} tracks available` : '')
      : [r.tracks ? `${r.tracks} tr` : '', r.duration ? fmtDur(r.duration) : ''].filter(Boolean).join(' · ');
    const meta = [pre ? `out ${date}` : date, via, label, tracks,
      `<button type="button" class="btn ghost mini icon" data-copy="${esc(r.url || '')}" title="copy link to this release" aria-label="copy link">${COPY_ICON}</button>`,
      `<button type="button" class="btn ghost mini icon star${saved ? ' on' : ''}" data-save="${esc(skey)}" title="${saved ? 'remove from saved' : 'save this release'}" aria-label="save">${STAR_ICON}</button>`,
      (!pre || r.streamable) ? '<button type="button" class="btn play" title="play">▶</button>' : ''].filter(Boolean).join(' · ');
    const notes = (mode === 'saved' || saved) ? notesHtml(skey, mode === 'saved' ? r.note : state.saved[skey]?.note || '', 'e.g. track 2 is nice') : '';
    return `<li class="item has-art${seen ? ' seen' : ''}" data-id="${esc(r.id)}" data-item="${esc(r.item_type)}:${esc(r.item_id)}" data-tracks="${r.tracks || 0}" data-key="${esc(r.key || r.id)}">
      <label class="seenbox" title="seen"><input type="checkbox"${seen ? ' checked' : ''}></label>
      ${r.art ? `<img class="art" src="${esc(r.art)}" alt="" loading="lazy">` : '<div class="art"></div>'}
      <div class="body">
        <div class="line1"><span class="artist">${esc(r.artist)}</span> — <a href="${esc(r.url || r.via?.[0]?.url || '#')}" target="_blank" rel="noopener">${esc(r.title)}</a>${pre ? '<span class="badge up">pre-order</span>' : ''}${r.item_type === 'track' ? '<span class="badge">single</span>' : ''}</div>
        <div class="meta">${meta}</div>
        <div class="player"></div>
        ${notes}
      </div></li>`;
  }

  function renderBc() {
    if (!['released', 'preorders', 'saved'].includes(state.ui.bcTab)) state.ui.bcTab = 'released';  // heal a bad stored value
    $$('.subtab[data-bctab]').forEach((b) => b.classList.toggle('active', b.dataset.bctab === state.ui.bcTab));
    for (const tab of ['released', 'preorders']) {
      const ol = $(tab === 'released' ? '#bcReleased' : '#bcPre');
      reconcile(ol, visibleBc(tab).map((r) => Object.assign(r, { key: r.rid })), bcItem);
      ol.hidden = tab !== state.ui.bcTab;
    }
    $('#bcSaved').hidden = state.ui.bcTab !== 'saved';
    renderBcStatus();
    updateCounts();
  }
  function renderBcStatus() {
    const items = visibleBc();
    if (state.ui.bcTab === 'saved') {
      $('#bcStatus').textContent = items.length ? `${items.length} saved releases · notes sync across devices` : 'Nothing saved yet — use the ★ on a release.';
      return;
    }
    if (state.bc) {
      const age = Math.round((Date.now() - new Date(state.bc.generated_at)) / 36e5);
      const errs = state.bc.errors?.length ? ` · ${state.bc.errors.length} fetch errors` : '';
      const st = $('#bcStatus');
      st.textContent = `${items.length} ${state.ui.bcTab === 'preorders' ? 'pre-orders' : 'releases'} · ${state.bc.bands.length} artists/labels · last ${state.bc.days_back} days · built ${age < 1 ? '<1' : age} h ago${errs}`;
      st.title = (state.bc.errors || []).join('\n');
    }
  }

  function togglePlayer(li) {
    const box = $('.player', li);
    const wasOpen = !!box.firstChild;
    $$('.player').forEach((p) => { p.innerHTML = ''; });
    $$('.btn.play').forEach((b) => { b.textContent = '▶'; });
    $$('.item.playing').forEach((el) => el.classList.remove('playing', 'live'));
    if (wasOpen) return;
    $$('audio').forEach((a) => a.pause());
    const [type, id] = li.dataset.item.split(':');
    const tracks = Number(li.dataset.tracks) || 0;
    // Bandcamp's large layout: 119px info row + 33px per track + padding; the list scrolls beyond ~7 tracks
    const list = type === 'album' && tracks > 1;
    const height = list ? Math.min(165 + 33 * tracks, 420) : 120;
    box.innerHTML = `<iframe src="https://bandcamp.com/EmbeddedPlayer/${esc(type)}=${esc(id)}/size=large/bgcol=161618/linkcol=9bd0ff/tracklist=${list}/artwork=small/transparent=true/" style="height:${height}px" loading="lazy" title="Bandcamp player"></iframe>`;
    $('.btn.play', li).textContent = '✕';
    li.classList.add('playing', 'live');
  }

  /* ---------- seen ---------- */
  function updateCounts() {
    const unseen = (list) => list.filter((i) => !isSeen(i.id)).length || '';
    $('#rinseCount').textContent = unseen(visibleRinse());
    $('#rinseFeedCount').textContent = $('#rinseCount').textContent;
    $('#bcReleasedCount').textContent = unseen(visibleBc('released'));
    $('#bcPreCount').textContent = unseen(visibleBc('preorders'));
    $('#bcCount').textContent = unseen(allBc());
  }
  const isSeen = (id) => state.seen[id]?.s === 1;
  function setSeen(id, on) { state.seen[id] = { t: Date.now(), s: on ? 1 : 0 }; }
  function markAllSeen(which) {
    (which === 'rinse' ? visibleRinse() : visibleBc()).forEach((i) => setSeen(i.id, true));
    save(LS.seen, state.seen); scheduleSeenPush();
    applySeenToDom();
  }

  /* seen-state sync through the Worker. The server merges per item (last-write-wins), so devices never clobber each other. */
  let seenTimer = null, seenPushing = false, seenDirty = false;

  function mergeSeen(items) {
    let changed = false;
    for (const [id, rec] of Object.entries(items || {})) {
      const cur = state.seen[id];
      if (!cur || (rec.t || 0) > (cur.t || 0)) { state.seen[id] = rec; changed = true; }
    }
    return changed;
  }
  // update checkboxes in place: re-rendering would stop a playing <audio>
  function applySeenToDom() {
    $$('.item').forEach((li) => {
      const on = isSeen(li.dataset.id); li.classList.toggle('seen', on);
      const cb = $('.seenbox input', li); if (cb) cb.checked = on;
    });
    updateCounts();
  }
  async function pullSeen() {
    if (!apiReady()) return false;
    try {
      const changed = mergeSeen((await api('/seen')).items);
      if (changed) save(LS.seen, state.seen);
      return changed;
    } catch (e) { syncErr(e, 'seen sync'); return false; }
  }
  function scheduleSeenPush() {
    if (!apiReady()) return;
    seenDirty = true; clearTimeout(seenTimer); seenTimer = setTimeout(pushSeen, 1500);
  }
  async function pushSeen() {
    if (!apiReady() || seenPushing) return;
    seenPushing = true; seenDirty = false;
    try {
      const merged = await api('/seen', { method: 'PUT', body: JSON.stringify({ items: state.seen }) });
      if (mergeSeen(merged.items)) { save(LS.seen, state.seen); applySeenToDom(); }
    } catch (e) {
      syncErr(e, 'seen sync');
      if (!/API 401/.test(e.message)) seenTimer = setTimeout(() => { seenDirty = true; pushSeen(); }, 15000);  // offline? retry
    } finally {
      seenPushing = false;
      if (seenDirty) scheduleSeenPush();
    }
  }
  // other devices may have marked things while this tab was in the background
  document.addEventListener('visibilitychange', async () => {
    if (document.hidden || !state.cfg) return;
    if (await pullSeen()) applySeenToDom();
    if (await pullSaved()) renderSaved();
    if (Date.now() - lastFetch > REFETCH_AFTER_HIDDEN) refetchFeeds();
  });

  /* Keep the lists current while the tab stays open: re-download (not rebuild) both feeds when returning to the tab
     after 15 min, and every 30 min while visible. Rows are reused, so a playing mix is not interrupted. */
  const REFETCH_AFTER_HIDDEN = 15 * 60e3, REFETCH_EVERY = 30 * 60e3;
  let lastFetch = 0, refreshing = false;
  async function refetchFeeds() {
    if (refreshing || !state.cfg) return;
    refreshing = true;
    try {
      await Promise.allSettled([fetchRinse().then(renderRinse), fetchBandcamp().then(renderBc)]);
      lastFetch = Date.now();
    } finally { refreshing = false; }
  }
  setInterval(() => { if (!document.hidden && Date.now() - lastFetch > REFETCH_EVERY) refetchFeeds(); }, 60e3);

  /* ---------- source editors ---------- */
  const chip = (label, kind, val, title = 'remove') => `<span class="chip">${esc(label)}<button type="button" data-rm="${kind}" data-val="${esc(val)}" title="${title}">×</button></span>`;
  const syncHint = () => apiReady() ? '' : '<p class="hint warn">Not synced — edits stay in this browser. <button type="button" class="link" data-settings>Open settings</button></p>';

  function renderEditor(which) {
    const c = state.cfg;
    if (which === 'rinse') {
      $('#rinseEditor').innerHTML = `
        <div class="showtools">
          <input class="search" id="showSearch" type="search" placeholder="search shows…" autocomplete="off" spellcheck="false">
          <label class="chk"><input type="checkbox" id="showHidden"> include hidden</label>
          <span class="hint" id="showCount"></span>
        </div>
        <div class="showlist" id="showList"><span class="hint">loading show list…</span></div>
        ${syncHint()}`;
      fetchShows().then(() => renderShowList(), (e) => { $('#showList').innerHTML = `<span class="hint warn">Could not load show list: ${esc(e.message)}</span>`; });
    } else {
      const bands = state.bc?.bands || [];
      const labels = c.bandcamp?.labels || [];
      const ex = c.bandcamp?.exclude || [];
      $('#bcEditor').innerHTML = `
        <p class="hint">Following as <b>${esc(c.bandcamp?.fan || '—')}</b> on Bandcamp (${bands.length} artists/labels). Changes here apply after the next build (~2 min after commit, or the next 3-hourly run).</p>
        <form class="add" data-add="bandcamp"><input placeholder="extra label URL, e.g. https://hyperdub.bandcamp.com" required spellcheck="false"><button class="btn" type="submit">add</button></form>
        ${labels.length ? `<div class="chips"><span class="hint">extra:</span>${labels.map((u) => chip(u.replace(/^https?:\/\//, ''), 'bclabel', u)).join('')}</div>` : ''}
        ${ex.length ? `<div class="chips"><span class="hint">hidden:</span>${ex.map((s) => chip(s, 'bcunhide', s, 'restore')).join('')}</div>` : ''}
        <details><summary>followed (${bands.length}) — × to hide</summary><div class="chips">${bands.map((b) => chip(b.name, 'bchide', b.subdomain || b.url, 'hide')).join('')}</div></details>
        ${syncHint()}`;
    }
  }

  /* Rinse show catalogue (all ~3k shows, cached a day) for the follow checklist */
  let shows = null;
  async function fetchShows() {
    const cached = load(LS.shows, null);
    if (cached?.list && Date.now() - (cached.t || 0) < 864e5) { shows = cached.list; return shows; }
    const d = await rinseQuery('{ showEntries(limit: 6000, orderBy: "title ASC") { slug title ... on show_Entry { showStatus } } }');
    shows = (d.showEntries || []).map((x) => ({ slug: x.slug, title: x.title, hidden: x.showStatus === 'hidden' }));
    save(LS.shows, { t: Date.now(), list: shows });
    return shows;
  }
  function renderShowList() {
    const box = $('#showList'); if (!box || !shows) return;
    const followed = new Set(state.cfg.rinse?.shows || []);
    const q = ($('#showSearch')?.value || '').trim().toLowerCase();
    const withHidden = !!$('#showHidden')?.checked;
    const bySlug = new Map(shows.map((x) => [x.slug, x]));
    const extra = [...followed].filter((sl) => !bySlug.has(sl)).map((sl) => ({ slug: sl, title: sl, hidden: false }));  // followed but not in catalogue
    const titleCount = new Map(); shows.forEach((x) => titleCount.set(x.title.toLowerCase(), (titleCount.get(x.title.toLowerCase()) || 0) + 1));
    let list = [...extra, ...shows].filter((x) => followed.has(x.slug) || withHidden || !x.hidden);
    if (q) list = list.filter((x) => x.title.toLowerCase().includes(q) || x.slug.includes(q));
    else list.sort((a, b) => (followed.has(b.slug) - followed.has(a.slug)) || a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }));
    const row = (x) => `<label class="showrow${followed.has(x.slug) ? ' on' : ''}"><input type="checkbox" data-show="${esc(x.slug)}"${followed.has(x.slug) ? ' checked' : ''}>
      <span class="t">${esc(x.title)}</span>${(titleCount.get(x.title.toLowerCase()) || 0) > 1 || x.title === x.slug ? ` <span class="s">${esc(x.slug)}</span>` : ''}${x.hidden ? ' <span class="badge">hidden</span>' : ''}</label>`;
    const slugLike = q && /^[a-z0-9-]+$/.test(q) && !bySlug.has(q);
    box.innerHTML = (list.map(row).join('') || '<span class="hint">no matches</span>') +
      (slugLike && !list.length ? `<button type="button" class="btn ghost mini" data-addslug="${esc(q)}">follow “${esc(q)}” anyway</button>` : '');
    $('#showCount').textContent = `${followed.size} followed · ${list.length} shown`;
  }
  let cfgTimer = null, cfgPending = { add: 0, rm: 0 };
  function scheduleShowsCommit() {  // batch rapid ticks into one commit (each commit triggers a rebuild)
    clearTimeout(cfgTimer);
    cfgTimer = setTimeout(async () => {
      const { add, rm } = cfgPending; cfgPending = { add: 0, rm: 0 };
      await Promise.all([commitConfig(`rinse shows: +${add} −${rm}`), fetchRinse().then(renderRinse)]);
    }, 2500);
  }
  function toggleShow(slug, on) {
    state.cfg.rinse = state.cfg.rinse || { shows: [] };
    const set = new Set(state.cfg.rinse.shows || []);
    if (on) set.add(slug); else set.delete(slug);
    state.cfg.rinse.shows = [...set].sort();
    cfgPending[on ? 'add' : 'rm']++;
    $('#showCount').textContent = `${set.size} followed`;
    scheduleShowsCommit();
  }

  function toggleEditor(which) {
    const el = which === 'rinse' ? $('#rinseEditor') : $('#bcEditor');
    el.hidden = !el.hidden;
    if (!el.hidden) renderEditor(which);
  }

  async function addSource(kind, raw) {
    if (!raw) return;
    if (kind === 'rinse') {
      const slug = raw.replace(/\/+$/, '').split('/shows/').pop().split(/[/?#]/)[0].trim().toLowerCase();
      if (!slug) return;
      state.cfg.rinse = state.cfg.rinse || { shows: [] };
      const shows = state.cfg.rinse.shows = state.cfg.rinse.shows || [];
      if (shows.includes(slug)) return toast('already added');
      try {
        const d = await rinseQuery(`{ showEntries(slug: ${JSON.stringify([slug])}) { slug title } }`);
        if (!d.showEntries?.length) return toast(`No Rinse show with slug “${slug}”`, 5000);
      } catch (e) { console.warn(e); }
      shows.push(slug); shows.sort();
      renderEditor('rinse');
      await Promise.all([commitConfig(`add rinse show ${slug}`), fetchRinse().then(renderRinse)]);
    } else {
      let url;
      try { url = new URL(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw).origin; } catch { return toast('not a URL'); }
      const bc = state.cfg.bandcamp = state.cfg.bandcamp || { fan: '', labels: [], exclude: [] };
      bc.labels = bc.labels || [];
      if (bc.labels.includes(url)) return toast('already added');
      bc.labels.push(url);
      renderEditor('bandcamp');
      await commitConfig(`add bandcamp label ${url}`);
    }
  }

  async function removeSource(kind, val) {
    const c = state.cfg;
    if (kind === 'rinse') {
      c.rinse.shows = (c.rinse.shows || []).filter((s) => s !== val);
      renderEditor('rinse');
      await Promise.all([commitConfig(`remove rinse show ${val}`), fetchRinse().then(renderRinse)]);
      return;
    }
    c.bandcamp = c.bandcamp || { fan: '', labels: [], exclude: [] };
    if (kind === 'bclabel') { c.bandcamp.labels = (c.bandcamp.labels || []).filter((u) => u !== val); renderEditor('bandcamp'); await commitConfig(`remove bandcamp label ${val}`); }
    else if (kind === 'bchide') { c.bandcamp.exclude = [...new Set([...(c.bandcamp.exclude || []), val])]; renderEditor('bandcamp'); renderBc(); await commitConfig(`hide bandcamp ${val}`); }
    else if (kind === 'bcunhide') { c.bandcamp.exclude = (c.bandcamp.exclude || []).filter((s) => s !== val); renderEditor('bandcamp'); renderBc(); await commitConfig(`unhide bandcamp ${val}`); }
  }

  /* ---------- settings ---------- */
  function openSettings() {
    const dlg = $('#settings'); const f = $('form', dlg);
    f.api.value = state.settings.api || ''; f.key.value = state.settings.key || '';
    $('#sessionInfo', dlg).textContent = state.settings.session
      ? `Logged in · session valid until ${new Date(state.settings.sessionExp).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}`
      : state.settings.key ? 'Logged in with a legacy key link' : 'Not logged in';
    dlg.returnValue = ''; dlg.showModal();
  }
  $('#settings').addEventListener('close', async (ev) => {
    const dlg = ev.target; if (dlg.returnValue !== 'save') return;
    const f = $('form', dlg);
    state.settings = { ...state.settings, api: f.api.value.trim() || API_URL, key: f.key.value.trim() };
    save(LS.settings, state.settings);
    await init();
  });

  function copyText(text) {
    if (!text) return toast('nothing to copy');
    const ok = () => toast('Link copied');
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(ok, () => toast('Copy failed: ' + text, 6000));
    else window.prompt('Copy link', text);
  }

  /* ---------- live BPM (Rinse only; Bandcamp plays inside Bandcamp's iframe) ----------
     Web Audio can only analyse media the page may read cross-origin, so with BPM on the mp3 is streamed through
     the Worker's /audio relay (adds CORS headers). Detection library: realtime-bpm-analyzer (range 90-180). */
  const BPM_LIB = 'https://cdn.jsdelivr.net/npm/realtime-bpm-analyzer@5.0.15/dist/index.esm.js';
  const bpmOn = () => !!state.ui.bpm;
  const relayUrl = (u) => `${(state.settings.api || API_URL).replace(/\/$/, '')}/audio?u=${encodeURIComponent(u)}`;
  let bpmCtx = null, bpmLib = null, bpmCur = null;

  async function attachBpm(audio) {
    const badge = $('#bpmLive'); const li = audio.closest('.item');
    badge.title = li ? `${$('.show', li)?.textContent || ''} ${$('.sub', li)?.textContent || ''}`.trim() : '';
    if (bpmCur && bpmCur.audio !== audio) detachBpm();
    if (bpmCur) return;
    try {
      bpmLib = bpmLib || await import(BPM_LIB);
      bpmCtx = bpmCtx || new (window.AudioContext || window.webkitAudioContext)();
      if (bpmCtx.state === 'suspended') await bpmCtx.resume();
      if (!audio._src) { audio._src = bpmCtx.createMediaElementSource(audio); audio._src.connect(bpmCtx.destination); }  // once per element
      const analyzer = await bpmLib.createRealtimeBpmAnalyzer(bpmCtx, { continuousAnalysis: true, stabilizationTime: 20000 });
      const filter = bpmLib.getBiquadFilter(bpmCtx);
      audio._src.connect(filter); filter.connect(analyzer.node); analyzer.connect(bpmCtx.destination);  // analyzer wraps the worklet node; it outputs silence
      badge.textContent = '… bpm'; badge.hidden = false;
      analyzer.on('bpm', (d) => { const c = d && d.bpm && d.bpm[0]; if (c) badge.textContent = `${Math.round(c.tempo)} bpm`; });
      analyzer.on('bpmStable', (d) => { const c = d && d.bpm && d.bpm[0]; if (c) badge.textContent = `${Math.round(c.tempo)} bpm ✓`; });
      bpmCur = { audio, analyzer, filter, badge };
    } catch (e) {
      console.warn('bpm', e); badge.textContent = 'bpm n/a'; badge.hidden = false;
      toast('BPM analysis failed: ' + e.message, 6000);
    }
  }
  function detachBpm() {
    if (!bpmCur) return;
    try { bpmCur.filter.disconnect(); bpmCur.analyzer.disconnect(); } catch { /* already gone */ }
    bpmCur.badge.hidden = true; bpmCur = null;
  }

  async function refreshBandcamp(btn) {
    if (!apiReady()) return toast('Needs sync (settings) to trigger a rebuild.', 5000);
    btn.disabled = true;
    try { await api('/refresh', { method: 'POST' }); toast('Rebuild started — new Bandcamp data in ~5 min, then reload.', 7000); }
    catch (e) { toast('Could not start rebuild — ' + e.message.replace(/^API \d+: ?/, ''), 10000); }
    finally { setTimeout(() => { btn.disabled = false; }, 10000); }
  }

  /* ---------- events ---------- */
  document.addEventListener('change', (ev) => {
    const t = ev.target;
    if (t.matches('.seenbox input')) {
      const li = t.closest('.item'); setSeen(li.dataset.id, t.checked); save(LS.seen, state.seen); scheduleSeenPush();
      li.classList.toggle('seen', t.checked); updateCounts();
    } else if (t.id === 'hideSeen') { state.ui.hideSeen = t.checked; save(LS.ui, state.ui); document.body.classList.toggle('hide-seen', t.checked); }
    else if (t.id === 'showUpcoming') { state.ui.showUpcoming = t.checked; save(LS.ui, state.ui); renderRinse(); }
    else if (t.id === 'rinseSort') { state.ui.rinseSort = t.value; save(LS.ui, state.ui); renderRinse(); }
    else if (t.id === 'bpmOn') { state.ui.bpm = t.checked; save(LS.ui, state.ui); detachBpm(); renderRinse(true); }
    else if (t.dataset.show) { toggleShow(t.dataset.show, t.checked); t.closest('.showrow')?.classList.toggle('on', t.checked); }
    else if (t.id === 'showHidden') renderShowList();
  });
  document.addEventListener('click', (ev) => {
    const t = ev.target.closest('button'); if (!t) return;
    if (t.matches('.tab')) { state.ui.tab = t.dataset.tab; save(LS.ui, state.ui); renderTabs(); }
    else if (t.matches('.subtab[data-bctab]')) { state.ui.bcTab = t.dataset.bctab; save(LS.ui, state.ui); renderBc(); }
    else if (t.matches('.play')) togglePlayer(t.closest('.item'));
    else if (t.dataset.seen) markAllSeen(t.dataset.seen);
    else if (t.dataset.edit) toggleEditor(t.dataset.edit);
    else if (t.id === 'openSettings' || t.hasAttribute('data-settings')) openSettings();
    else if (t.id === 'logoutBtn') { $('#settings').close('cancel'); logout(); }
    else if (t.dataset.rm) removeSource(t.dataset.rm, t.dataset.val);
    else if (t.dataset.copy !== undefined) copyText(t.dataset.copy);
    else if (t.id === 'bcRefresh') refreshBandcamp(t);
    else if (t.dataset.save) toggleSave(t.dataset.save);
    else if (t.matches('.subtab[data-rtab]')) { state.ui.rinseTab = t.dataset.rtab; save(LS.ui, state.ui); renderRinseTabs(); }
    else if (t.matches('.stamp')) { const a = $('audio', t.closest('.item')); if (a) { a.currentTime = Number(t.dataset.sec); a.play(); } }
    else if (t.hasAttribute('data-stampnow')) {
      const box = t.closest('.notes'), a = $('audio', t.closest('.item')), ta = $('textarea.note', box);
      if (!a || !a.currentTime) return toast('start the player first');
      const sec = Math.floor(a.currentTime), h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), ss = String(sec % 60).padStart(2, '0');
      const stamp = h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
      ta.hidden = false; $('.notebtn', box).classList.add('on');
      ta.value = (ta.value && !ta.value.endsWith('\n') ? ta.value + '\n' : ta.value) + stamp + ' ';
      noteInput(ta); ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
    }
    else if (t.dataset.notetoggle) { const ta = $('textarea.note', t.closest('.notes')); ta.hidden = !ta.hidden; t.classList.toggle('on', !ta.hidden); if (!ta.hidden) { autosize(ta); ta.focus(); } }
    else if (t.dataset.addslug) { toggleShow(t.dataset.addslug, true); $('#showSearch').value = ''; renderShowList(); }
  });
  document.addEventListener('input', (ev) => { if (ev.target.id === 'showSearch') renderShowList(); else if (ev.target.matches('textarea.note')) noteInput(ev.target); });
  document.addEventListener('submit', (ev) => {
    const f = ev.target; if (!f.dataset.add) return;
    ev.preventDefault();
    const inp = $('input', f); const v = inp.value.trim(); inp.value = '';
    addSource(f.dataset.add, v);
  });
  document.addEventListener('play', (ev) => {
    if (ev.target.tagName !== 'AUDIO') return;
    $$('audio').forEach((a) => { if (a !== ev.target) a.pause(); });
    $$('.player').forEach((p) => { p.innerHTML = ''; });
    $$('.btn.play').forEach((b) => { b.textContent = '▶'; });
    $$('.item.playing').forEach((li) => li.classList.remove('playing', 'live'));
    ev.target.closest('.item')?.classList.add('playing', 'live');
    if (bpmOn()) attachBpm(ev.target);
  }, true);
  // paused/stopped: a seen row may now hide (with "hide seen" on)
  document.addEventListener('pause', (ev) => { if (ev.target.tagName === 'AUDIO') ev.target.closest('.item')?.classList.remove('live'); }, true);
  document.addEventListener('ended', (ev) => {  // listened to the end -> mark seen
    if (ev.target.tagName !== 'AUDIO') return;
    const li = ev.target.closest('.item'); if (!li) return;
    li.classList.remove('playing', 'live');
    setSeen(li.dataset.id, true); save(LS.seen, state.seen); scheduleSeenPush(); applySeenToDom();
    toast('Marked as listened');
  }, true);

  function renderTabs() {
    $$('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === state.ui.tab));
    $$('.panel').forEach((p) => p.classList.toggle('active', p.id === state.ui.tab));
  }

  /* ---------- init ---------- */
  async function init() {
    if (keyFromUrl()) save(LS.settings, state.settings);  // legacy personal link: remember the key
    if (!apiReady()) { showLogin(); return; }
    hideLogin();
    const local = load(LS.cfg, null);
    state.cfg = await loadConfig();
    if (apiReady() && local?._localEdits) {
      if (confirm('You have show/label edits saved only in this browser. Sync them now?')) {
        state.cfg = local; await commitConfig('sync local edits');
      } else { delete local._localEdits; save(LS.cfg, state.cfg); }
    }
    document.body.classList.toggle('hide-seen', !!state.ui.hideSeen);
    $('#hideSeen').checked = !!state.ui.hideSeen;
    $('#showUpcoming').checked = !!state.ui.showUpcoming;
    $('#rinseSort').value = state.ui.rinseSort || 'added';
    $('#bpmOn').checked = !!state.ui.bpm;
    renderTabs();
    $$('.editor').forEach((e) => { if (!e.hidden) renderEditor(e.id === 'rinseEditor' ? 'rinse' : 'bandcamp'); });
    const hadLocal = Object.keys(state.seen).length > 0;
    await Promise.allSettled([
      pullSeen(),
      pullSaved(),
      fetchRinse().then(renderRinse, (e) => { $('#rinseStatus').textContent = 'Rinse API error: ' + e.message; }),
      fetchBandcamp().then(renderBc, (e) => { $('#bcStatus').textContent = 'Bandcamp data unavailable: ' + e.message; }),
    ]);
    renderRinse(); renderBc(); renderSaved();
    lastFetch = Date.now();
    if (hadLocal) scheduleSeenPush();  // upload marks made on this device before/without sync
  }
  init();
})();
