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

async function alert(rec) {
  const what = rec.kind === "dropoff" ? "Nati drop-off" : "Nati application";
  const when = new Date(rec.at + 2 * 60 * 60 * 1000).toISOString().replace("T", " ").slice(0, 16) + " SAST";
  const subject = what + " could not be saved in TaskFlow: please capture it by hand";
  const text = `Hi team,

A ${what.toLowerCase()} could not be saved in TaskFlow after ${rec.attempts} attempts, so it will not be retried.

Applicant: ${rec.label || "(no name)"}
Submitted: ${when}
Submission id: ${rec.id}
Last error: ${String(rec.lastError || "").slice(0, 300)}

Please search TaskFlow for this person first (it may have been saved after all), and if it is not there, contact them and capture the application by hand.

Nati (manati.co.za)`;
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const html = `<div style="font-family:Verdana,Arial,sans-serif;font-size:14px;line-height:1.5;color:#231f20">${esc(text).replace(/\n/g, "<br>")}</div>`;
  const ok = await sendEmail("applications@manati.co.za", { subject, text, html }).catch(() => false);
  console.log("tf-write alert", rec.id, ok ? "sent" : "NOT sent");
}
