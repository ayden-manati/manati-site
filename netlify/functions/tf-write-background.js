// Background function (up to 15 minutes): writes ONE saved Nati submission to TaskFlow.
// Started by /api/apply, the drop-off sweep and the retry job. See lib/tfwrite.js.
import { submissions, writeToTaskFlow, kickKey, RETRY_GAPS_MS, MAX_ATTEMPTS } from "../lib/tfwrite.js";
import { sendEmail } from "../lib/nudge.js";

const LOCK_MS = 10 * 60 * 1000;

export default async (req) => {
  if (req.method !== "POST" || req.headers.get("x-nati-key") !== kickKey()) return new Response("no", { status: 403 });
  let id; try { id = (await req.json()).id; } catch (_) { return new Response("bad", { status: 400 }); }
  if (!/^[0-9a-f-]{36}$/.test(String(id || ""))) return new Response("bad", { status: 400 });
  const store = submissions();
  const rec = await store.get(id, { type: "json" });
  if (!rec || rec.status !== "pending") return new Response("nothing to do");
  if (rec.lockedAt && Date.now() - rec.lockedAt < LOCK_MS) return new Response("busy");
  if (rec.next && rec.next > Date.now()) return new Response("not yet");

  rec.lockedAt = Date.now();
  rec.attempts = (rec.attempts || 0) + 1;
  await store.setJSON(id, rec);

  const t0 = Date.now();
  const res = await writeToTaskFlow(id, rec.payload);
  const secs = Math.round((Date.now() - t0) / 1000);

  if (res.ok) {
    // Saved: keep only a small receipt (no personal details) for a couple of days.
    await store.setJSON(id, { id, kind: rec.kind, status: "done", leadId: res.leadId, at: rec.at, doneAt: Date.now(), attempts: rec.attempts });
    console.log("tf-write done", rec.kind, id, "lead", res.leadId, "attempt", rec.attempts, secs + "s", res.note || "");
    return new Response("done");
  }

  console.log("tf-write failed", rec.kind, id, "attempt", rec.attempts, secs + "s", res.error);
  rec.lockedAt = null;
  rec.lastError = res.error;
  if (rec.attempts >= MAX_ATTEMPTS) {
    rec.status = "failed";
    rec.failedAt = Date.now();
    await store.setJSON(id, rec);
    await alert(rec);
  } else {
    rec.next = Date.now() + RETRY_GAPS_MS[Math.min(rec.attempts - 1, RETRY_GAPS_MS.length - 1)];
    await store.setJSON(id, rec);
  }
  return new Response("failed");
};

// Final alert (10 Dec 2026): gives Applications what they need to capture it themselves.
// Contact details only: no ID numbers, bank or income details.
const ALERT_TO = "applications@manati.co.za";
const ALERT_CC = "ayden.anthony@manati.co.za";

function person(p, nameK, surnameK, phoneK, emailK) {
  const name = [p[nameK], p[surnameK]].filter(Boolean).join(" ");
  const bits = [name, p[phoneK] && "cell " + p[phoneK], p[emailK] && "email " + p[emailK]].filter(Boolean);
  return bits.length ? bits.join(", ") : "";
}

async function alert(rec) {
  const p = rec.payload || {};
  const drop = rec.kind === "dropoff";
  const what = drop ? "Nati drop-off" : "Nati application";
  const when = new Date(rec.at + 2 * 60 * 60 * 1000).toISOString().replace("T", " ").slice(0, 16) + " SAST";
  const student = person(p, "x_student-x_name", "x_student-x_surname", "x_student-phone", "x_student-email");
  const sponsor = person(p, "x_sponsor.one-name", "X_sponsor.one-surname", "x_sponsor.one-phone", "x_sponsor.one-email");
  const institution = [p["x_crm.lead-x_educational_institution_id"], p["x_crm.lead-x_name_of_campus"]].filter(Boolean).join(", ");
  const course = p["x_crm.lead-x_qualification"];
  const stage = drop ? "Nati drop-off" : "New Application";
  const subject = what + " could not be saved in TaskFlow: please capture it by hand";
  const lines = [
    "Hi team,",
    "",
    "This " + what + " could not be saved in TaskFlow after " + rec.attempts + " attempts over several hours, so it will not be tried again. Please capture it by hand.",
    "",
    "Submitted by: " + (p["x_student_or_sponsor"] || "not given"),
    student ? "Student: " + student : null,
    sponsor ? "Sponsor: " + sponsor : null,
    "Institution: " + (institution || "not given"),
    course ? "Course: " + course : null,
    "Submitted: " + when,
    "",
    "What to do:",
    "1. Search TaskFlow for the cell number and email above. It may already be there.",
    "2. If this person has an open opportunity, add a note to it rather than creating a new one.",
    "3. If not, create the opportunity in the \"" + stage + "\" stage with the details above, then contact the applicant.",
    "4. Reply to this email with the opportunity number.",
    "",
    "For Ayden: submission id " + rec.id + ". Last error: " + String(rec.lastError || "").slice(0, 200),
    "",
    "Nati (manati.co.za)"
  ].filter((l) => l !== null);
  const text = lines.join("\n");
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const html = `<div style="font-family:Verdana,Arial,sans-serif;font-size:14px;line-height:1.5;color:#231f20">${esc(text).replace(/\n/g, "<br>")}</div>`;
  const ok = await sendEmail(ALERT_TO, { subject, text, html, cc: ALERT_CC }).catch(() => false);
  console.log("tf-write alert", rec.id, ok ? "sent" : "NOT sent");
}
