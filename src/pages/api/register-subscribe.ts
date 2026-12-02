export const prerender = false;

import type { APIRoute } from 'astro';
import { getGoogleAccessToken } from '../../lib/google-auth';

const SUBSCRIPTION_LABELS: Record<string, string> = {
  '12_months': '12 Months',
  '6_months': '6 Months',
  'custom': 'Custom',
};

const OFFER_LABELS: Record<string, string> = {
  '12_months': '12M',
  '6_months': '6M',
  'custom': 'Custom',
};

// A custom contract isn't one of the two standard terms, so its terms live in a document
// instead: the registrar pastes its link and it reaches the customer in their welcome
// email. Only this plan has one, and it is required for it — see the handler below.
const PLANS_NEEDING_CONTRACT_LINK = new Set(['custom']);

// Brevo template 71, "Onboarding Custom" — the custom-contract counterpart to the
// "Onboarding 12M"/"Onboarding 6M" templates. It reads the link as {{ params.contractLink }},
// and a template param only exists on a transactional send: there is nowhere to put one
// on a contact, so a list automation cannot supply it. That is why this route sends the
// email itself rather than leaving it to an automation on list 33.
//
// Which also means: do NOT add a send step for this template to any automation on list
// 33, or the customer gets the same email twice.
const CUSTOM_CONTRACT_TEMPLATE_ID = 71;

// Sends the welcome email for a custom contract. Returns null on success, or a short
// reason on failure — the caller reports that to the registrar, because for this plan
// the email IS the delivery of the contract.
async function sendCustomContractEmail(
  apiKey: string, firstName: string, lastName: string, email: string, contractLink: string,
): Promise<string | null> {
  try {
    const res = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'api-key': apiKey },
      body: JSON.stringify({
        templateId: CUSTOM_CONTRACT_TEMPLATE_ID,
        to: [{ email, name: `${firstName} ${lastName}`.trim() }],
        params: { contractLink },
      }),
    });
    if (res.status === 201 || res.status === 200 || res.status === 202) return null;
    return `Brevo returned ${res.status}: ${(await res.text()).slice(0, 200)}`;
  } catch (err) {
    return String(err).slice(0, 200);
  }
}

// The onboarded-leads log for /register. Its own spreadsheet and its own service
// account (GOOGLE_SERVICE_ACCOUNT_JSON_NEW), separate from the other sheets on this
// site — no fallback to the main service account, since this one is scoped to this
// route only.
const LEAD_HEADERS = ['First Name', 'Last Name', 'Email', 'Phone', 'Date', 'Offer', 'Contract Link'];
const LEAD_LAST_COL = 'G';

type Tab = { title: string; sheetId: number };

function quote(title: string): string {
  return "'" + title.replace(/'/g, "''") + "'";
}

// A tab's gid is not its position — read the first tab by index and write back to
// that exact title, never a hardcoded "Sheet1" that might not be the first tab.
async function resolveFirstTab(spreadsheetId: string, token: string): Promise<Tab | null> {
  const res = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=sheets.properties(sheetId,title,index)`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  if (!res.ok) return null;
  const data = await res.json() as { sheets?: { properties?: { sheetId?: number; title?: string; index?: number } }[] };
  const props = (data.sheets ?? [])
    .map((s) => s.properties)
    .filter((p): p is { sheetId: number; title: string; index: number } =>
      !!p && typeof p.sheetId === 'number' && typeof p.title === 'string' && typeof p.index === 'number')
    .sort((a, b) => a.index - b.index);
  const first = props[0];
  return first ? { title: first.title, sheetId: first.sheetId } : null;
}

async function logLead(firstName: string, lastName: string, email: string, phone: string, subscriptionType: string, contractLink: string): Promise<void> {
  const sheetId = import.meta.env.GOOGLE_SHEET_REGISTER;
  const creds = import.meta.env.GOOGLE_SERVICE_ACCOUNT_JSON_NEW;
  if (!sheetId || !creds) return;

  const token = await getGoogleAccessToken(creds);
  const tab = await resolveFirstTab(sheetId, token);
  if (!tab) return;

  const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const range = encodeURIComponent(`${quote(tab.title)}!A:${LEAD_LAST_COL}`);

  const existing = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${range}?majorDimension=ROWS`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  const existingRows = existing.ok ? ((await existing.json() as { values?: unknown[][] }).values ?? []) : [];

  // Write the header on a fresh sheet, and also widen it on a sheet that predates the
  // Contract Link column — otherwise the rows below would carry a value in column G
  // under no heading at all.
  const headerRow = existingRows[0] ?? [];
  if (existingRows.length === 0 || headerRow.length < LEAD_HEADERS.length) {
    await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/`
        + `${encodeURIComponent(`${quote(tab.title)}!A1:${LEAD_LAST_COL}1`)}?valueInputOption=RAW`,
      { method: 'PUT', headers: auth, body: JSON.stringify({ values: [LEAD_HEADERS] }) },
    );
  }

  const row = [firstName, lastName, email, phone, new Date().toLocaleDateString('en-GB'), OFFER_LABELS[subscriptionType] ?? subscriptionType, contractLink];
  await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${range}:append`
      + '?valueInputOption=RAW&insertDataOption=INSERT_ROWS',
    { method: 'POST', headers: auth, body: JSON.stringify({ values: [row] }) },
  );
}

// Plain list IDs, not secrets — committed directly so this route works without any
// Cloudflare env var setup. BREVO_API_KEY (the actual credential) still comes from
// the environment, same as every other route on this site.
const LIST_IDS: Record<string, number> = {
  '6_months': 26,
  '12_months': 27,
  'custom': 33,
};

function getListId(subscriptionType: string): number | null {
  return LIST_IDS[subscriptionType] ?? null;
}

function json(data: unknown, status: number): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export const POST: APIRoute = async ({ request }) => {
  try {
    const body = await request.json();
    const firstName = typeof body.firstName === 'string' ? body.firstName.trim() : '';
    const lastName = typeof body.lastName === 'string' ? body.lastName.trim() : '';
    const email = typeof body.email === 'string' ? body.email.trim() : '';
    const phone = typeof body.phone === 'string' ? body.phone.trim() : '';
    const subscriptionType = typeof body.subscriptionType === 'string' ? body.subscriptionType.trim() : '';
    const contractLinkRaw = typeof body.contractLink === 'string' ? body.contractLink.trim() : '';

    if (!firstName || !lastName || !email || !phone || !subscriptionType) {
      return json({ success: false, error: 'Missing required fields' }, 400);
    }
    if (!SUBSCRIPTION_LABELS[subscriptionType]) {
      return json({ success: false, error: 'Invalid subscription type' }, 400);
    }

    // The link is only meaningful for the plans that have one, and is dropped rather
    // than stored for the others — a 6M registration carrying a contract link is a
    // stale field from the form, not an instruction.
    const needsContract = PLANS_NEEDING_CONTRACT_LINK.has(subscriptionType);
    const contractLink = needsContract ? contractLinkRaw : '';
    if (needsContract) {
      // Checked here as well as in the browser: this is what goes into an email that
      // reaches a paying customer, so a bad value must not get as far as Brevo.
      let ok = false;
      try {
        const u = new URL(contractLink);
        ok = u.protocol === 'http:' || u.protocol === 'https:';
      } catch { /* not a URL at all */ }
      if (!ok) {
        return json({ success: false, error: 'A custom contract needs a valid https link to the contract' }, 400);
      }
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return json({ success: false, error: 'Invalid email address' }, 400);
    }
    // E.164: a leading + then 7–15 digits — the shape Brevo's SMS attribute expects.
    // The client already builds the number in this form; this just guards against a
    // direct API call bypassing that.
    if (!/^\+\d{7,15}$/.test(phone)) {
      return json({ success: false, error: 'Invalid phone number' }, 400);
    }

    const apiKey = import.meta.env.BREVO_API_KEY;
    if (!apiKey) {
      return json({ success: false, error: 'Server is not configured for subscriptions' }, 500);
    }

    const listId = getListId(subscriptionType);

    const brevoBody: Record<string, unknown> = {
      email,
      attributes: {
        FIRSTNAME: firstName,
        LASTNAME: lastName,
        SMS: phone,
        SUBSCRIPTION_TYPE: SUBSCRIPTION_LABELS[subscriptionType],
      },
      updateEnabled: true,
    };
    if (listId) brevoBody.listIds = [listId];

    function postContact(payload: Record<string, unknown>) {
      return fetch('https://api.brevo.com/v3/contacts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'api-key': apiKey },
        body: JSON.stringify(payload),
      });
    }

    let res = await postContact(brevoBody);

    // updateEnabled resolves a duplicate EMAIL, but not a duplicate SMS — if that
    // number is already attached to a different contact, Brevo hard-rejects the whole
    // request. Retry once without the phone so the registration still goes through;
    // the number simply stays on whichever contact already owns it.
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

    // The contact now exists and is on its list, so for 6M/12M the automation on that
    // list takes it from here. A custom contract's email carries the contract link as a
    // template param, which only a transactional send can supply, so it goes out here.
    const emailError = needsContract
      ? await sendCustomContractEmail(apiKey, firstName, lastName, email, contractLink)
      : null;

    // Best-effort lead log — Brevo is the system of record for the subscription
    // itself, so a Sheets hiccup here must not turn a successful registration into
    // an error response. Logged even when the email failed: the customer is registered
    // either way, and the row is the only record of which contract they were sent.
    try {
      await logLead(firstName, lastName, email, phone, subscriptionType, contractLink);
    } catch (err) {
      console.error('register-subscribe: failed to log lead to sheet', err);
    }

    // Registered, but the one thing this plan exists to deliver didn't arrive. Say so
    // rather than showing the success page: for a custom contract a silent email
    // failure means the customer never receives their contract at all. Re-submitting
    // is safe — updateEnabled makes the contact call idempotent — so retrying simply
    // sends the email again.
    if (emailError) {
      console.error('register-subscribe: custom contract email failed', emailError);
      return json({
        success: false,
        error: 'Customer registered, but the contract email failed to send. Submit again to retry it — re-registering the same customer is safe.',
      }, 502);
    }

    return json({ success: true }, 200);
  } catch (err) {
    return json({ success: false, error: String(err) }, 500);
  }
};
