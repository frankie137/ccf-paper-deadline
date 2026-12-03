/**
 * Local storage persistence for stars, personal notes, theme, timezone, and filter prefs.
 */

const KEYS = {
  STARS: 'paperddl:stars:v1',
  NOTES: 'paperddl:notes:v1',
  PREFS: 'paperddl:prefs:v2',
  THEME: 'paperddl:theme:v1',
};

function safeRead(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function safeWrite(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore quota errors in private browsing
  }
}

export function loadStars() {
  const arr = safeRead(KEYS.STARS, []);
  return new Set(Array.isArray(arr) ? arr : []);
}

export function saveStars(starSet) {
  safeWrite(KEYS.STARS, Array.from(starSet));
}

export function loadNotes() {
  const obj = safeRead(KEYS.NOTES, {});
  return obj && typeof obj === 'object' ? obj : {};
}

export function saveNotes(notesObj) {
  safeWrite(KEYS.NOTES, notesObj);
}

export function loadPrefs() {
  return safeRead(KEYS.PREFS, {
    kind: 'conference',
    rule: 'combined',
    topics: [],
    ranks: [],
    upcomingOnly: false,
    pinStarred: true,
    starredOnly: false,
    sort: 'deadline',
    timezone: 'Asia/Shanghai',
  });
}

export function savePrefs(prefs) {
  safeWrite(KEYS.PREFS, prefs);
}

export function loadTheme() {
  try {
    const saved = localStorage.getItem(KEYS.THEME);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // ignore
  }
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function saveTheme(theme) {
  try {
    localStorage.setItem(KEYS.THEME, theme);
  } catch {
    // ignore
  }
}

export function exportBackupPayload(starsSet, notesObj) {
  return JSON.stringify(
    {
      version: 1,
      exported_at: new Date().toISOString(),
      stars: Array.from(starsSet),
      notes: notesObj,
    },
    null,
    2
  );
}

export function parseBackupPayload(text) {
  const parsed = JSON.parse(text);
  const stars = Array.isArray(parsed.stars) ? parsed.stars.filter((s) => typeof s === 'string') : [];
  const notes = parsed.notes && typeof parsed.notes === 'object' ? parsed.notes : {};
  return { stars, notes };
}
