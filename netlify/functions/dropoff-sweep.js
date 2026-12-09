// Scheduled Netlify Function: every 30 minutes, send verified applicants who
// did not finish within 2 hours to TaskFlow as a "Nati drop-off" lead.
// Switched off unless DROPOFF_ENABLED=1. Leads land in the TaskFlow stage
// "Nati drop-off" (Applications team) via x_automatic_stage_update.
import { store, DROPOFF_AFTER_MS, DROPOFF_MAX_AGE_MS } from "../lib/dropoff.js";
import { buildPayload } from "./apply.js";
import { campaignTag } from "../lib/campaign.js";
import { dropoffMarker } from "../lib/invite.js";
import { directWrite, queueSubmission } from "../lib/tfwrite.js";
import { hasOpenApplication, tfConfigured } from "../lib/tfread.js";

export const config = { schedule: "*/30 * * * *" };

export default async () => {
  if (process.env.DROPOFF_ENABLED !== "1") return new Response("disabled");
  const url = process.env.TASKFLOW_WEBHOOK_URL;
  const direct = directWrite(); // 4 Dec 2026: write straight to TaskFlow instead of the webhook queue
  const s = store();
  const { blobs } = await s.list();
  let sent = 0, dropped = 0, waiting = 0;
  for (const b of blobs) {
    const rec = await s.get(b.key, { type: "json" });
    if (!rec) continue;
    const age = Date.now() - (rec.at || 0);
    if (age < DROPOFF_AFTER_MS) { waiting++; continue; }
    if (age > DROPOFF_MAX_AGE_MS || (!url && !direct)) { await s.delete(b.key); dropped++; continue; }
    const sp = rec.who === "Sponsor";
    const local = rec.phone && /^27\d{9}$/.test(rec.phone) ? "0" + rec.phone.slice(2) : rec.phone;
    const data = {
      "x_student_or_sponsor": rec.who,
      "x_automatic_stage_update": "Nati drop-off", // TaskFlow stage (Applications team)
      "x_tag_two": "Nati drop-off",
      "x_crm.lead-x_educational_institution_id": rec.institution,
      "x_crm.lead-x_current_student_loan": rec.existing,
      "x_whatsapp_consent": rec.wa === "WhatsApp" ? "Yes" : "No",
      "x_contact_channel": rec.wa,
      "x_special_instruction": "Nati drop-off (" + (sp ? "sponsor" : "student") + "): verified their " + (rec.ch === "sms" ? "mobile number" : "email address") +
        " on " + new Date(rec.at).toISOString().replace("T", " ").slice(0, 16) + " UTC but did not finish the application." +
        (rec.existing === "Yes" ? " Says they are an EXISTING Manati customer." : "") +
        (rec.unlisted ? " Institution not on Nati's list: " + rec.institution + "." : "") +
        // Follow-up consent (POPIA s69). TaskFlow tags the lead "Nati: follow-up consent" from this line.
        (rec.followup ? " Follow-up consent: Yes (ticked " + String(rec.followup_at || "").replace("T", " ").slice(0, 16) + " UTC, wording " + (rec.followup_v || "unknown") + ", by " + (rec.wa === "WhatsApp" ? "WhatsApp" : "SMS/email") + " choice)." : " Follow-up consent: No.") +
        // TaskFlow tags the lead "Nati: under 18" from this line so no follow-up goes to a minor.
        (rec.minor ? " Under 18: an ID number entered on Nati shows the applicant or student is under 18." : "") +
        (rec.invite ? " " + dropoffMarker(rec.invite) : "")
    };
    // TaskFlow needs a contact name, so the contact step asks for it.
    if (sp) { data["x_sponsor.one-name"] = rec.first; data["X_sponsor.one-surname"] = rec.last; data["x_sponsor.one-phone"] = local; data["x_sponsor.one-email"] = rec.email; }
    else {
      data["x_student-x_name"] = rec.first; data["x_student-x_surname"] = rec.last; data["x_student-phone"] = local; data["x_student-email"] = rec.email;
      // TaskFlow builds the lead's main contact from the sponsor fields and rejects the lead
      // without them, so a student's drop-off also goes in as the main contact (as self-funded
      // applications do). The note says it is the student.
      data["x_sponsor.one-name"] = rec.first; data["X_sponsor.one-surname"] = rec.last; data["x_sponsor.one-phone"] = local; data["x_sponsor.one-email"] = rec.email;
    }
    // Campaign tags were checked when the record was saved (started.js).
    if (rec.campaign && rec.campaign.campaign) data["x_tag_four"] = campaignTag(rec.campaign);
    if (!rec.first) { await s.delete(b.key); dropped++; continue; }
    if (rec.unlisted) { delete data["x_crm.lead-x_educational_institution_id"]; data["x_crm.lead-x_name_of_campus"] = "Not on Nati list: " + rec.institution; }
    // Never send a drop-off for someone who already has an open application in
    // TaskFlow (e.g. they applied through Student Hero or another route): the
    // webhook would update that real lead. If the check fails, try again later.
    if (tfConfigured()) {
      try {
        if (await hasOpenApplication(rec.phone, rec.email)) { await s.delete(b.key); dropped++; console.log("dropoff skipped: open application exists"); continue; }
      } catch (e) { console.log("dropoff check failed, will retry", String(e).slice(0, 120)); continue; }
    }
    const payload = buildPayload(data);
    if (direct) {
      // Saved once and written by the background function; the record here is then deleted,
      // so the same drop-off is never sent twice. TaskFlow's own logic updates an existing
      // open lead for the same person instead of creating a second one.
      // 9 Dec 2026: queued without starting the write. The retry job starts queued writes one
      // at a time (within about 5 minutes each), so drop-offs no longer hit TaskFlow together.
      try {
        const id = await queueSubmission("dropoff", payload, [rec.first, rec.last].filter(Boolean).join(" "), undefined, { kick: false });
        await s.delete(b.key); sent++;
        console.log("dropoff saved for direct write", id);
      } catch (e) { console.log("dropoff direct-write save failed, will retry", String(e).slice(0, 120)); }
      continue;
    }
    try {
      const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      if (r.ok) { await s.delete(b.key); sent++; } else console.log("dropoff send failed", r.status);
    } catch (e) { console.log("dropoff send error", String(e).slice(0, 120)); }
  }
  console.log("dropoff-sweep sent", sent, "waiting", waiting, "expired", dropped);
  return new Response("ok");
};
