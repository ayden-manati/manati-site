// Nati writes straight to TaskFlow (4 Dec 2026), replacing the webhook queue.
//
// Why: every Nati submission used to go into TaskFlow's webhook log queue, which
// scheduled job 75 works through oldest first, 5 every 5 minutes. On 3 Dec one
// bad log failed 170 times and blocked every application behind it for 15 hours.
//
// How: each submission is saved in Netlify Blobs with a unique id, then a
// background function writes it to TaskFlow over JSON-RPC as the dedicated
// integration login (TF_WRITE_USER / TF_WRITE_PASSWORD). To keep every field,
// tag, contact match, stage and the follow-on round robin exactly as today, it
// runs TaskFlow's own "Bot Webhook Logic" (server action 974) on that one
// submission at once, using a log record only to carry the data. The record is
// created in state "error" so job 75 (which only takes "draft") never touches it;
// action 974 sets it to "processed" when it succeeds.
//
// Duplicates: the submission id is written into the lead's description
// ("Nati submission <id>."). Before any attempt we look for it, and a retry reuses
// the same log record, so a retry can never create a second application.
//
// Retries: at most 3 attempts, spaced 5 and 20 minutes apart, never in a loop.
// After the 3rd failure applications@manati.co.za gets an alert so someone can
// capture it by hand, and the submission is not retried again.
import crypto from "node:crypto";
import { getStore } from "@netlify/blobs";

export const ACTION_ID = 974;          // TaskFlow "Bot Webhook Logic"
export const LOG_MODEL = "x_webhook_logs";
export const RETRY_GAPS_MS = [5 * 60 * 1000, 20 * 60 * 1000]; // after attempt 1 and 2
export const MAX_ATTEMPTS = 3;
export const KEEP_MS = 14 * 24 * 60 * 60 * 1000; // keep records for 14 days, then forget

export const directWrite = () => process.env.NATI_DIRECT_WRITE === "1" && !!(process.env.TF_WRITE_USER && process.env.TF_WRITE_PASSWORD && (process.env.TF_WRITE_URL || process.env.TF_LOOKUP_URL));
export const submissions = () => getStore({ name: "nati-submissions", consistency: "strong" });
export const newSubmissionId = () => crypto.randomUUID();
export const marker = (id) => "Nati submission " + id + ".";

const base = () => (process.env.TF_WRITE_URL || process.env.TF_LOOKUP_URL).replace(/\/$/, "");
const db = () => process.env.TF_WRITE_DB || process.env.TF_LOOKUP_DB;
let session = null;

async function rpc(service, method, args) {
  const r = await fetch(base() + "/jsonrpc", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method: "call", params: { service, method, args }, id: Date.now() })
  });
  const j = await r.json();
  if (j.error) throw new Error((j.error.data && j.error.data.message) || j.error.message || "TaskFlow error");
  return j.result;
}
async function uid() {
  if (session) return session;
  const u = await rpc("common", "login", [db(), process.env.TF_WRITE_USER, process.env.TF_WRITE_PASSWORD]);
  if (!u) throw new Error("TaskFlow login failed for the Nati integration user");
  session = u;
  return u;
}
async function kw(model, method, args, kwargs = {}) {
  const u = await uid();
  return rpc("object", "execute_kw", [db(), u, process.env.TF_WRITE_PASSWORD, model, method, args, kwargs]);
}

// The application or drop-off already in TaskFlow for this submission, if any.
export async function findLeadFor(id) {
  const rows = await kw("crm.lead", "search_read", [[["description", "ilike", marker(id)]]],
    { fields: ["id"], limit: 1, context: { active_test: false } });
  return rows && rows[0] ? rows[0].id : null;
}

// One attempt: reuse (or create) the carrier log, run action 974 on it, then confirm the lead exists.
// Returns { ok: true, leadId } or { ok: false, error }.
export async function writeToTaskFlow(id, payload) {
  try {
    const already = await findLeadFor(id);
    if (already) return { ok: true, leadId: already, note: "already in TaskFlow" };
    const name = "Nati direct " + id;
    const data = JSON.stringify(payload);
    const logs = await kw(LOG_MODEL, "search", [[["x_name", "=", name]]], { limit: 1 });
    let logId = logs && logs[0];
    if (logId) await kw(LOG_MODEL, "write", [[logId], { x_data: data, x_state: "error", x_error: false }]);
    else logId = await kw(LOG_MODEL, "create", [{ x_name: name, x_data: data, x_state: "error" }]);
    await kw("ir.actions.server", "run", [[ACTION_ID]], { context: { active_id: logId, active_ids: [logId], active_model: LOG_MODEL } });
    const log = (await kw(LOG_MODEL, "read", [[logId]], { fields: ["x_state", "x_error"] }))[0];
    const leadId = await findLeadFor(id);
    if (log && log.x_state === "processed" && leadId) return { ok: true, leadId };
    return { ok: false, error: "TaskFlow did not confirm (log " + logId + " " + (log && log.x_state) + ")" + (log && log.x_error ? ": " + String(log.x_error).slice(0, 200) : "") };
  } catch (e) {
    session = null;
    return { ok: false, error: String(e).slice(0, 300) };
  }
}

// Save a submission and start the background writer. Never throws.
export async function queueSubmission(kind, payload, label, origin) {
  const id = newSubmissionId();
  payload["x_special_instruction"] = (payload["x_special_instruction"] ? payload["x_special_instruction"] + " " : "") + marker(id);
  const rec = { id, kind, label: String(label || "").slice(0, 120), payload, at: Date.now(), attempts: 0, next: Date.now(), status: "pending" };
  await submissions().setJSON(id, rec);
  await kick(id, origin);
  return id;
}

export async function kick(id, origin) {
  const o = origin || process.env.URL;
  try {
    await fetch(o.replace(/\/$/, "") + "/.netlify/functions/tf-write-background", {
      method: "POST", headers: { "Content-Type": "application/json", "x-nati-key": kickKey() }, body: JSON.stringify({ id })
    });
  } catch (e) { console.log("tf-write kick failed (the retry job will pick it up)", id, String(e).slice(0, 120)); }
}

export function kickKey() {
  const s = process.env.TF_WRITE_PASSWORD || "";
  return crypto.createHash("sha256").update("nati-tf-write-v1:" + s).digest("hex").slice(0, 32);
}
