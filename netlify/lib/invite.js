// Rollover 2027 personal links: manati.co.za/apply-bot?utm_campaign=Rollover2027&utm_source=email&r=<invite lead id>
//
// The .80 box creates one "invite" opportunity per existing client in TaskFlow
// (name "Rollover 2027: ...", tag 28 "Rollover Application"). The invite id in the
// link is a plain number that anyone could change, so it is ONLY used after the
// applicant has verified their mobile number by SMS code, and only when that
// verified number (last 9 digits) is on the invite's client (sponsor role) or
// student (student role). Otherwise it is ignored and Nati carries on as normal.
// Nothing from the invite is ever shown or used before that check.
import { tfConfigured, readInvite, partnerPhones, resetTfSession } from "./tfread.js";

export const INVITE_PREFIX = "Rollover 2027:";
export const INVITE_TAG = 28; // "Rollover Application"

const digits = (v) => String(v || "").replace(/\D/g, "");
const last9 = (v) => digits(v).slice(-9);
const clean = (v) => (v && v !== false ? String(v).trim() : null);
const m2o = (v) => (Array.isArray(v) ? v : null);

export function inviteId(v) {
  const s = String(v == null ? "" : v).trim();
  return /^\d{1,9}$/.test(s) ? Number(s) : null;
}

const cache = new Map(); // "id|phone|role" -> { at, value }
const CACHE_MS = 10 * 60 * 1000;

// Returns the checked invite, or null. Never throws.
// vt: verified token from checkVerified(); role: "Sponsor" or "Student".
export async function checkInvite(vt, rawId, role) {
  try {
    const id = inviteId(rawId);
    if (!id || !vt || vt.ch !== "sms" || !tfConfigured()) return null;
    const who = role === "Sponsor" ? "Sponsor" : "Student";
    const key = id + "|" + vt.to + "|" + who;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;

    let value = null;
    const inv = await readInvite(id);
    if (inv && inv.active !== false && String(inv.name || "").startsWith(INVITE_PREFIX) && (inv.tag_ids || []).includes(INVITE_TAG)) {
      const client = m2o(inv.partner_id), student = m2o(inv.student_partner_id);
      const phones = await partnerPhones([client && client[0], student && student[0]]);
      const want = vt.to.slice(-9);
      const onClient = [inv.x_related_sponsor1_phone].concat(client ? phones[client[0]] || [] : []).some((p) => last9(p) === want);
      const onStudent = [inv.x_related_student_phone].concat(student ? phones[student[0]] || [] : []).some((p) => last9(p) === want);
      // Self-funded clients are both: the role they chose decides which details are used.
      const ok = who === "Sponsor" ? onClient : (onStudent || (onClient && client && student && client[0] === student[0]));
      if (ok) {
        value = {
          id,
          institution: inv.ei_id ? clean(inv.ei_id[1]) : null,
          details: {
            sponsor: who === "Sponsor" ? {
              first: clean(inv.x_related_sponsor1_name), last: clean(inv.x_related_sponsor1_surname),
              email: clean(inv.x_related_sponsor1_email), province: inv.x_related_sponsor1_state_id ? inv.x_related_sponsor1_state_id[1] : null,
              relation: clean(inv.x_relation_to_student)
            } : null,
            student: {
              first: clean(inv.x_related_student_name), last: clean(inv.x_related_student_surname),
              phone: who === "Sponsor" ? clean(inv.x_related_student_phone) : null,
              email: clean(inv.x_related_student_email), province: inv.x_related_student_state_id ? inv.x_related_student_state_id[1] : null
            }
          }
        };
      }
    }
    console.log("invite check", id, who, value ? "match" : "no match");
    if (cache.size > 500) cache.clear();
    cache.set(key, { at: Date.now(), value });
    return value;
  } catch (e) {
    resetTfSession();
    console.log("invite check error", String(e).slice(0, 160));
    return null;
  }
}

// Marker written into the new application's note. TaskFlow automation "Nati:
// link rollover application to its invite" reads it, checks the contacts again,
// copies the loan number(s) and 2026 loan from the invite, adds tag 28 and posts
// a note on the invite. Keep the wording in step with that automation.
export const applyMarker = (id) => "Nati rollover invite #" + id + ".";
export const dropoffMarker = (id) => "Came from Rollover 2027 invite " + id + " (did not finish).";
