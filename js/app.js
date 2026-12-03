import {
  exportBackupPayload,
  loadNotes,
  loadPrefs,
  loadStars,
  loadTheme,
  parseBackupPayload,
  saveNotes,
  savePrefs,
  saveStars,
  saveTheme,
} from './storage.js';
import { downloadIcsFile, getCalendarFeedUrls } from './ics.js';

const RANK_SCORE = { A: 3, B: 2, C: 1, N: 0 };

const state = {
  meta: null,
  topics: [],
  conferences: [],
  journals: [],
  stars: loadStars(),
  notes: loadNotes(),
  prefs: loadPrefs(),
  search: '',
  showMoreTopics: false,
  activeDetailId: null,
};

// ---------- Helpers ----------
function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getEffectiveRank(venue) {
  const r = venue.rank || {};
  if (state.prefs.rule === 'ccf') return r.ccf || 'N';
  if (state.prefs.rule === 'thcpl') return r.thcpl || 'N';
  return r.combined || 'N';
}

function getTimezoneLabel() {
  const tz = state.prefs.timezone || 'Asia/Shanghai';
  if (tz === 'Asia/Shanghai') return '北京时间 (UTC+8)';
  if (tz === 'Etc/GMT+12') return 'AoE (UTC-12)';
  return Intl.DateTimeFormat().resolvedOptions().timeZone || '本地时间';
}

function formatInTimezone(isoStr) {
  if (!isoStr) return '待公布 (TBD)';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return '待公布 (TBD)';
  const tz = state.prefs.timezone || 'Asia/Shanghai';
  const opts = {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  };
  if (tz !== 'local') {
    opts.timeZone = tz;
  }
  try {
    const formatted = new Intl.DateTimeFormat('zh-CN', opts).format(d).replace(/\//g, '-');
    const suffix = tz === 'Asia/Shanghai' ? ' 北京' : tz === 'Etc/GMT+12' ? ' AoE' : '';
    return `${formatted}${suffix}`;
  } catch {
    return d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  }
}

function formatShortDate(isoStr) {
  if (!isoStr) return '';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return '';
  const tz = state.prefs.timezone === 'local' ? undefined : state.prefs.timezone || 'Asia/Shanghai';
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      timeZone: tz,
    })
      .format(d)
      .replace(/\//g, '-');
  } catch {
    return isoStr.slice(5, 10);
  }
}

function formatCountdown(isoStr) {
  if (!isoStr) return { text: '截稿日期待定', cls: 'muted', diffMs: Infinity };
  const target = new Date(isoStr).getTime();
  const diffMs = target - Date.now();
  if (diffMs <= 0) {
    const month = new Date(isoStr).getUTCMonth() + 1;
    return { text: `等下届 · 往期 ${month} 月`, cls: 'muted', diffMs };
  }
  const totalSec = Math.floor(diffMs / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);

  let cls = 'calm';
  if (days < 14) cls = 'urgent';
  else if (days < 45) cls = 'soon';

  const text =
    days > 0
      ? `${days} 天 ${String(hours).padStart(2, '0')} 时 ${String(mins).padStart(2, '0')} 分`
      : `${hours} 时 ${String(mins).padStart(2, '0')} 分`;
  return { text, cls, diffMs };
}

let toastTimer = null;
function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2400);
}

// ---------- Filtering & Sorting ----------
function getTopicMap() {
  const map = new Map();
  for (const t of state.topics) map.set(t.id, t);
  return map;
}

function getFilteredVenues() {
  const list = state.prefs.kind === 'journal' ? state.journals : state.conferences;
  const query = state.search.trim().toLowerCase();
  const selectedTopics = new Set(state.prefs.topics || []);
  const selectedRanks = new Set(state.prefs.ranks || []);

  const filtered = list.filter((v) => {
    if (state.prefs.starredOnly && !state.stars.has(v.id)) return false;

    if (
      state.prefs.kind === 'conference' &&
      state.prefs.upcomingOnly &&
      !state.prefs.starredOnly &&
      !query &&
      v.status !== 'upcoming'
    ) {
      return false;
    }

    if (selectedTopics.size > 0) {
      const vTopics = v.topics || [];
      const hit = vTopics.some((t) => selectedTopics.has(t));
      if (!hit) return false;
    }

    if (selectedRanks.size > 0) {
      const eff = getEffectiveRank(v);
      if (!selectedRanks.has(eff)) return false;
    }

    if (query) {
      const note = state.notes[v.id] || '';
      const haystack = `${v.title} ${v.full} ${v.sub_label || ''} ${v.note || ''} ${note} ${v.place || ''} ${v.publisher || ''}`.toLowerCase();
      if (!haystack.includes(query)) return false;
    }

    return true;
  });

  const pinStarred = Boolean(state.prefs.pinStarred);
  const rawSort = state.prefs.sort || (state.prefs.kind === 'journal' ? 'rank' : 'deadline');
  const sortMode = state.prefs.kind === 'journal' && rawSort === 'deadline' ? 'rank' : rawSort;

  filtered.sort((a, b) => {
    if (pinStarred) {
      const sa = state.stars.has(a.id) ? 0 : 1;
      const sb = state.stars.has(b.id) ? 0 : 1;
      if (sa !== sb) return sa - sb;
    }

    if (state.prefs.kind === 'conference' && sortMode === 'deadline') {
      const statusOrder = { upcoming: 0, tbd: 1, passed: 2 };
      const oa = statusOrder[a.status] ?? 2;
      const ob = statusOrder[b.status] ?? 2;
      if (oa !== ob) return oa - ob;
      if (a.status === 'upcoming') {
        const ta = new Date(a.deadline_utc).getTime();
        const tb = new Date(b.deadline_utc).getTime();
        if (ta !== tb) return ta - tb;
      }
      const ra = RANK_SCORE[getEffectiveRank(a)] ?? 0;
      const rb = RANK_SCORE[getEffectiveRank(b)] ?? 0;
      if (ra !== rb) return rb - ra;
      return a.title.localeCompare(b.title);
    }

    if (sortMode === 'rank') {
      const ra = RANK_SCORE[getEffectiveRank(a)] ?? 0;
      const rb = RANK_SCORE[getEffectiveRank(b)] ?? 0;
      if (ra !== rb) return rb - ra;
      if (a.is_audio_core !== b.is_audio_core) return a.is_audio_core ? -1 : 1;
      if (state.prefs.kind === 'conference') {
        const statusOrder = { upcoming: 0, tbd: 1, passed: 2 };
        const oa = statusOrder[a.status] ?? 2;
        const ob = statusOrder[b.status] ?? 2;
        if (oa !== ob) return oa - ob;
        if (a.deadline_utc && b.deadline_utc) {
          return new Date(a.deadline_utc).getTime() - new Date(b.deadline_utc).getTime();
        }
      }
      return a.title.localeCompare(b.title);
    }

    return a.title.localeCompare(b.title);
  });

  return filtered;
}

// ---------- Rendering ----------
function renderRankBreakdown(v) {
  const ccf = v.rank?.ccf && v.rank.ccf !== 'N' ? v.rank.ccf : '—';
  const th = v.rank?.thcpl && v.rank.thcpl !== 'N' ? v.rank.thcpl : '—';
  const thBoost = state.prefs.rule === 'combined' && v.boosted_by === 'thcpl';
  const ccfBoost = state.prefs.rule === 'combined' && v.boosted_by === 'ccf';

  return `
    <span class="source-breakdown" title="CCF 第七版 (2026) 与 清华 TH-CPL (2019) 对照">
      <span class="${ccfBoost ? 'boost-up' : ''}">CCF ${ccf}</span>
      <span>·</span>
      <span class="${thBoost ? 'boost-up' : ''}">清华 ${th}${thBoost ? '↑' : ''}</span>
    </span>
  `;
}

function renderTopicPills() {
  const primaryEl = document.getElementById('topic-primary');
  const moreEl = document.getElementById('topic-more');
  const selected = new Set(state.prefs.topics || []);
  const currentList = state.prefs.kind === 'journal' ? state.journals : state.conferences;

  const counts = new Map();
  for (const v of currentList) {
    if (state.prefs.kind === 'conference' && state.prefs.upcomingOnly && v.status !== 'upcoming') continue;
    for (const t of v.topics || []) {
      counts.set(t, (counts.get(t) || 0) + 1);
    }
  }

  const focusTopics = state.topics.filter((t) => t.group === 'focus');
  const moreTopics = state.topics.filter((t) => t.group !== 'focus');
  const anyMoreSelected = moreTopics.some((t) => selected.has(t.id));

  primaryEl.innerHTML =
    `<button type="button" class="topic-chip ${selected.size === 0 ? 'active' : ''}" data-topic="ALL">全部领域</button>` +
    focusTopics
      .map(
        (t) =>
          `<button type="button" class="topic-chip ${selected.has(t.id) ? 'active' : ''}" data-topic="${t.id}">
            ${esc(t.label)} <span class="topic-chip-count">${counts.get(t.id) || 0}</span>
          </button>`
      )
      .join('') +
    `<button type="button" class="topic-chip toggle-more" id="btn-toggle-more">
      ${state.showMoreTopics || anyMoreSelected ? '收起更多 ▴' : '更多 CS 领域 ▾'}
    </button>`;

  moreEl.classList.toggle('hidden', !(state.showMoreTopics || anyMoreSelected));
  moreEl.innerHTML = moreTopics
    .map(
      (t) =>
        `<button type="button" class="topic-chip ${selected.has(t.id) ? 'active' : ''}" data-topic="${t.id}">
          ${esc(t.label)} <span class="topic-chip-count">${counts.get(t.id) || 0}</span>
        </button>`
    )
    .join('');
}

function cleanCardComment(comment) {
  if (!comment) return '';
  const cleaned = comment
    .replace(/Date-only milestones.*$/i, '')
    .replace(/Time-only.*$/i, '')
    .trim()
    .replace(/[.;,\s]+$/, '');
  return cleaned.length > 60 ? cleaned.slice(0, 58) + '…' : cleaned;
}

function renderConferenceCard(v, topicMap) {
  const effRank = getEffectiveRank(v);
  const rankLabel = effRank === 'N' ? '领域专会' : `${effRank} 类`;
  const isStarred = state.stars.has(v.id);
  const personalNote = state.notes[v.id] || '';
  const cd = formatCountdown(v.deadline_utc);
  const latestAcc = v.accept_rates?.[0];
  const topicTags = (v.topics || [])
    .slice(0, 4)
    .map((id) => topicMap.get(id)?.short || id);

  const milestones = [];
  if (v.abstract_utc) milestones.push(`摘要 ${formatShortDate(v.abstract_utc)}`);
  if (v.rebuttal_utc) milestones.push(`Rebuttal ${formatShortDate(v.rebuttal_utc)}`);
  if (v.decision_utc) milestones.push(`通知 ${formatShortDate(v.decision_utc)}`);

  return `
    <article class="venue-card ${isStarred ? 'is-starred' : ''} ${v.status === 'passed' ? 'is-passed' : ''}" data-id="${esc(v.id)}">
      <div class="venue-main">
        <div class="venue-head">
          <button type="button" class="star-btn ${isStarred ? 'active' : ''}" data-action="star" data-id="${esc(v.id)}" title="${isStarred ? '取消星标' : '星标收藏'}" aria-label="星标">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round">
              <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
            </svg>
          </button>
          <a class="venue-title" href="${esc(v.link || v.dblp || '#')}" target="_blank" rel="noopener">
            ${esc(v.title)}
            ${v.year ? `<span class="venue-year">${esc(v.year)}</span>` : ''}
          </a>
          <span class="rank-badge rank-${effRank}">${rankLabel}</span>
          ${renderRankBreakdown(v)}
          ${v.is_arr ? '<span class="micro-tag arr" title="经 ACL Rolling Review 滚动审稿">ARR</span>' : ''}
          ${topicTags.map((t) => `<span class="micro-tag">${esc(t)}</span>`).join('')}
        </div>

        <p class="venue-full">${esc(v.full)}</p>

        <div class="venue-meta">
          ${
            v.date
              ? `<span class="meta-item"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg>${esc(v.date)}</span>`
              : ''
          }
          ${
            v.place
              ? `<span class="meta-item"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>${esc(v.place)}</span>`
              : ''
          }
          ${
            latestAcc
              ? `<span class="meta-item"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M18 20V10M12 20V4M6 20v-6"/></svg>录用率 ${esc(latestAcc.label || `${latestAcc.rate}%`)}</span>`
              : ''
          }
        </div>

        ${(() => {
          const shortComment = cleanCardComment(v.round_comment);
          const text = v.note
            ? shortComment && !v.note.includes(shortComment)
              ? `${v.note} · ${shortComment}`
              : v.note
            : shortComment;
          return text ? `<p class="venue-note">${esc(text)}</p>` : '';
        })()}
        ${personalNote ? `<div class="personal-note">✎ ${esc(personalNote)}</div>` : ''}
      </div>

      <div class="venue-side">
        <div class="countdown ${cd.cls}" data-countdown-utc="${esc(v.deadline_utc || '')}">${cd.text}</div>
        <div class="deadline-exact">${formatInTimezone(v.deadline_utc)}</div>
        ${
          milestones.length
            ? `<div class="milestone-row">${milestones.map((m) => `<span class="milestone-pill">${esc(m)}</span>`).join('')}</div>`
            : ''
        }
        <div class="card-actions">
          <button type="button" class="action-btn cal-btn" data-action="ics" data-id="${esc(v.id)}" ${!v.deadline_utc ? 'disabled title="截稿日期待公布"' : 'title="下载 .ics 并添加到 Apple / iCloud 日历"'}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18M12 14v4M10 16h4"/></svg>
            日历
          </button>
          <button type="button" class="action-btn" data-action="detail" data-id="${esc(v.id)}">
            详情${personalNote ? '·记' : ''}
          </button>
          ${
            v.link
              ? `<a class="action-btn" href="${esc(v.link)}" target="_blank" rel="noopener">官网 ↗</a>`
              : ''
          }
        </div>
      </div>
    </article>
  `;
}

function renderJournalCard(v, topicMap) {
  const effRank = getEffectiveRank(v);
  const rankLabel = effRank === 'N' ? '领域推荐' : `${effRank} 类`;
  const isStarred = state.stars.has(v.id);
  const personalNote = state.notes[v.id] || '';
  const topicTags = (v.topics || [])
    .slice(0, 4)
    .map((id) => topicMap.get(id)?.short || id);

  return `
    <article class="venue-card ${isStarred ? 'is-starred' : ''}" data-id="${esc(v.id)}">
      <div class="venue-main">
        <div class="venue-head">
          <button type="button" class="star-btn ${isStarred ? 'active' : ''}" data-action="star" data-id="${esc(v.id)}" title="${isStarred ? '取消星标' : '星标收藏'}" aria-label="星标">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round">
              <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
            </svg>
          </button>
          <a class="venue-title" href="${esc(v.link || '#')}" target="_blank" rel="noopener">
            ${esc(v.title)}
          </a>
          <span class="rank-badge rank-${effRank}">${rankLabel}</span>
          ${renderRankBreakdown(v)}
          ${topicTags.map((t) => `<span class="micro-tag">${esc(t)}</span>`).join('')}
        </div>

        <p class="venue-full">${esc(v.full)}</p>

        <div class="venue-meta">
          ${v.publisher ? `<span class="meta-item">出版商：${esc(v.publisher)}</span>` : ''}
          <span class="meta-item">${esc(v.sub_label)}</span>
        </div>

        ${v.note ? `<p class="venue-note">${esc(v.note)}</p>` : ''}
        ${personalNote ? `<div class="personal-note">✎ ${esc(personalNote)}</div>` : ''}
      </div>

      <div class="venue-side">
        <div class="journal-metrics">
          ${v.cas ? `<span class="metric-chip cas-${v.cas}">中科院 ${v.cas}区</span>` : ''}
          ${v.jif ? `<span class="metric-chip">IF ${esc(v.jif)}</span>` : ''}
          ${v.quartile ? `<span class="metric-chip">JCR ${esc(v.quartile)}</span>` : ''}
        </div>
        <div class="card-actions">
          <button type="button" class="action-btn" data-action="detail" data-id="${esc(v.id)}">
            详情 / 笔记
          </button>
          ${
            v.link
              ? `<a class="action-btn" href="${esc(v.link)}" target="_blank" rel="noopener">主页 ↗</a>`
              : ''
          }
        </div>
      </div>
    </article>
  `;
}

function renderAll() {
  // Sync control states
  document.querySelectorAll('.kind-tab').forEach((btn) => {
    const active = btn.dataset.kind === state.prefs.kind;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });

  document.querySelectorAll('.rule-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.rule === state.prefs.rule);
  });

  const selectedRanks = new Set(state.prefs.ranks || []);
  document.querySelectorAll('.rank-pill').forEach((btn) => {
    btn.classList.toggle('active', selectedRanks.has(btn.dataset.rank));
  });

  const starFilterBtn = document.getElementById('btn-starred-only');
  starFilterBtn.classList.toggle('active', Boolean(state.prefs.starredOnly));
  starFilterBtn.setAttribute('aria-pressed', String(Boolean(state.prefs.starredOnly)));
  document.getElementById('starred-count').textContent = String(state.stars.size);

  document.getElementById('wrap-upcoming-only').classList.toggle('hidden', state.prefs.kind === 'journal');
  document.getElementById('chk-upcoming-only').checked = Boolean(state.prefs.upcomingOnly);
  document.getElementById('chk-pin-starred').checked = Boolean(state.prefs.pinStarred);

  const sortSelect = document.getElementById('sort-select');
  const ddlOption = sortSelect.querySelector('option[value="deadline"]');
  ddlOption.hidden = state.prefs.kind === 'journal';
  if (state.prefs.kind === 'journal' && state.prefs.sort === 'deadline') {
    sortSelect.value = 'rank';
  } else {
    sortSelect.value = state.prefs.sort || 'deadline';
  }

  const hasFilters =
    Boolean(state.search.trim()) ||
    (state.prefs.topics?.length || 0) > 0 ||
    (state.prefs.ranks?.length || 0) > 0 ||
    Boolean(state.prefs.starredOnly);
  document.getElementById('btn-reset').classList.toggle('hidden', !hasFilters);

  document.getElementById('count-conf').textContent = String(state.conferences.length);
  document.getElementById('count-journal').textContent = String(state.journals.length);
  document.getElementById('tz-indicator').textContent = getTimezoneLabel();

  renderTopicPills();

  const items = getFilteredVenues();
  const listEl = document.getElementById('venue-list');
  const emptyEl = document.getElementById('empty-state');
  const topicMap = getTopicMap();

  const ruleText =
    state.prefs.rule === 'combined'
      ? '综合取高 (CCF七版 ∪ 清华2019)'
      : state.prefs.rule === 'ccf'
      ? '仅 CCF 第七版'
      : '仅清华 TH-CPL 2019';
  const kindLabel = state.prefs.kind === 'journal' ? '本期刊' : '个会议';
  document.getElementById('result-summary').textContent = `显示 ${items.length} ${kindLabel} · ${ruleText}`;

  if (items.length === 0) {
    listEl.innerHTML = '';
    emptyEl.classList.remove('hidden');
    return;
  }

  emptyEl.classList.add('hidden');
  listEl.innerHTML = items
    .map((v) =>
      state.prefs.kind === 'journal'
        ? renderJournalCard(v, topicMap)
        : renderConferenceCard(v, topicMap)
    )
    .join('');
}

function tickCountdowns() {
  document.querySelectorAll('[data-countdown-utc]').forEach((el) => {
    const utc = el.dataset.countdownUtc;
    if (!utc) return;
    const cd = formatCountdown(utc);
    el.textContent = cd.text;
    el.className = `countdown ${cd.cls}`;
  });
}

// ---------- Modals ----------
function findVenueById(id) {
  return (
    state.conferences.find((c) => c.id === id) ||
    state.journals.find((j) => j.id === id) ||
    null
  );
}

function openDetailModal(id) {
  const v = findVenueById(id);
  if (!v) return;
  state.activeDetailId = id;

  const effRank = getEffectiveRank(v);
  document.getElementById('detail-title').textContent = `${v.title}${v.year ? ` ${v.year}` : ''}`;
  document.getElementById('detail-rank-badge').innerHTML = `<span class="rank-badge rank-${effRank}">${
    effRank === 'N' ? '领域专会' : `${effRank} 类`
  }</span>`;
  document.getElementById('detail-full').textContent = v.full;

  const currentNote = state.notes[v.id] || '';
  const bodyParts = [];

  bodyParts.push(`
    <div class="detail-grid">
      <div class="detail-kv"><label>CCF 第七版 (2026)</label><div class="val">${v.rank?.ccf && v.rank.ccf !== 'N' ? `CCF ${v.rank.ccf}` : '未收录'}</div></div>
      <div class="detail-kv"><label>清华 TH-CPL (2019)</label><div class="val">${v.rank?.thcpl && v.rank.thcpl !== 'N' ? `清华 ${v.rank.thcpl}` : '未收录'}</div></div>
      <div class="detail-kv"><label>所属大类</label><div class="val">${esc(v.sub_label)}</div></div>
      <div class="detail-kv"><label>${v.kind === 'journal' ? '影响因子 / 分区' : '地点与会期'}</label><div class="val">${
        v.kind === 'journal'
          ? esc([v.jif ? `IF ${v.jif}` : '', v.quartile || '', v.cas ? `中科院 ${v.cas}区` : ''].filter(Boolean).join(' · ') || '—')
          : esc([v.date, v.place].filter(Boolean).join(' · ') || 'TBD')
      }</div></div>
    </div>
  `);

  if (v.note) {
    bodyParts.push(`<div class="cal-guide"><strong>说明：</strong>${esc(v.note)}</div>`);
  }

  if (v.kind === 'conference' && v.rounds?.length) {
    bodyParts.push(`
      <div class="cal-section">
        <h3>时间节点 (${esc(getTimezoneLabel())})</h3>
        <div class="timeline-list">
          ${v.rounds
            .map(
              (r) => `
            <div class="timeline-item">
              <span>${esc(r.comment || '截稿截止')}</span>
              <span class="mono">${formatInTimezone(r.deadline_utc)}</span>
            </div>
          `
            )
            .join('')}
          ${
            v.abstract_utc
              ? `<div class="timeline-item"><span>摘要截止 (Abstract)</span><span class="mono">${formatInTimezone(v.abstract_utc)}</span></div>`
              : ''
          }
          ${
            v.rebuttal_utc
              ? `<div class="timeline-item"><span>Rebuttal 截止</span><span class="mono">${formatInTimezone(v.rebuttal_utc)}</span></div>`
              : ''
          }
          ${
            v.decision_utc
              ? `<div class="timeline-item"><span>录用通知</span><span class="mono">${formatInTimezone(v.decision_utc)}</span></div>`
              : ''
          }
        </div>
      </div>
    `);
  }

  if (v.accept_rates?.length) {
    bodyParts.push(`
      <div class="cal-section">
        <h3>历史录用率</h3>
        <div class="timeline-list">
          ${v.accept_rates
            .map(
              (a) => `
            <div class="timeline-item">
              <span>${esc(a.year)} 年</span>
              <span class="mono">${esc(a.label || `${a.rate}%`)}</span>
            </div>
          `
            )
            .join('')}
        </div>
      </div>
    `);
  }

  bodyParts.push(`
    <div class="note-editor-wrap">
      <label for="detail-note-input">我的个人投稿笔记（仅保存在当前浏览器）</label>
      <textarea id="detail-note-input" class="note-textarea" placeholder="例如：主实验 1 月中跑完，冲这一轮；或记录审稿意见要点…">${esc(currentNote)}</textarea>
    </div>
  `);

  document.getElementById('detail-body').innerHTML = bodyParts.join('');

  const isStarred = state.stars.has(v.id);
  document.getElementById('detail-footer').innerHTML = `
    <div class="cal-export-row">
      <button type="button" class="btn-outline btn-sm" id="detail-star-btn">
        ${isStarred ? '★ 已星标' : '☆ 星标收藏'}
      </button>
      ${
        v.kind === 'conference' && v.deadline_utc
          ? `<button type="button" class="btn-outline btn-sm" id="detail-ics-btn">+ 添加到 iCloud 日历</button>`
          : ''
      }
      ${v.link ? `<a class="btn-outline btn-sm" href="${esc(v.link)}" target="_blank" rel="noopener">打开官网 ↗</a>` : ''}
      ${v.dblp ? `<a class="btn-outline btn-sm" href="${esc(v.dblp)}" target="_blank" rel="noopener">DBLP ↗</a>` : ''}
    </div>
    <button type="button" class="btn-solid btn-sm" id="detail-save-note">保存笔记</button>
  `;

  document.getElementById('detail-star-btn').onclick = () => {
    toggleStar(v.id);
    openDetailModal(v.id);
  };
  const icsBtn = document.getElementById('detail-ics-btn');
  if (icsBtn) {
    icsBtn.onclick = () => triggerSingleIcs(v);
  }
  document.getElementById('detail-save-note').onclick = () => {
    const val = document.getElementById('detail-note-input').value.trim();
    if (val) state.notes[v.id] = val;
    else delete state.notes[v.id];
    saveNotes(state.notes);
    renderAll();
    closeModal('detail-modal');
    showToast(val ? '笔记已保存' : '已清除笔记');
  };

  document.getElementById('detail-modal').classList.remove('hidden');
}

function openCalendarModal() {
  const feeds = getCalendarFeedUrls();
  document.getElementById('feed-url-audio').textContent = feeds.audioWebcal;
  document.getElementById('feed-url-all').textContent = feeds.allWebcal;
  document.getElementById('btn-sub-audio').href = feeds.isLocal ? './calendars/audio-ai.ics' : feeds.audioWebcal;
  document.getElementById('btn-sub-all').href = feeds.isLocal ? './calendars/all.ics' : feeds.allWebcal;
  document.getElementById('local-webcal-tip').classList.toggle('hidden', !feeds.isLocal);

  const starredConfs = state.conferences.filter((c) => state.stars.has(c.id) && c.deadline_utc);
  document.getElementById('cal-starred-count').textContent = String(starredConfs.length);

  document.getElementById('calendar-modal').classList.remove('hidden');
}

function openBackupModal() {
  const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone || '本地';
  document.getElementById('local-tz-name').textContent = localTz;
  document.querySelectorAll('input[name="tz"]').forEach((r) => {
    r.checked = r.value === (state.prefs.timezone || 'Asia/Shanghai');
  });
  document.getElementById('backup-star-count').textContent = String(state.stars.size);
  document.getElementById('backup-note-count').textContent = String(Object.keys(state.notes).length);
  document.getElementById('backup-status').classList.add('hidden');
  document.getElementById('backup-modal').classList.remove('hidden');
}

function closeModal(id) {
  document.getElementById(id)?.classList.add('hidden');
}

// ---------- Actions ----------
function toggleStar(id) {
  if (state.stars.has(id)) {
    state.stars.delete(id);
    showToast('已取消星标');
  } else {
    state.stars.add(id);
    showToast('已加入星标收藏 ★');
  }
  saveStars(state.stars);
  renderAll();
}

function triggerSingleIcs(venue) {
  const slug = venue.title.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const count = downloadIcsFile([venue], `${slug}-${venue.year || 'ddl'}.ics`, `${venue.title} 截稿提醒`);
  if (count > 0) {
    showToast(`已生成 ${venue.title} 日历文件，打开即可导入 iCloud 日历`);
  } else {
    showToast('该会议暂无确定截稿日期');
  }
}

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  saveTheme(theme);
}

function persistAndRender() {
  savePrefs(state.prefs);
  renderAll();
}

// ---------- Event Wiring ----------
function bindEvents() {
  // Kind tabs
  document.querySelectorAll('.kind-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.prefs.kind = btn.dataset.kind;
      persistAndRender();
    });
  });

  // Ranking rule switcher
  document.querySelectorAll('.rule-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.prefs.rule = btn.dataset.rule;
      persistAndRender();
    });
  });

  // Starred-only filter
  document.getElementById('btn-starred-only').addEventListener('click', () => {
    state.prefs.starredOnly = !state.prefs.starredOnly;
    persistAndRender();
  });

  // Search
  const searchInput = document.getElementById('search-input');
  searchInput.addEventListener('input', (e) => {
    state.search = e.target.value;
    renderAll();
  });

  // Keyboard shortcut '/' to search, 'Escape' to close modal
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      ['detail-modal', 'calendar-modal', 'backup-modal'].forEach(closeModal);
      return;
    }
    if (
      e.key === '/' &&
      document.activeElement?.tagName !== 'INPUT' &&
      document.activeElement?.tagName !== 'TEXTAREA'
    ) {
      e.preventDefault();
      searchInput.focus();
    }
  });

  // Topic pills (delegation)
  document.querySelector('.topics-wrap').addEventListener('click', (e) => {
    const moreBtn = e.target.closest('#btn-toggle-more');
    if (moreBtn) {
      state.showMoreTopics = !state.showMoreTopics;
      renderTopicPills();
      return;
    }
    const chip = e.target.closest('.topic-chip[data-topic]');
    if (!chip) return;
    const topicId = chip.dataset.topic;
    if (topicId === 'ALL') {
      state.prefs.topics = [];
    } else {
      const set = new Set(state.prefs.topics || []);
      if (set.has(topicId)) set.delete(topicId);
      else set.add(topicId);
      state.prefs.topics = Array.from(set);
    }
    persistAndRender();
  });

  // Rank pills
  document.querySelectorAll('.rank-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      const rank = btn.dataset.rank;
      const set = new Set(state.prefs.ranks || []);
      if (set.has(rank)) set.delete(rank);
      else set.add(rank);
      state.prefs.ranks = Array.from(set);
      persistAndRender();
    });
  });

  // Checkboxes & sort
  document.getElementById('chk-upcoming-only').addEventListener('change', (e) => {
    state.prefs.upcomingOnly = e.target.checked;
    persistAndRender();
  });
  document.getElementById('chk-pin-starred').addEventListener('change', (e) => {
    state.prefs.pinStarred = e.target.checked;
    persistAndRender();
  });
  document.getElementById('sort-select').addEventListener('change', (e) => {
    state.prefs.sort = e.target.value;
    persistAndRender();
  });

  // Reset filters
  const resetFilters = () => {
    state.search = '';
    searchInput.value = '';
    state.prefs.topics = [];
    state.prefs.ranks = [];
    state.prefs.starredOnly = false;
    persistAndRender();
  };
  document.getElementById('btn-reset').addEventListener('click', resetFilters);
  document.getElementById('btn-empty-reset').addEventListener('click', resetFilters);

  // Venue list delegation
  document.getElementById('venue-list').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const { action, id } = btn.dataset;
    if (action === 'star') toggleStar(id);
    else if (action === 'detail') openDetailModal(id);
    else if (action === 'ics') {
      const v = findVenueById(id);
      if (v) triggerSingleIcs(v);
    }
  });

  // Topbar modals & theme
  document.getElementById('btn-calendar-modal').addEventListener('click', openCalendarModal);
  document.getElementById('btn-backup-modal').addEventListener('click', openBackupModal);
  document.getElementById('tz-indicator').addEventListener('click', openBackupModal);
  document.getElementById('btn-theme').addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme') || 'light';
    applyTheme(cur === 'dark' ? 'light' : 'dark');
  });

  // Close modals
  document.querySelectorAll('.modal-close').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.close));
  });
  document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) backdrop.classList.add('hidden');
    });
  });

  // Calendar copy & export buttons
  document.querySelectorAll('[data-copy]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const text = document.getElementById(btn.dataset.copy)?.textContent || '';
      try {
        await navigator.clipboard.writeText(text);
        showToast('已复制订阅链接');
      } catch {
        showToast('请手动长按复制上方链接');
      }
    });
  });

  document.getElementById('btn-export-starred-ics').addEventListener('click', () => {
    const starred = state.conferences.filter((c) => state.stars.has(c.id) && c.deadline_utc);
    const n = downloadIcsFile(starred, 'my-starred-deadlines.ics', '我的星标学术会议');
    showToast(n > 0 ? `已导出 ${n} 个星标会议到日历文件` : '还没有带截稿日期的星标会议');
  });

  document.getElementById('btn-export-filtered-ics').addEventListener('click', () => {
    const prevKind = state.prefs.kind;
    state.prefs.kind = 'conference';
    const filtered = getFilteredVenues().filter((c) => c.status === 'upcoming' && c.deadline_utc);
    state.prefs.kind = prevKind;
    const n = downloadIcsFile(filtered, 'filtered-deadlines.ics', '筛选学术会议截稿');
    showToast(n > 0 ? `已导出 ${n} 个即将截稿的会议` : '当前筛选下没有即将截稿的会议');
  });

  // Timezone radios
  document.querySelectorAll('input[name="tz"]').forEach((radio) => {
    radio.addEventListener('change', (e) => {
      state.prefs.timezone = e.target.value;
      persistAndRender();
      showToast(`已切换为 ${getTimezoneLabel()}`);
    });
  });

  // Starred JSON backup export/import
  document.getElementById('btn-export-json').addEventListener('click', () => {
    const content = exportBackupPayload(state.stars, state.notes);
    const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `paperddl-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('已导出星标与笔记备份');
  });

  const fileInput = document.getElementById('import-file-input');
  document.getElementById('btn-import-json').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const { stars, notes } = parseBackupPayload(text);
      stars.forEach((id) => state.stars.add(id));
      Object.assign(state.notes, notes);
      saveStars(state.stars);
      saveNotes(state.notes);
      renderAll();
      openBackupModal();
      const status = document.getElementById('backup-status');
      status.textContent = `导入成功：合并了 ${stars.length} 个星标与 ${Object.keys(notes).length} 条笔记。`;
      status.classList.remove('hidden');
    } catch {
      showToast('备份文件格式无效');
    }
    fileInput.value = '';
  });
}

// ---------- Boot ----------
async function init() {
  applyTheme(loadTheme());
  bindEvents();

  try {
    const res = await fetch(`./data/venues.json?v=${Date.now()}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    state.meta = data.meta;
    state.topics = data.topics || [];
    state.conferences = data.conferences || [];
    state.journals = data.journals || [];

    if (state.meta?.generated_at) {
      const syncDate = formatInTimezone(state.meta.generated_at);
      document.getElementById('sync-time').textContent = `同步于 ${syncDate}`;
    }

    renderAll();
    setInterval(tickCountdowns, 30 * 1000);
  } catch (err) {
    console.error(err);
    document.getElementById('venue-list').innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">!</div>
        <p class="empty-title">数据加载失败</p>
        <p class="empty-sub">请通过 HTTP 服务或 GitHub Pages 访问本页面（如 <code>python3 -m http.server</code>）。</p>
      </div>
    `;
  }
}

init();
