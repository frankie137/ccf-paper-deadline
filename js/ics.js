/**
 * RFC 5545 .ics calendar generator & Apple / iCloud Calendar download / webcal helpers.
 */

function escapeIcs(text) {
  return String(text || '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

function foldLine(line) {
  const encoder = new TextEncoder();
  if (encoder.encode(line).length <= 75) return line;
  const out = [];
  let cur = '';
  for (const ch of line) {
    if (encoder.encode(cur + ch).length > 75) {
      out.push(cur);
      cur = ' ' + ch;
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out.join('\r\n');
}

function formatUtcStamp(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    date.getUTCFullYear() +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    'T' +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    'Z'
  );
}

function buildVenueEvents(venue, nowStamp) {
  if (!venue.deadline_utc) return [];
  const ddl = new Date(venue.deadline_utc);
  if (Number.isNaN(ddl.getTime())) return [];

  const start = new Date(ddl.getTime() - 3600 * 1000);
  const rank = venue.rank?.combined || 'N';
  const rankTag = rank !== 'N' ? `[${rank}]` : '[专会]';
  const year = venue.year || '';
  const summary = `${rankTag} ${venue.title} ${year} 截稿`.trim();

  const descParts = [
    venue.full,
    `综合评级: ${rank !== 'N' ? rank : '无'} (CCF第七版: ${venue.rank?.ccf || 'N'} / 清华2019: ${venue.rank?.thcpl || 'N'})`,
  ];
  if (venue.round_comment) descParts.push(`轮次说明: ${venue.round_comment}`);
  if (venue.note) descParts.push(`备注: ${venue.note}`);
  if (venue.date) descParts.push(`会议日期: ${venue.date}`);
  if (venue.place) descParts.push(`地点: ${venue.place}`);
  if (venue.link) descParts.push(`官网: ${venue.link}`);

  const desc = escapeIcs(descParts.join('\n'));
  const events = [
    'BEGIN:VEVENT',
    `UID:${venue.id}-${year}-ddl@paperddl`,
    `DTSTAMP:${nowStamp}`,
    `DTSTART:${formatUtcStamp(start)}`,
    `DTEND:${formatUtcStamp(ddl)}`,
    `SUMMARY:${escapeIcs(summary)}`,
    `DESCRIPTION:${desc}`,
    `LOCATION:${escapeIcs(venue.place || '')}`,
    ...(venue.link ? [`URL:${venue.link}`] : []),
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    `DESCRIPTION:${escapeIcs(`${venue.title} 距离截稿还有 7 天`)}`,
    'TRIGGER:-P7D',
    'END:VALARM',
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    `DESCRIPTION:${escapeIcs(`${venue.title} 明天截稿！`)}`,
    'TRIGGER:-P1D',
    'END:VALARM',
    'END:VEVENT',
  ];

  // Include Abstract deadline event if present and distinct
  if (venue.abstract_utc) {
    const abs = new Date(venue.abstract_utc);
    if (!Number.isNaN(abs.getTime()) && Math.abs(ddl.getTime() - abs.getTime()) > 3600 * 1000) {
      const absStart = new Date(abs.getTime() - 3600 * 1000);
      events.push(
        'BEGIN:VEVENT',
        `UID:${venue.id}-${year}-abs@paperddl`,
        `DTSTAMP:${nowStamp}`,
        `DTSTART:${formatUtcStamp(absStart)}`,
        `DTEND:${formatUtcStamp(abs)}`,
        `SUMMARY:${escapeIcs(`${rankTag} ${venue.title} ${year} 摘要截止 (Abstract)`.trim())}`,
        `DESCRIPTION:${desc}`,
        ...(venue.link ? [`URL:${venue.link}`] : []),
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        `DESCRIPTION:${escapeIcs(`${venue.title} 摘要截稿前 2 天提醒`)}`,
        'TRIGGER:-P2D',
        'END:VALARM',
        'END:VEVENT'
      );
    }
  }

  return events;
}

export function buildIcsContent(venues, calName = 'PaperDDL 学术截稿') {
  const nowStamp = formatUtcStamp(new Date());
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//PaperDDL CCF-THCPL//CN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeIcs(calName)}`,
    'X-WR-TIMEZONE:Asia/Shanghai',
  ];

  let count = 0;
  for (const v of venues) {
    const ev = buildVenueEvents(v, nowStamp);
    if (ev.length) {
      lines.push(...ev);
      count++;
    }
  }

  lines.push('END:VCALENDAR');
  return {
    count,
    content: lines.map(foldLine).join('\r\n') + '\r\n',
  };
}

export function downloadIcsFile(venues, filename, calName) {
  const { count, content } = buildIcsContent(venues, calName);
  if (count === 0) return 0;

  const blob = new Blob([content], { type: 'text/calendar;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename.endsWith('.ics') ? filename : `${filename}.ics`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
  return count;
}

export function getCalendarFeedUrls() {
  const isLocal =
    location.protocol === 'file:' ||
    location.hostname === 'localhost' ||
    location.hostname === '127.0.0.1';
  const basePath = location.pathname.replace(/\/[^/]*$/, '/');
  const httpBase = `${location.origin}${basePath}`;
  const webcalBase = httpBase.replace(/^https?:/, 'webcal:');

  return {
    isLocal,
    audioHttp: `${httpBase}calendars/audio-ai.ics`,
    audioWebcal: `${webcalBase}calendars/audio-ai.ics`,
    allHttp: `${httpBase}calendars/all.ics`,
    allWebcal: `${webcalBase}calendars/all.ics`,
  };
}
