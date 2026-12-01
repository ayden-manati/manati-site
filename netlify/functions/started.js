// Netlify Function: /api/started
// Called by Nati straight after an applicant verifies their code. Remembers
// their contact details so we can follow up if they do not finish.
import { json, checkVerified, normalisePhone, normaliseEmail, limiter, clientIpOf } from "../lib/otp.js";
import { store, keyFor } from "../lib/dropoff.js";
import { approvedCampaign } from "../lib/campaign.js";
import { normaliseId, saIdOk } from "../lib/said.js";
import { checkInvite } from "../lib/invite.js";

// Follow-up consent (POPIA s69). Accept the browser's tick time only if it is a sane recent ISO time.
function followupTs(v) {
  const t = Date.parse(v || "");
  return Number.isFinite(t) && t <= Date.now() + 60 * 1000 && t >= Date.now() - 24 * 60 * 60 * 1000 ? new Date(t).toISOString() : new Date().toISOString();
}
// True when any valid SA ID number belongs to someone under 18 today. Only this yes/no is kept, never the ID.
export function anyUnder18(ids, now = new Date()) {
  for (const raw of Array.isArray(ids) ? ids.slice(0, 3) : []) {
    const id = normaliseId(String(raw || ""));
    if (!saIdOk(id)) continue;
    const yy = +id.slice(0, 2), mm = +id.slice(2, 4), dd = +id.slice(4, 6);
    const cy = now.getUTCFullYear() % 100;
    const year = (yy <= cy ? 2000 : 1900) + yy;
    const eighteenth = Date.UTC(year + 18, mm - 1, dd);
    if (now.getTime() < eighteenth) return true;
  }
  return false;
}

const ipLimit = limiter(10 * 60 * 1000, 10);
const clip = (v, n) => (v === undefined || v === null ? null : String(v).trim().slice(0, n) || null);

export default async (req) => {
  if (req.method !== "POST") return json(405, { ok: false });
  if (ipLimit(clientIpOf(req))) return json(429, { ok: false });
  let body; try { body = await req.json(); } catch (_) { return json(400, { ok: false }); }
  const vt = checkVerified(body && body.verifiedToken);
  if (!vt) return json(403, { ok: false });
  const d = (body && body.data) || {};
  // Age update after an ID number was entered: keep the original record (and its drop-off timer), add the flag only.
  if (Array.isArray(body && body.ids)) {
    try {
      const k = keyFor(vt.ch, vt.to), prev = await store().get(k, { type: "json" });
      if (prev) { prev.minor = prev.minor || anyUnder18(body.ids); await store().setJSON(k, prev); }
    } catch (e) { console.log("started age update failed", String(e).slice(0, 120)); }
    return json(200, { ok: true });
  }
  const rec = {
    at: Date.now(), ch: vt.ch, to: vt.to,
    who: d.who === "Sponsor" ? "Sponsor" : "Student",
    first: clip(d.first, 60), last: clip(d.last, 60),
    phone: normalisePhone(d.phone) || clip(d.phone, 20),
    email: normaliseEmail(d.email),
    institution: clip(d.institution, 120), unlisted: !!d.unlisted,
    existing: d.existing === "Yes" ? "Yes" : "No",
    wa: d.wa === "WhatsApp" ? "WhatsApp" : "SMS/email",
    // Optional follow-up consent from Nati's first screen: yes/no, when, and which wording.
    followup: d.followup === true,
    followup_at: d.followup === true ? followupTs(d.followup_ts) : null,
    followup_v: clip(d.followup_v, 20),
    // Checked now and stored in TaskFlow's spelling; null when there is no approved tracked link.
    campaign: await approvedCampaign(body && body.campaign),
    // Rollover 2027 invite id, only when the verified number is on the invite (lib/invite.js).
    invite: body && body.r ? ((await checkInvite(vt, body.r, d.who)) || {}).id || null : null
  };
  try { await store().setJSON(keyFor(vt.ch, vt.to), rec); } catch (e) { console.log("started store failed", String(e).slice(0, 120)); }
  return json(200, { ok: true });
};
