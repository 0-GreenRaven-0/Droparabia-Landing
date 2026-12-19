export const prerender = false;

import type { APIRoute } from 'astro';
import { getGoogleAccessToken } from '../../lib/google-auth';

// Records how far a subscriber got into the VSL, for the people who never send a second
// request of their own.
//
// The watch columns are filled by /api/subscribe, which only hears from a visitor again
// when they submit the survey. Anyone who subscribes, watches part of the video and then
// closes the tab leaves those two cells blank forever — and since the booking CTA unlocks
// at 40%, that is specifically everyone who stalled below 40%, i.e. the half of the funnel
// that was invisible. The homepage now beacons their figures on page-hide and this writes
// them to the row that is already there.
//
// Deliberately narrow: it finds an existing row by email and overwrites exactly two cells.
// It cannot append a row, touch a contact detail, reach Brevo or fire a Meta event, so the
// worst a bad request can do is misstate one person's watch figures.

// Columns K and L of SHEET_HEADERS in subscribe.ts ('VSL Watched', 'VSL %'). Hard-coded
// rather than derived, because this route writes K:L directly and a header change would
// have to be reflected here by hand either way.
const WATCHED_COL = 'K';
const PERCENT_COL = 'L';

// A sanity bound, not a real limit: the VSL runs ~19 minutes, so anything past a couple of
// hours is a broken clock or a forged post rather than a long sitting.
const MAX_SECONDS = 7200;

type Tab = { title: string; sheetId: number };

function json(data: unknown, status: number) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function normalizeEmail(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function formatClock(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function cleanSeconds(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(MAX_SECONDS, Math.round(n)) : 0;
}

async function resolveFirstTab(spreadsheetId: string, token: string): Promise<Tab | null> {
  const res = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=sheets.properties(sheetId,title,index)`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  if (!res.ok) return null;
  const data = await res.json() as { sheets?: { properties?: { sheetId?: number; title?: string; index?: number } }[] };
  const props = (data.sheets ?? [])
    .map((sheet) => sheet.properties)
    .filter((p): p is { sheetId: number; title: string; index: number } =>
      !!p && typeof p.sheetId === 'number' && typeof p.title === 'string' && typeof p.index === 'number')
    .sort((a, b) => a.index - b.index);
  const first = props[0];
  return first ? { title: first.title, sheetId: first.sheetId } : null;
}

// Sheets quotes a tab name with single quotes and escapes a literal quote by doubling it.
function tabRange(tab: Tab, a1: string): string {
  return `'${tab.title.replace(/'/g, "''")}'!${a1}`;
}

export const POST: APIRoute = async ({ request }) => {
  const sheetId = import.meta.env.GOOGLE_SHEET_VSL;
  const credsJson = import.meta.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!sheetId || !credsJson) return json({ error: 'VSL sheet not configured' }, 503);

  let body: Record<string, unknown>;
  try {
    body = await request.json() as Record<string, unknown>;
  } catch {
    return json({ error: 'Bad request' }, 400);
  }

  const email = normalizeEmail(body.email);
  const watched = cleanSeconds(body.watched);
  const furthest = cleanSeconds(body.furthest);
  const duration = cleanSeconds(body.duration);

  // Without a duration there is no percentage to write, and a furthest of zero means they
  // subscribed and never pressed play — which the blank cells already say.
  if (!email || !email.includes('@') || !duration || !furthest) {
    return json({ error: 'Nothing to record' }, 400);
  }

  const percent = Math.min(100, Math.round((furthest / duration) * 100));

  try {
    const token = await getGoogleAccessToken(credsJson);
    const tab = await resolveFirstTab(sheetId, token);
    if (!tab) return json({ error: 'Sheet unavailable' }, 502);

    // Two columns, not the whole row: the email to find them by and the percentage to
    // compare against. The homepage beacons on every tenth of the video, so this read
    // happens several times per viewer and pulling twelve columns of a 2,000-row sheet
    // each time was most of the cost for none of the answer.
    //
    // The row number is deliberately not cached between calls. Rows are deleted from this
    // sheet whenever someone advances down the funnel, which shifts every row beneath
    // them up by one, so a remembered position can come to point at a different person.
    // Re-reading the email column each time is the only way a write is guaranteed to land
    // on the row it was meant for.
    const res = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values:batchGet`
        + `?ranges=${encodeURIComponent(tabRange(tab, 'B:B'))}`
        + `&ranges=${encodeURIComponent(tabRange(tab, `${PERCENT_COL}:${PERCENT_COL}`))}`
        + '&majorDimension=COLUMNS',
      { headers: { Authorization: `Bearer ${token}` } },
    );
    if (!res.ok) return json({ error: 'Sheet unavailable' }, 502);
    const ranges = ((await res.json()) as { valueRanges?: { values?: string[][] }[] }).valueRanges ?? [];
    const emails = ranges[0]?.values?.[0] ?? [];
    const percents = ranges[1]?.values?.[0] ?? [];

    let rowNumber = 0;
    let existingPercent = 0;
    for (let i = 1; i < emails.length; i++) {
      if (normalizeEmail(emails[i]) === email) {
        rowNumber = i + 1;
        existingPercent = parseInt(String(percents[i] ?? '').replace('%', ''), 10) || 0;
        break;
      }
    }

    // Not on the VSL sheet: they have already moved down the funnel, so their watch figures
    // were recorded on the sheet they moved to and this row no longer exists. Not an error.
    if (!rowNumber) return json({ recorded: false, reason: 'no row' }, 200);

    // Never walk a figure backwards. The beacon fires on every page-hide, so a visitor who
    // watches 80%, leaves, and comes back for thirty seconds in a fresh session would
    // otherwise overwrite the real high-water mark with the new tab's smaller one.
    if (percent <= existingPercent) return json({ recorded: false, reason: 'not further' }, 200);

    await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodeURIComponent(tabRange(tab, `${WATCHED_COL}${rowNumber}:${PERCENT_COL}${rowNumber}`))}?valueInputOption=RAW`,
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ values: [[watched > 0 ? formatClock(watched) : '', `${percent}%`]] }),
      },
    );

    return json({ recorded: true, percent }, 200);
  } catch (err) {
    return json({ error: String(err) }, 502);
  }
};
