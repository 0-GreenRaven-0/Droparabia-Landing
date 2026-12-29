export const prerender = false;

import type { APIRoute } from 'astro';
import { getGoogleAccessToken } from '../../lib/google-auth';
import { checkEmail, honeypotTripped, logRejection } from '../../lib/email-check';

// ── Brevo ────────────────────────────────────────────────────────────────────

function getListId(list: string): number | null {
  switch (list) {
    case 'vsl':               return Number(import.meta.env.BREVO_LIST_VSL_SUBSCRIBED)      || null;
    case 'survey':            return Number(import.meta.env.BREVO_LIST_DIDNT_FINISH_SURVEY)  || null;
    case 'qualified_no_book': return Number(import.meta.env.BREVO_LIST_QUALIFIED_NO_BOOK)    || null;
    case 'unqualified':       return Number(import.meta.env.BREVO_LIST_UNQUALIFIED)          || null;
    case 'booked':            return Number(import.meta.env.BREVO_LIST_BOOKED)               || null;
    default:                  return null;
  }
}

// ── Google Sheets ─────────────────────────────────────────────────────────────

function getSheetId(list: string): string | null {
  switch (list) {
    case 'vsl':               return import.meta.env.GOOGLE_SHEET_VSL               || null;
    case 'survey':            return import.meta.env.GOOGLE_SHEET_SURVEY             || null;
    case 'qualified_no_book': return import.meta.env.GOOGLE_SHEET_QUALIFIED_NO_BOOK  || null;
    case 'unqualified':       return import.meta.env.GOOGLE_SHEET_UNQUALIFIED        || null;
    case 'booked':            return import.meta.env.GOOGLE_SHEET_BOOKED             || null;
    case 'went_to_buy_course': return import.meta.env.GOOGLE_SHEET_WENT_TO_BUY_COURSE || null;
    default:                  return null;
  }
}

// Lists that exist only as a sheet. There's no Brevo list to add them to, so on Brevo
// they're just unlinked from every other list (e.g. dropped from unqualified).
const SHEET_ONLY_LISTS = new Set(['went_to_buy_course']);

// Lists logged to their sheet only, with Brevo left out entirely: the contact isn't
// added to or removed from any Brevo list, so they keep whatever lists they're on.
// "survey" is everyone who opened the survey and hasn't finished it yet.
const NO_BREVO_LISTS = new Set(['survey']);

// Brevo is switched off at the moment. The API key was revoked, so every contact call
// came back 401 — and because the handler forwards Brevo's status, that 401 reached the
// visitor as "Could not subscribe", losing the lead even though the sheet write would
// have been fine. Leads now go to the sheets and to Meta only.
//
// To turn it back on: put a working key in BREVO_API_KEY (here and in the Cloudflare
// dashboard) and set this to true. Nothing else needs changing.
const BREVO_ENABLED = false;

// The only lists a person submits with a keyboard in front of them, so the only ones
// where refusing the address lets them fix it. Every other list arrives after the form
// (the survey's own logs, a Calendly booking, a buy click): the visitor cannot correct
// anything there, and dropping the row over a typo or a DNS hiccup loses a lead we have
// already paid for. Those are checked and logged, never rejected.
const ENFORCE_EMAIL_LISTS = new Set(['vsl']);

function getUnlinkListIds(list: string): number[] {
  const all: Record<string, number> = {
    vsl:               Number(import.meta.env.BREVO_LIST_VSL_SUBSCRIBED)      || 0,
    survey:            Number(import.meta.env.BREVO_LIST_DIDNT_FINISH_SURVEY)  || 0,
    qualified_no_book: Number(import.meta.env.BREVO_LIST_QUALIFIED_NO_BOOK)    || 0,
    unqualified:       Number(import.meta.env.BREVO_LIST_UNQUALIFIED)          || 0,
    booked:            Number(import.meta.env.BREVO_LIST_BOOKED)               || 0,
  };
  return Object.entries(all)
    .filter(([key, id]) => key !== list && id !== 0)
    .map(([, id]) => id);
}


// Strips formatting/country-code prefixes down to the bare national number,
// matching the client-side isValidLebanesePhone logic.
function normalizePhone(raw: string): string {
  let d = (raw || '').replace(/[\s\-()+.]/g, '');
  if (d.startsWith('00961')) d = d.slice(5);
  else if (d.startsWith('961') && d.length >= 10) d = d.slice(3);
  if (d.startsWith('0')) d = d.slice(1);
  return d;
}

function formatPhoneDisplay(digits: string): string {
  if (digits.length === 8) return `${digits.slice(0, 2)} ${digits.slice(2, 5)} ${digits.slice(5)}`;
  return digits;
}

// ── Meta offline-conversion fields ────────────────────────────────────────────

// fbc has one shape: fb.1.<creation time in ms>.<fbclid>. Anything else is dropped
// rather than repaired — a fabricated click id is worse than a blank cell. fbp is the
// pixel's own browser id (fb.1.<ms>.<random>), so the same shape check covers both.
function cleanFbCookie(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const value = raw.trim();
  return /^fb\.1\.\d{10,}\..+$/.test(value) ? value : '';
}

// "Majd Hamdesh" -> { first: 'majd', last: 'hamdesh' }. Everything after the first space
// is the last name, matching how the pixel's advanced matching splits it.
function splitName(raw: unknown): { first: string; last: string } {
  const full = (typeof raw === 'string' ? raw : '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!full) return { first: '', last: '' };
  const at = full.indexOf(' ');
  return at === -1 ? { first: full, last: '' } : { first: full.slice(0, at), last: full.slice(at + 1) };
}

// Numbers now arrive in full international form (+20 100 ...) from the country picker,
// but older callers still send a bare Lebanese national number. Returns what Brevo needs
// (E.164) and what goes on the sheet — Lebanese numbers keep their familiar grouping.
function parsePhone(raw: string): { e164: string; display: string } {
  const trimmed = (raw || '').trim();
  if (trimmed.startsWith('+')) {
    const digits = trimmed.replace(/\D/g, '');
    if (!digits) return { e164: '', display: '' };
    if (digits.startsWith('961')) return { e164: `+${digits}`, display: formatPhoneDisplay(digits.slice(3)) };
    return { e164: `+${digits}`, display: `+${digits}` };
  }
  const national = normalizePhone(trimmed);
  return national ? { e164: `+961${national}`, display: formatPhoneDisplay(national) } : { e164: '', display: '' };
}

// The columns from 'Event Time' on exist to make these rows uploadable to Meta as
// offline conversions: raw values only (Events Manager hashes on ingest), one event per
// row keyed by event_id so a re-upload de-duplicates instead of double-counting.
const SHEET_HEADERS = ['Name', 'Email', 'Phone', 'Date', 'Traffic Source', 'Campaign Name', 'Creative', 'Hook', 'Form Clicked', 'Headline', 'VSL Watched', 'VSL %', 'Survey Answers',
                       'Event Time', 'Phone Raw', 'Phone E164', 'Email Normalized', 'First Name', 'Last Name', 'fbc', 'fbp', 'Event ID', 'Event Name'];

// What each row means to Meta. Only two stages are real conversions; the rest are funnel
// progress markers that exist for us, not for the ad account, so they carry an explicit
// DO_NOT_SEND rather than a blank that an upload script might misread.
//
// A row is only QualifiedLead when the browser actually reached the qualification point
// (both qualifying answers positive), which it signals by sending the event id it fired
// with. The qualified sheet is broader than that — someone who says they're "just looking
// around" but has the budget still lands on it — so the list alone can't decide.
//
// QualifiedLead is a custom event; the standard Lead belongs to VSL subscription and is
// fired browser-side only, so no row carries it.
//
// Schedule and QualifiedLead also fire in the browser, carrying the same id as the row,
// so uploading these rows adds server-side copies that Events Manager de-duplicates
// rather than a second conversion.
const NOT_FOR_META = 'DO_NOT_SEND';
function getEventName(list: string, firedLead: boolean): string {
  if (list === 'booked') return 'Schedule';               // confirmed a call on Calendly
  if (list === 'qualified_no_book' && firedLead) return 'QualifiedLead';
  return NOT_FOR_META;
}
const SURVEY_COL_INDEX = SHEET_HEADERS.indexOf('Survey Answers'); // 0-based, for batchUpdate ranges
const EVENT_ID_COL_INDEX = SHEET_HEADERS.indexOf('Event ID');
// Ranges follow the header list so adding a column doesn't need three edits. A sheet
// still on the old, narrower header row is rewritten on the next append (see
// appendToSheet), leaving existing rows padded with blanks.
const LAST_COL = String.fromCharCode(64 + SHEET_HEADERS.length);

// ── Survey answers column ─────────────────────────────────────────────────────

type SurveyAnswer = { q: string; a: string };

// A guard, not a real constraint: the API accepts far longer list entries, and the
// longest question here (the effort one) lands around 250 characters.
const DROPDOWN_ITEM_MAX = 500;

function parseSurveyAnswers(raw: unknown): SurveyAnswer[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => {
      const rec = item as Partial<SurveyAnswer> | null;
      const q = typeof rec?.q === 'string' ? rec.q.replace(/\s+/g, ' ').trim() : '';
      const a = typeof rec?.a === 'string' ? rec.a.replace(/\s+/g, ' ').trim() : '';
      return { q, a };
    })
    .filter((item) => item.q && item.a)
    .slice(0, 20);
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max - 1).trimEnd() + '…';
}

// The cell holds a short label so the column stays readable at a glance; the label is
// also the first dropdown entry, which keeps the value valid and stops Sheets flagging
// it. Opening the dropdown lists every question with the answer they picked. The same
// text, unclipped and on separate lines, goes on the cell as a note for hovering.
function buildSurveyCell(items: SurveyAnswer[]) {
  const label = items.length === 1 ? 'View 1 answer' : `View ${items.length} answers`;
  const options = [label, ...items.map((item, i) => clip(`${i + 1}. ${item.q} → ${item.a}`, DROPDOWN_ITEM_MAX))];
  const note = items.map((item, i) => `${i + 1}. ${item.q}\n→ ${item.a}`).join('\n\n');
  return { label, options, note };
}

async function applySurveyDropdown(
  spreadsheetId: string, rowNumber: number, options: string[], note: string, token: string,
): Promise<void> {
  // Same gid-0 problem as the delete path: the validation and note were applied to
  // whatever tab happened to be gid 0, not the tab the row was written to.
  const tab = await resolveFirstTab(spreadsheetId, token);
  if (!tab) return;
  const range = {
    sheetId: tab.sheetId,
    startRowIndex: rowNumber - 1,
    endRowIndex: rowNumber,
    startColumnIndex: SURVEY_COL_INDEX,
    endColumnIndex: SURVEY_COL_INDEX + 1,
  };
  await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}:batchUpdate`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requests: [
        {
          setDataValidation: {
            range,
            rule: {
              condition: { type: 'ONE_OF_LIST', values: options.map((value) => ({ userEnteredValue: value })) },
              showCustomUi: true,
              strict: true,
            },
          },
        },
        { repeatCell: { range, cell: { note }, fields: 'note' } },
      ],
    }),
  });
}

// Seconds → m:ss, for the watch-time column.
function formatClock(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function buildTrafficSource(
  source: string, medium: string, referrer: string, entry = '', fbc = '', userAgent = '', ownHost = '',
): string {
  const s = (source || '').toLowerCase().trim();
  const m = (medium || '').toLowerCase().trim();

  // /get-started exists only as the link in the YouTube video descriptions, so anyone
  // whose journey started there came from YouTube — no UTM tag needed, which matters
  // because the YouTube app usually sends no referrer at all.
  if (entry === 'get_started') return m === 'paid' ? 'YouTube Paid Ad' : 'YouTube';

  // Meta's click token carries an "adid" marker (base64 YWRpZA / FkaWQ / hZGlk
  // depending on byte alignment) when the click came from an ad, and nothing when it
  // didn't. fbclid itself is attached to organic Meta clicks too — shares, comments,
  // profile/bio links — so its mere presence is proof of a Meta-sourced visit, not
  // proof of a paid one. This is only consulted below, once UTM and referrer have had
  // first say, and it never overrides either.
  const fbclid = (fbc || '').split('.').slice(3).join('.');
  const fromAnAd = /YWRpZA|FkaWQ|hZGlk/.test(fbclid);

  // UTM-based labels take priority
  if (s) {
    if ((s === 'ig' || s === 'instagram') && m === 'paid') return 'Instagram Paid Ad';
    if ((s === 'fb' || s === 'facebook')  && m === 'paid') return 'Facebook Paid Ad';
    // Meta fills utm_source from {{site_source_name}}: fb, ig, an, msg. The last two
    // had no rule here and fell through to a raw, ugly "an / paid".
    if (s === 'an')                                        return 'Audience Network Paid Ad';
    if (s === 'msg' || s === 'messenger')                  return 'Messenger Paid Ad';
    // Tagging a story link sticker with utm_medium=story lets it separate itself from
    // the ads instead of both arriving untagged and indistinguishable.
    if ((s === 'ig' || s === 'instagram') && m === 'story') return 'Instagram Story';
    if ((s === 'fb' || s === 'facebook')  && m === 'story') return 'Facebook Story';
    if ((s === 'ig' || s === 'instagram'))                 return 'Instagram Organic';
    // The /get-started link in the YouTube description carries utm_source=youtube.
    if (s === 'youtube' || s === 'yt' || s === 'youtu.be') return m === 'paid' ? 'YouTube Paid Ad' : 'YouTube Organic';
    if (s === 'linkedin' || s === 'lnkd.in')              return 'LinkedIn';
    if (s === 'google' && m === 'organic')                 return 'Google Search';
    return [s, m].filter(Boolean).join(' / ');
  }

  // Referrer fallback
  let host = '';
  if (referrer) {
    try { host = new URL(referrer).hostname.replace('www.', ''); } catch { /* keep '' */ }
  }
  // Our own pages are not a source — someone reading /terms and coming back is the
  // same visit, and treating our own domain as a referrer would bury whichever real
  // source actually brought them.
  if (host && ownHost && host === ownHost.replace('www.', '')) host = '';

  if (host) {
    if (host.includes('instagram.com'))                    return fromAnAd ? 'Instagram Paid Ad' : 'Instagram Organic';
    if (host.includes('linkedin.com') || host.includes('lnkd.in')) return 'LinkedIn';
    if (host.includes('facebook.com'))                     return fromAnAd ? 'Facebook Paid Ad' : 'Facebook Organic';
    // youtu.be short links, and the Android app, which reports itself as
    // android-app://com.google.android.youtube rather than a website.
    if (host.includes('youtube') || host === 'youtu.be')   return 'YouTube Organic';
    if (host.includes('google.com'))                       return 'Google Search';
    return host;
  }

  // No tags and no referrer, which is what an in-app browser usually sends. The
  // platform is still named in the user agent, so it need not be guessed blind.
  if (/Instagram/i.test(userAgent))        return fromAnAd ? 'Instagram Paid Ad' : 'Instagram Organic';
  if (/FBAN|FBAV|FB_IAB/i.test(userAgent)) return fromAnAd ? 'Facebook Paid Ad'  : 'Facebook Organic';

  // No UTM, no referrer, no recognizable in-app user agent — but Meta only attaches
  // fbclid to links clicked from inside its own ad/app surfaces, so its presence still
  // proves a Meta-sourced visit even when the ad itself wasn't UTM-tagged. Without
  // this, that traffic silently falls into Direct Visit and looks like it never
  // happened.
  if (fbc) return fromAnAd ? 'Meta Paid Ad (Untagged)' : 'Meta Organic (Untagged)';

  return 'Direct Visit';
}

// How much a Traffic Source label actually tells us, so that moving a lead from one
// sheet to the next can only ever replace a label with a better one. The submission that
// performs a move usually carries no tags at all — sessionStorage may be gone, the
// referrer is our own page, the fbc cookie may have expired — so without this the move
// overwrites a known ad with whatever vaguer guess the bare request could manage.
//   3  a known ad, whether named by UTM or detected from the click token
//   2  a named source: Instagram Organic, Google Search, a referrer host
//   1  Meta-sourced and nothing more than that
//   0  nothing at all
function sourceRank(label: string): number {
  const l = (label || '').trim();
  if (!l || l === 'Direct Visit') return 0;
  // 'Paid Ad' covers everything this file writes now; the bare /\bpaid\b/ catches the
  // older raw "<source> / <medium>" labels still sitting in the sheets, such as
  // "an / paid", which a carried row can perfectly well hand back to us.
  if (/Paid Ad/i.test(l) || /\bpaid\b/i.test(l)) return 3;
  if (/\(Untagged\)/i.test(l))    return 1;
  return 2;
}

// Emails are compared after trimming and lowercasing on both sides. Column B holds the
// address exactly as it was submitted, whitespace and all, so comparing raw values makes
// the lookup miss rows it should find.
// ── Beevi ─────────────────────────────────────────────────────────────────────
// A mirror of each new subscriber into the Beevi "VSL" form, so the same people exist
// there as well as in the sheets. Purely additive: it runs after everything else is
// already stored, in its own guarded block, and can neither change nor undo any of it.
//
// The id is the same one the public embed snippet carries, so it is not a secret and
// does not belong in .env with the keys.
const BEEVI_FORM_ID = '04e8c52f-dd2f-4ee3-a69d-aa67d61c6c84';

async function forwardToBeevi(fields: {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  notes: string;
  page: string;
}): Promise<void> {
  try {
    await fetch(`https://www.beevi.co/api/forms/${BEEVI_FORM_ID}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        // first_name is the form's only required field — a 422 on a blank one would
        // throw the whole submission away, so it always carries something.
        first_name: fields.firstName || fields.email.split('@')[0] || 'Lead',
        last_name: fields.lastName,
        email: fields.email,
        phone: fields.phone,
        // Not asked for anywhere in this funnel; sent empty rather than omitted, which
        // is what the embed itself does for a field left untouched.
        company_name: '',
        industry: '',
        notes: fields.notes,
        // The embed posts both of these on every submission. _beevi_hp is the honeypot
        // and must be present and empty, or Beevi treats the post as a bot.
        _beevi_hp: '',
        _page: fields.page,
      }),
    });
  } catch {
    // Beevi being slow, down, or rejecting the post must never reach the visitor or
    // disturb a lead that is already safely in the sheets.
  }
}

function normalizeEmail(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

// A tab's gid is not its position. The old code read B:B (which resolves to the FIRST tab
// in order) and then deleted those row indices from sheetId 0 (a gid). On any spreadsheet
// whose data is not on gid 0 those are two different tabs, so rows found in one were
// deleted from another. Everything now resolves the tab once and uses both its real gid
// and its name, so a read and the write that follows it cannot disagree.
type Tab = { title: string; sheetId: number };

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

async function removeEmailFromSheet(spreadsheetId: string, email: string, token: string): Promise<void> {
  const wanted = normalizeEmail(email);
  if (!wanted) return;
  const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  // No resolved tab means no delete. Falling back to gid 0 is exactly what removed rows
  // from the wrong tab, so a failed lookup has to be a no-op instead.
  const tab = await resolveFirstTab(spreadsheetId, token);
  if (!tab) return;

  const res  = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(tabRange(tab, 'B:B'))}`,
    { headers: auth },
  );
  const data = await res.json() as { values?: string[][] };
  if (!data.values) return;

  const rowsToDelete: number[] = [];
  data.values.forEach((row, i) => {
    if (i === 0) return; // skip header
    if (normalizeEmail(row[0]) === wanted) rowsToDelete.push(i);
  });
  if (rowsToDelete.length === 0) return;

  // Delete bottom-up so indices stay valid
  const requests = rowsToDelete.reverse().map(rowIndex => ({
    deleteDimension: {
      range: { sheetId: tab.sheetId, dimension: 'ROWS', startIndex: rowIndex, endIndex: rowIndex + 1 },
    },
  }));

  await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}:batchUpdate`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ requests }),
  });
}

// The booked sheet is deliberately absent from this list. Every other sheet records the
// stage someone is currently at, so moving on clears the old row; a booking is a thing
// that happened. Reopening the survey, re-watching the VSL or clicking buy used to delete
// the booking row of anyone who had already booked, taking its ad attribution with it.
// A genuine rebooking updates that row in place instead (findRowByEmail / updateSheetRow).
function movableSheetIds(): string[] {
  return [
    import.meta.env.GOOGLE_SHEET_VSL,
    import.meta.env.GOOGLE_SHEET_SURVEY,
    import.meta.env.GOOGLE_SHEET_QUALIFIED_NO_BOOK,
    import.meta.env.GOOGLE_SHEET_UNQUALIFIED,
    import.meta.env.GOOGLE_SHEET_WENT_TO_BUY_COURSE,
  ].filter(Boolean) as string[];
}

async function removeEmailFromAllSheets(email: string, token: string): Promise<void> {
  await Promise.all(movableSheetIds().map(id => removeEmailFromSheet(id, email, token)));
}

// A lead's real ad attribution lives on whatever row they already have, not on the
// request that moves them: sessionStorage is gone within one tab close, and even the
// fbc cookie can be stale or absent by the time someone comes back to book days later.
// Read every sheet the move below is about to delete from, BEFORE it runs, and hand back
// whichever row still has this email — there's at most one, since a lead sits in exactly
// one of these sheets until it's moved. The caller only uses this to fill in whatever its
// own fresh request is missing, so a real UTM/fbc on the new submission still wins.
// The survey cell holds only 'View 7 answers' as its text; the questions and answers
// live in the cell's note, and the dropdown rebuilds from them. So carrying the survey
// forward means carrying the note, not the text — the text alone would move a label onto
// the new row with nothing behind it, which reads as data but opens to an empty list.
async function readCellNote(
  spreadsheetId: string, tab: Tab, rowNumber: number, columnIndex: number, token: string,
): Promise<string> {
  const range = tabRange(tab, `${String.fromCharCode(65 + columnIndex)}${rowNumber}`);
  const res = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?ranges=${encodeURIComponent(range)}`
      + '&includeGridData=true&fields=sheets/data/rowData/values/note',
    { headers: { Authorization: `Bearer ${token}` } },
  );
  if (!res.ok) return '';
  const data = await res.json() as { sheets?: { data?: { rowData?: { values?: { note?: string }[] }[] }[] }[] };
  return data.sheets?.[0]?.data?.[0]?.rowData?.[0]?.values?.[0]?.note ?? '';
}

// The inverse of buildSurveyCell's note: '1. question\n→ answer', blank line between.
function parseSurveyNote(note: string): SurveyAnswer[] {
  return String(note || '')
    .split(/\n\s*\n/)
    .map((chunk) => {
      const m = chunk.match(/^\s*\d+\.\s([\s\S]*?)\n→\s([\s\S]*)$/);
      return m ? { q: m[1].trim(), a: m[2].trim() } : null;
    })
    .filter((x): x is SurveyAnswer => !!x && !!x.q && !!x.a)
    .slice(0, 20);
}

async function getCarriedAttribution(
  email: string, token: string,
): Promise<{
  trafficSource: string; campaignName: string; creative: string; hook: string;
  fbc: string; fbp: string; vslWatched: string; vslPercent: string; surveyAnswers: SurveyAnswer[];
} | null> {
  const hits = await Promise.all(movableSheetIds().map((id) => findRowByEmail(id, [email], token)));
  const hitIndex = hits.findIndex((h) => h !== null);
  const hit = hitIndex === -1 ? null : hits[hitIndex];
  if (!hit) return null;

  const col = (name: string) => hit.values[SHEET_HEADERS.indexOf(name)] || '';

  // Worth a second request only when the row actually carries a survey.
  const surveyAnswers = col('Survey Answers')
    ? parseSurveyNote(
        await readCellNote(movableSheetIds()[hitIndex], hit.tab, hit.rowNumber, SURVEY_COL_INDEX, token)
          .catch(() => ''),
      )
    : [];

  return {
    trafficSource: col('Traffic Source'),
    // Rows written before macros were stripped still hold '{{campaign.name}}' literals;
    // carrying one forward would plant it on the new row as well.
    campaignName:  cleanUtm(col('Campaign Name')),
    creative:      cleanUtm(col('Creative')),
    hook:          cleanUtm(col('Hook')),
    fbc:           col('fbc'),
    fbp:           col('fbp'),
    // How far they got into the VSL, and what they answered. Each is written once, on
    // whichever row the lead sat on at the time, and the move below deletes that row —
    // so without carrying them a booking loses the watch figures recorded while they
    // were still a subscriber, and a lead moved twice loses its survey.
    vslWatched:    col('VSL Watched'),
    vslPercent:    col('VSL %'),
    surveyAnswers,
  };
}

// Meta substitutes {{campaign.name}}, {{ad.name}} and {{adset.name}} into a link's
// parameters as it serves the ad — but only where the macro was set in the ad's URL
// parameters field. Put anywhere Meta doesn't process, or used in a placement that
// doesn't support it, the braces arrive exactly as typed and "{{campaign.name}}" gets
// written into the sheet as though it were the campaign's name. That is worse than an
// empty cell: it looks like data, it is the same string on every row, and it defeats
// every gap-filling fallback below, all of which test for a blank. Treated as the
// nothing it is, so the real ids can be recovered from another sheet instead.
function cleanUtm(value: unknown): string {
  const v = String(value ?? '').trim();
  if (/\{\{|\}\}/.test(v)) return '';
  // 'Aline+|+VSL+|+21/11/2026' — a plus-for-space that survived because the ad's link
  // was encoded twice: URLSearchParams turned the %2B back into a literal plus instead
  // of the space it stood for. Same campaign as the clean rows, but a different string,
  // so it silently splits every report in two.
  //
  // Only when the value has no spaces of its own. A name may legitimately end in a plus
  // ('General Investment | Broad adv+') and that one already has spaces, so it is left
  // exactly as it is.
  if (v.includes('+') && !/\s/.test(v)) return v.replace(/\+/g, ' ').trim();
  return v;
}

// The numeric id, and nothing else. A name is editable, gets duplicated across
// campaigns and cannot be pasted into Ads Manager; the id is none of those things. The
// name is used only when Meta supplied no id at all, since some identifier beats none.
//
// Meta's lead export prefixes its ids by kind — c:120251548985430783 for a campaign,
// ag: for an ad, as: for an ad set. The number alone is what Ads Manager recognises, so
// the prefix comes off here.
function withId(name: unknown, id: unknown): string {
  return cleanUtm(id).replace(/^[a-z]{1,3}:/i, '') || cleanUtm(name);
}

// ── Cross-source attribution ──────────────────────────────────────────────────
//
// A lead can meet an ad somewhere that never touches this site, and arrive here later
// with nothing to show for it. Two ways that happens, both common:
//
//   · An Instant Form ad. The form opens inside Instagram or Facebook and is filled in
//     there, so there is no click through to us at all — no fbclid, no fbc, no UTM.
//   · The webinar site. They click the ad and land there, and the click token is written
//     to that site's cookie jar. Coming here afterwards on a different device, or even a
//     different browser on the same device, that cookie is simply not readable.
//
// In both cases buildTrafficSource is being asked to identify a visit that genuinely
// carries no evidence, and 'Direct Visit' is the honest answer to the question it was
// given. The evidence exists, it is just on a different sheet, filed under the same
// person. So when the label this request can work out is weaker than a known ad, look
// the person up by email and by phone in the places that would know, and take the ad.
//
// Both sheets are readable with the main service account — no extra credentials.

type PaidMatch = { trafficSource: string; campaignName: string; creative: string; hook: string };

// A Lebanese number reaches us in several shapes (+961 81 216 635, 03317172, 81216635),
// and the two sides of a comparison are rarely written the same way. The last eight
// digits are the subscriber number itself, which is the part that does not vary.
function phoneKey(value: unknown): string {
  const digits = String(value ?? '').replace(/[^0-9]/g, '');
  return digits.length >= 8 ? digits.slice(-8) : '';
}

function emailKey(value: unknown): string {
  const v = String(value ?? '').trim().toLowerCase();
  return v.includes('@') ? v : '';
}

// Reads a whole tab once and hands back the header plus rows, so a caller can address
// columns by name rather than by a position that a new column would silently shift.
async function readTab(
  spreadsheetId: string, token: string,
): Promise<{ header: string[]; rows: string[][] } | null> {
  const tab = await resolveFirstTab(spreadsheetId, token);
  if (!tab) return null;
  const res = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(tabRange(tab, 'A:Z'))}`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  if (!res.ok) return null;
  const values = ((await res.json()) as { values?: string[][] }).values ?? [];
  return values.length ? { header: values[0], rows: values.slice(1) } : null;
}

function columnIndex(header: string[], name: string): number {
  return header.findIndex((h) => String(h).trim().toLowerCase() === name.toLowerCase());
}

// The webinar site records the full click: a Traffic Source it worked out at the time,
// the UTMs, and the fbc the click arrived with. Its label is trusted only when it is an
// ad — an organic row there says nothing this site didn't already know.
async function findPaidOnWebinarSheet(
  email: string, phone: string, token: string,
): Promise<PaidMatch | null> {
  const sheetId = import.meta.env.GOOGLE_SHEET_WEBINAR;
  if (!sheetId) return null;
  const data = await readTab(sheetId, token);
  if (!data) return null;

  const { header, rows } = data;
  const iEmail = columnIndex(header, 'Email');
  const iPhone = columnIndex(header, 'Phone');
  const iLabel = columnIndex(header, 'Traffic Source');
  const iMedium = columnIndex(header, 'UTM Medium');
  const iCampaign = columnIndex(header, 'UTM Campaign');
  const iContent = columnIndex(header, 'UTM Content');
  const iTerm = columnIndex(header, 'UTM Term');
  const iFbc = columnIndex(header, 'fbc');

  for (const row of rows) {
    const sameEmail = !!email && emailKey(row[iEmail]) === email;
    const samePhone = !!phone && phoneKey(row[iPhone]) === phone;
    if (!sameEmail && !samePhone) continue;

    const label = String(row[iLabel] ?? '');
    const medium = String(row[iMedium] ?? '').toLowerCase();
    // The same adid test buildTrafficSource uses, applied to the token that site stored.
    const fbclid = String(row[iFbc] ?? '').split('.').slice(3).join('.');
    const paid = /Paid Ad/i.test(label) || medium === 'paid' || /YWRpZA|FkaWQ|hZGlk/.test(fbclid);
    if (!paid) continue;

    return {
      trafficSource: /Paid Ad/i.test(label) ? label : 'Meta Paid Ad (Webinar)',
      // Raw ids, as that site stores them. An id is not as readable as a name, but it
      // identifies the ad exactly and can be looked up — which is the whole point.
      campaignName: cleanUtm(row[iCampaign]),
      creative: cleanUtm(row[iContent]),
      hook: cleanUtm(row[iTerm]),
    };
  }
  return null;
}

// Instant-form leads. Meta states outright whether the lead was paid, in is_organic, and
// names the ad and campaign — better information than a UTM, since it cannot be dropped
// by a browser. Rows are scanned newest-first so the most recent ad wins when someone has
// filled in more than one form.
async function findPaidOnInstantFormSheet(
  email: string, phone: string, token: string,
): Promise<PaidMatch | null> {
  const sheetId = import.meta.env.GOOGLE_SHEET_GET_TO_KNOW_YOU;
  if (!sheetId) return null;
  const data = await readTab(sheetId, token);
  if (!data) return null;

  const { header, rows } = data;
  const iEmail = columnIndex(header, 'email');
  const iPhone = columnIndex(header, 'phone_number');
  const iOrganic = columnIndex(header, 'is_organic');
  const iAd = columnIndex(header, 'ad_name');
  const iAdId = columnIndex(header, 'ad_id');
  const iCampaign = columnIndex(header, 'campaign_name');
  const iCampaignId = columnIndex(header, 'campaign_id');
  const iAdset = columnIndex(header, 'adset_name');
  const iAdsetId = columnIndex(header, 'adset_id');

  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    const sameEmail = !!email && emailKey(row[iEmail]) === email;
    const samePhone = !!phone && phoneKey(row[iPhone]) === phone;
    if (!sameEmail && !samePhone) continue;
    // Anything other than an explicit 'false' is left alone: a blank means Meta did not
    // say, and guessing 'paid' from silence is how an organic lead gets miscounted.
    if (String(row[iOrganic] ?? '').trim().toLowerCase() !== 'false') continue;

    // Name and id together, never one or the other. The name is what a person reads and
    // the id is what survives a rename and can be looked up in Ads Manager, and a column
    // holding only a name is exactly how an ad becomes unidentifiable later. The pairing
    // is stable per ad, so grouping a report by this column still works.
    return {
      trafficSource: 'Instant Form Paid Ad',
      campaignName: withId(row[iCampaign], row[iCampaignId]),
      creative: withId(row[iAd], row[iAdId]),
      hook: withId(row[iAdset], row[iAdsetId]),
    };
  }
  return null;
}

// Both lookups run together; the webinar's answer is preferred only because it carries a
// click token this site could in principle have seen itself. Either is better than the
// 'Direct Visit' that would otherwise be written. Failures are swallowed deliberately:
// an attribution label must never be the reason a lead fails to be stored.
async function findPaidSourceElsewhere(
  email: unknown, phoneE164: string, token: string,
): Promise<PaidMatch | null> {
  const e = emailKey(email);
  const p = phoneKey(phoneE164);
  if (!e && !p) return null;
  try {
    const [webinar, instantForm] = await Promise.all([
      findPaidOnWebinarSheet(e, p, token).catch(() => null),
      findPaidOnInstantFormSheet(e, p, token).catch(() => null),
    ]);
    return webinar || instantForm;
  } catch {
    return null;
  }
}

// ── Booked sheet: update in place rather than delete and re-append ──

// Finds the first row whose column B matches any of the given addresses, returning the row
// as it stands so the caller can carry forward values that must not be regenerated.
async function findRowByEmail(
  spreadsheetId: string, emails: string[], token: string,
): Promise<{ tab: Tab; rowNumber: number; values: string[] } | null> {
  const wanted = emails.map(normalizeEmail).filter(Boolean);
  if (wanted.length === 0) return null;
  const auth = { Authorization: `Bearer ${token}` };

  const tab = await resolveFirstTab(spreadsheetId, token);
  if (!tab) return null;

  const res = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(tabRange(tab, `A:${LAST_COL}`))}`,
    { headers: auth },
  );
  if (!res.ok) return null;
  const data = await res.json() as { values?: string[][] };
  const rows = data.values ?? [];
  for (let i = 1; i < rows.length; i++) {
    if (wanted.includes(normalizeEmail(rows[i][1]))) {
      return { tab, rowNumber: i + 1, values: rows[i] };
    }
  }
  return null;
}

// Scoped to A:LAST_COL on purpose: the columns the Apps Script appended past it (Meta Sent
// At, Call Outcome, Purchase Value, Currency, Purchase Date, Purchase Event ID, Purchase
// Sent At) sit outside the range and are left untouched, so an updated booking keeps its
// record of what has already been sent to Meta.
async function updateSheetRow(
  spreadsheetId: string, tab: Tab, rowNumber: number, row: string[], token: string,
): Promise<void> {
  const range = tabRange(tab, `A${rowNumber}:${LAST_COL}${rowNumber}`);
  await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(range)}?valueInputOption=RAW`,
    {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ values: [row] }),
    },
  );
}

// Returns the 1-based row the values landed on, so the caller can decorate that cell.
async function appendToSheet(sheetId: string, row: string[], token: string): Promise<number | null> {
  const base = `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values`;
  const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  // Write headers if missing or outdated (column count changed)
  const check = await fetch(`${base}/A1:${LAST_COL}1`, { headers: auth });
  const checkData = await check.json() as { values?: string[][] };
  const existingHeaders = checkData.values?.[0] ?? [];
  if (existingHeaders[0] !== 'Name' || existingHeaders.length < SHEET_HEADERS.length) {
    await fetch(`${base}/A1:${LAST_COL}1?valueInputOption=USER_ENTERED`, {
      method: 'PUT',
      headers: auth,
      body: JSON.stringify({ values: [SHEET_HEADERS] }),
    });
  }

  // RAW, not USER_ENTERED: Sheets was parsing phone numbers as numbers and eating the
  // leading zero ("03317172" became 3317172), and would read a leading + as a formula.
  // RAW stores every cell exactly as sent, as text.
  const res = await fetch(`${base}/A:${LAST_COL}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ values: [row] }),
  });

  // updatedRange reads like "Sheet1!A42:M42".
  const data = await res.json().catch(() => null) as { updates?: { updatedRange?: string } } | null;
  const match = data?.updates?.updatedRange?.match(/![A-Z]+(\d+)/);
  return match ? Number(match[1]) : null;
}

async function incrementBookingCount(sheetId: string, token: string): Promise<void> {
  const base = `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values`;
  const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const today = new Date().toLocaleDateString('en-GB');

  // Ensure headers
  const headerRes = await fetch(`${base}/A1`, { headers: auth });
  const headerData = await headerRes.json() as { values?: string[][] };
  if (!headerData.values || headerData.values[0]?.[0] !== 'Date') {
    await fetch(`${base}/A1:B1?valueInputOption=USER_ENTERED`, {
      method: 'PUT', headers: auth,
      body: JSON.stringify({ values: [['Date', 'Number of Bookings']] }),
    });
  }

  // Read all dates in column A
  const colRes = await fetch(`${base}/A:B`, { headers: auth });
  const colData = await colRes.json() as { values?: string[][] };
  const rows = colData.values || [];

  // Find row index for today (1-based, skip header)
  let todayRowIndex = -1;
  for (let i = 1; i < rows.length; i++) {
    if (rows[i][0] === today) { todayRowIndex = i + 1; break; }
  }

  if (todayRowIndex > 0) {
    // Increment existing count
    const current = parseInt(rows[todayRowIndex - 1][1] || '0', 10);
    await fetch(`${base}/A${todayRowIndex}:B${todayRowIndex}?valueInputOption=USER_ENTERED`, {
      method: 'PUT', headers: auth,
      body: JSON.stringify({ values: [[today, current + 1]] }),
    });
  } else {
    // Append new row for today
    await fetch(`${base}/A:B:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`, {
      method: 'POST', headers: auth,
      body: JSON.stringify({ values: [[today, 1]] }),
    });
  }
}

// ── Handler ───────────────────────────────────────────────────────────────────

export const POST: APIRoute = async ({ request }) => {
  try {
    const body = await request.json();

    // ── Email quality, before anything is written ──
    // Nothing below this block runs for a rejected submission: no sheet row, no Brevo
    // contact, no Meta event. The honeypot answers success so a bot learns nothing.
    if (honeypotTripped(body)) {
      logRejection('honeypot', body.list, '');
      return json({ success: true }, 200);
    }
    if (typeof body.email === 'string' && body.email.trim() !== '') {
      const verdict = await checkEmail(body.email);
      if (!verdict.ok) {
        logRejection(verdict.reason, body.list, body.email);
        if (ENFORCE_EMAIL_LISTS.has(body.list)) {
          return json({ success: false, error: verdict.message }, 422);
        }
      }
    }
    const { name, email, phone, list, utm_source, utm_medium, utm_campaign, utm_content, utm_term, referrer, cta_popup, prev_email,
            headline, vsl_watched_seconds, vsl_furthest_seconds, vsl_duration_seconds } = body;

    // For buildTrafficSource's in-app-browser fallback and its own-domain referrer
    // filter — the request's own host, not a client-supplied one, so it can't be spoofed.
    const requestUserAgent = request.headers.get('User-Agent') || '';
    const requestHost = (() => { try { return new URL(request.url).hostname; } catch { return ''; } })();

    // Visitors who reach the sales page without going through the VSL/survey have no
    // contact info. Their buy click is still logged on the sheet as "Anonymous" with
    // its traffic source; there's no email, so Brevo and the de-dupe pass are skipped.
    if (body.anonymous === true && SHEET_ONLY_LISTS.has(list)) {
      const sheetId   = getSheetId(list);
      const credsJson = import.meta.env.GOOGLE_SERVICE_ACCOUNT_JSON;
      if (!sheetId) {
        return json({ success: false, error: `Unknown or unconfigured list: ${list}` }, 400);
      }
      if (credsJson) {
        const row = [
          'Anonymous', '', '', new Date().toLocaleDateString('en-GB'),
          buildTrafficSource(utm_source || '', utm_medium || '', referrer || '', typeof body.entry === 'string' ? body.entry : '', cleanFbCookie(body.fbc), requestUserAgent, requestHost),
          // Kept as sent, for the same reason as the main row below: there is no email on
          // an anonymous buy click, so nothing can carry these forward afterwards. If the
          // tag is dropped here it is gone for good.
          cleanUtm(utm_campaign),
          cleanUtm(utm_content),
          cleanUtm(utm_term),
          '', typeof headline === 'string' ? headline : '', '', '', '',
          // No contact details on this row, but the click still has a time, an id and
          // whatever Meta cookies the visitor carried.
          String(Math.floor(Date.now() / 1000)), '', '', '', '', '',
          cleanFbCookie(body.fbc), cleanFbCookie(body.fbp), crypto.randomUUID(), getEventName(list, false),
        ];
        await (async () => {
          const token = await getGoogleAccessToken(credsJson);
          await appendToSheet(sheetId, row, token);
        })().catch(() => {});
      }
      return json({ success: true }, 200);
    }

    if (!email || !list) {
      return json({ success: false, error: 'Missing email or list' }, 400);
    }

    const listId = getListId(list);
    const skipBrevo = !BREVO_ENABLED || NO_BREVO_LISTS.has(list);
    const sheetOnly = (SHEET_ONLY_LISTS.has(list) || skipBrevo) && !!getSheetId(list);
    if (!listId && !sheetOnly) {
      return json({ success: false, error: `Unknown or unconfigured list: ${list}` }, 400);
    }

    // An address they were previously filed under (they booked with a different one).
    // Everything below keys off the email, so without this the old list membership and
    // the old sheet row would both be left behind.
    const previousEmail = typeof prev_email === 'string' ? prev_email.trim() : '';
    const hasPreviousEmail = !!previousEmail && previousEmail.toLowerCase() !== String(email).toLowerCase();

    const nameParts = (name || '').trim().split(/\s+/);
    const firstName = nameParts[0] || '';
    const lastName  = nameParts.slice(1).join(' ') || '';
    const parsedPhone = parsePhone(phone || '');

    // ── Brevo ──
    if (!skipBrevo) {
      const unlinkListIds = getUnlinkListIds(list);
      const brevoBody: Record<string, unknown> = {
        email,
        attributes: {
          FIRSTNAME: firstName,
          LASTNAME:  lastName,
          SMS: parsedPhone.e164,
        },
        updateEnabled: true,
      };
      if (listId) brevoBody.listIds = [listId];
      if (unlinkListIds.length > 0) brevoBody.unlinkListIds = unlinkListIds;

      function postContact(body: Record<string, unknown>) {
        return fetch('https://api.brevo.com/v3/contacts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'api-key': import.meta.env.BREVO_API_KEY },
          body: JSON.stringify(body),
        });
      }

      let res = await postContact(brevoBody);

      // `updateEnabled` resolves a duplicate EMAIL, but not a duplicate SMS: if that phone
      // number is already attached to a different contact, Brevo hard-rejects with 400
      // duplicate_parameter and the signup is lost entirely. Retry without the phone so the
      // lead still lands on the right list with their email and name — the phone simply
      // stays on whichever contact already owns it.
      if (res.status === 400) {
        const errText = await res.clone().text();
        let isDuplicateSms = false;
        try {
          const parsed = JSON.parse(errText) as { code?: string; metadata?: { duplicate_identifiers?: string[] } };
          isDuplicateSms =
            parsed.code === 'duplicate_parameter' &&
            Array.isArray(parsed.metadata?.duplicate_identifiers) &&
            parsed.metadata.duplicate_identifiers.includes('SMS');
        } catch { /* non-JSON error body — fall through and report it as-is below */ }

        if (isDuplicateSms) {
          const attributes = { ...(brevoBody.attributes as Record<string, unknown>) };
          delete attributes.SMS;
          res = await postContact({ ...brevoBody, attributes });
        }
      }

      if (res.status !== 201 && res.status !== 204) {
        const errBody = await res.text();
        return json({ success: false, error: errBody }, res.status);
      }

      // Detach the old contact from every list it was on. '' matches no list key, so
      // getUnlinkListIds returns all of them.
      if (hasPreviousEmail) {
        const allListIds = getUnlinkListIds('');
        if (allListIds.length > 0) {
          await fetch(`https://api.brevo.com/v3/contacts/${encodeURIComponent(previousEmail)}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', 'api-key': import.meta.env.BREVO_API_KEY },
            body: JSON.stringify({ unlinkListIds: allListIds }),
          }).catch(() => {});
        }
      }
    }

    // ── Google Sheets (fire after Brevo succeeds, silent fail) ──
    const sheetId   = getSheetId(list);
    const credsJson = import.meta.env.GOOGLE_SERVICE_ACCOUNT_JSON;
    if (sheetId && credsJson) {
      const displayPhone = parsedPhone.display;
      const date         = new Date().toLocaleDateString('en-GB');
      // 'let', not 'const': getCarriedAttribution (below, once the sheet token exists)
      // fills in whichever of these the current request itself has nothing for.
      let trafficSource = buildTrafficSource(utm_source || '', utm_medium || '', referrer || '', typeof body.entry === 'string' ? body.entry : '', cleanFbCookie(body.fbc), requestUserAgent, requestHost);
      // Whatever tags the link carried, stored as sent. These were previously kept only
      // when utm_medium was exactly "paid", which threw away the campaign ids on every
      // other tagged link: story stickers (utm_medium=story), bio links, and any ad whose
      // medium was spelled differently or left blank by whoever built the campaign. The
      // ids are the only part of this row that cannot be worked out again later, so a tag
      // we were handed is never discarded — the Traffic Source label above is what
      // decides paid vs organic, and it does that from the click token, not from here.
      let campaignName   = cleanUtm(utm_campaign);
      let creative       = cleanUtm(utm_content);
      let hook           = cleanUtm(utm_term);

      // Which A/B/C hero hook was on screen when they signed up.
      const headlineVariant = typeof headline === 'string' ? headline : '';

      // Watch time is only known once they've actually played the VSL, so it lands on
      // the survey/booked rows and stays blank on the initial vsl-list row. "Watched"
      // is time actually played (re-watching the same stretch doesn't double-count,
      // skipping ahead doesn't inflate it); the percentage is the furthest point they
      // reached, which is what "how far did they get" usually means.
      const watchedSecs  = Number(vsl_watched_seconds)  || 0;
      const furthestSecs = Number(vsl_furthest_seconds) || 0;
      const durationSecs = Number(vsl_duration_seconds) || 0;
      // 'let', not 'const': the carry-forward below fills any of these three the current
      // request has nothing for. A move usually carries nothing — storage is per-tab and
      // per-device, so a lead booking from their laptop a day later sends no watch figures
      // and no answers, and the row being replaced is about to be deleted.
      let vslWatched = watchedSecs > 0 ? formatClock(watchedSecs) : '';
      let vslPercent = durationSecs > 0 && furthestSecs > 0
        ? Math.min(100, Math.round((furthestSecs / durationSecs) * 100)) + '%'
        : '';
      // What they picked on the survey, one dropdown entry per question.
      const surveyAnswers = parseSurveyAnswers(body.survey_answers);
      let surveyCell = surveyAnswers.length > 0 ? buildSurveyCell(surveyAnswers) : null;

      // Meta offline-conversion fields. event_time is the moment of submission, taken
      // here rather than at export; event_id makes a re-upload de-duplicate.
      const eventTime = String(Math.floor(Date.now() / 1000));
      // The qualification row reuses the id the browser already fired Lead with, so the
      // Conversions API upload de-duplicates against it. Anything else gets a fresh one.
      const clientEventId = typeof body.event_id === 'string' && /^[0-9a-zA-Z-]{8,64}$/.test(body.event_id)
        ? body.event_id
        : '';
      const eventId = clientEventId || crypto.randomUUID();
      const phoneRaw = typeof phone === 'string' ? phone : '';
      const phoneE164 = parsedPhone.e164.replace('+', '');
      const emailNormalized = String(email).trim().toLowerCase();
      const { first: firstNameLc, last: lastNameLc } = splitName(name);
      let fbc = cleanFbCookie(body.fbc);
      let fbp = cleanFbCookie(body.fbp);

      await (async () => {
        const token = await getGoogleAccessToken(credsJson);

        // Read the row this email already has, if any, before removeEmailFromAllSheets
        // below deletes it out from under us — that delete is what was quietly discarding
        // the original ad attribution on every move. Only fills gaps the current request
        // itself left: a real UTM/fbc on this submission is never overwritten.
        const carried = await getCarriedAttribution(email, token);
        if (carried) {
          // Only ever trade up. The stored label wins when it says more than the one this
          // request could work out for itself, and ties keep the current request so a
          // genuine new ad click still replaces an older one. The previous version only
          // did this when the request computed exactly 'Direct Visit', so a returning
          // lead whose move resolved to anything else at all — 'Instagram Organic' off a
          // referrer, 'Meta Organic (Untagged)' off a stale cookie — kept that vaguer
          // label and, worse, fell past the three lines below and lost its campaign ids.
          if (sourceRank(carried.trafficSource) > sourceRank(trafficSource)) {
            trafficSource = carried.trafficSource;
          }
          // Filled in regardless of which label won: these ids cannot be reconstructed
          // from anything else on the row, so a blank here is a permanent loss. A tag on
          // the current request still takes precedence — this only fills gaps.
          if (!campaignName) campaignName = carried.campaignName;
          if (!creative)     creative     = carried.creative;
          if (!hook)         hook         = carried.hook;
          if (!fbc && carried.fbc) fbc = carried.fbc;
          if (!fbp && carried.fbp) fbp = carried.fbp;

          // Gaps only, same rule as above: figures this request actually measured are
          // the newer truth and always win. The percentage is compared numerically, so
          // a stale 100% cannot be replaced by a fresh 40% from a second, shorter visit.
          if (!vslWatched) vslWatched = carried.vslWatched;
          if (!vslPercent) {
            vslPercent = carried.vslPercent;
          } else if (carried.vslPercent) {
            const now  = parseInt(vslPercent, 10) || 0;
            const past = parseInt(carried.vslPercent, 10) || 0;
            if (past > now) {
              vslPercent = carried.vslPercent;
              if (carried.vslWatched) vslWatched = carried.vslWatched;
            }
          }
          // Rebuilt rather than copied: the dropdown and the note are regenerated from
          // the answers, so the new cell behaves like the original instead of being a
          // label with nothing behind it.
          if (!surveyCell && carried.surveyAnswers.length > 0) {
            surveyCell = buildSurveyCell(carried.surveyAnswers);
          }
        }

        // Nothing on this site could identify the visit as an ad, so ask the places that
        // would know. Only when the label is still short of a known ad: a request that
        // arrived with its own UTM or a live click token already has the better answer,
        // and this must not be able to overwrite it with an older campaign.
        if (sourceRank(trafficSource) < 3) {
          const elsewhere = await findPaidSourceElsewhere(email, parsedPhone.e164, token);
          if (elsewhere) {
            trafficSource = elsewhere.trafficSource;
            // Same rule as the carried attribution above — fill gaps, never overwrite a
            // tag this request was actually handed.
            if (!campaignName) campaignName = elsewhere.campaignName;
            if (!creative)     creative     = elsewhere.creative;
            if (!hook)         hook         = elsewhere.hook;
          }
        }

        await removeEmailFromAllSheets(email, token);
        if (hasPreviousEmail) await removeEmailFromAllSheets(previousEmail, token);

        const row = [
          name || '', email, displayPhone, date, trafficSource, campaignName, creative, hook, cta_popup || '', headlineVariant, vslWatched, vslPercent, surveyCell ? surveyCell.label : '',
          eventTime, phoneRaw, phoneE164, emailNormalized, firstNameLc, lastNameLc, fbc, fbp, eventId, getEventName(list, !!clientEventId),
        ];

        // A rebooking updates the row that is already there. Appending a second one would
        // put a second Schedule on the sheet with a different Event ID, which Meta cannot
        // de-duplicate against the first, inflating the conversion count. The previous
        // address is checked too, since rebooking under a different email is the case
        // prev_email exists for.
        const existing = list === 'booked'
          ? await findRowByEmail(sheetId, hasPreviousEmail ? [email, previousEmail] : [email], token)
          : null;

        let rowNumber: number | null;
        if (existing) {
          // The original Event ID stands: it is what was already sent to Meta, and the
          // Apps Script's Meta Sent At beside it still refers to it.
          const originalEventId = existing.values[EVENT_ID_COL_INDEX];
          if (originalEventId) row[EVENT_ID_COL_INDEX] = originalEventId;
          await updateSheetRow(sheetId, existing.tab, existing.rowNumber, row, token);
          rowNumber = existing.rowNumber;
        } else {
          rowNumber = await appendToSheet(sheetId, row, token);
        }

        if (surveyCell && rowNumber) {
          await applySurveyDropdown(sheetId, rowNumber, surveyCell.options, surveyCell.note, token);
        }

        const landingBookingsSheetId = import.meta.env.GOOGLE_SHEET_LANDING_PAGE_BOOKINGS;
        if (list === 'booked' && landingBookingsSheetId) {
          await incrementBookingCount(landingBookingsSheetId, token);
        }
      })().catch(() => {});
    }

    // Mirrored into Beevi only for 'vsl' — the one list a person fills in with a keyboard
    // in front of them, i.e. an actual new subscriber. The other lists are the same
    // people moving through the funnel afterwards (survey logs, a booking, a buy click),
    // so forwarding those too would post the same lead to Beevi four or five times.
    //
    // Its own block, deliberately not folded into the one above: a sheet or Brevo failure
    // there must not skip this, and this must not be able to disturb any of that.
    if (list === 'vsl' && email) {
      const { first, last } = splitName(name);
      await forwardToBeevi({
        firstName: first,
        lastName: last,
        email: String(email),
        phone: parsePhone(typeof phone === 'string' ? phone : '').display,
        // Where the lead came from, so a Beevi entry is not stripped of the attribution
        // the sheet row keeps beside it.
        notes: [
          buildTrafficSource(
            utm_source || '', utm_medium || '', referrer || '',
            typeof body.entry === 'string' ? body.entry : '',
            cleanFbCookie(body.fbc), requestUserAgent, requestHost,
          ),
          utm_campaign ? `Campaign: ${utm_campaign}` : '',
          utm_content ? `Creative: ${utm_content}` : '',
        ].filter(Boolean).join(' · '),
        page: typeof body.page === 'string' ? body.page : 'https://join.droparabia.com/',
      }).catch(() => {});
    }

    return json({ success: true }, 200);

  } catch (err) {
    return json({ success: false, error: String(err) }, 500);
  }
};

function json(data: unknown, status: number) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
