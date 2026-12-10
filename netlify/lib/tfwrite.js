// Nati writes straight to TaskFlow (4 Dec 2026), replacing the webhook queue.
//
// Why: every Nati submission used to go into TaskFlow's webhook log queue, which
// scheduled job 75 works through oldest first, 5 every 5 minutes. On 3 Dec one
// bad log failed 170 times and blocked every application behind it for 15 hours.
//
// How: each submission is saved in Netlify Blobs with a unique id, then a
// background function writes it to TaskFlow over JSON-RPC as the dedicated
// integration login (TF_WRITE_USER / TF_WRITE_PASSWORD). To keep every field,
// tag, contact match, stage and the follow-on round robin exactly as today,
// TaskFlow runs its own "Bot Webhook Logic" (server action 974) on that one
// submission at once, as the system user (TaskFlow automation 98), with a log
// record only carrying the data. The record is created in state "error" so job
// 75 (which only takes "draft") never touches it; action 974 sets it to
// "processed" when it succeeds.
//
// Duplicates: the submission id is written into the lead's description
// ("Nati submission <id>."). Before any attempt we look for it, and a retry reuses
// the same log record, so a retry can never create a second application.
//
// Retries: at most 6 attempts, never in a loop. The first three are 5 and 20 minutes apart;
// then (10 Dec 2026) three more, about 1, 3 and 6 hours after the third, because these
// failures are short clashes in TaskFlow and a later attempt almost always goes through.
// Pacing (9 Dec 2026): TaskFlow rejects saves that clash with another save at the same moment
// ("current transaction is aborted"). Drop-offs are therefore queued without starting a write,
// and the retry job starts at most one queued write per run, and none while another is running.
// Applications from /api/apply still start their write at once.
// After the 6th failure applications@manati.co.za gets an alert (copied to Ayden) with the
// applicant's contact details and capture steps, and the submission is not retried again.
import crypto from "node:crypto";
import { getStore } from "@netlify/blobs";

export const ACTION_ID = 974;          // TaskFlow "Bot Webhook Logic"
export const LOG_MODEL = "x_webhook_logs";
const MIN = 60 * 1000, HR = 60 * MIN;
export const RETRY_GAPS_MS = [5 * MIN, 20 * MIN, 1 * HR, 2 * HR, 3 * HR]; // after attempts 1 to 5
export const MAX_ATTEMPTS = 6;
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

// One attempt: create the carrier log. TaskFlow automation 98 ("Nati direct write: process at once
// as system") runs action 974 on it as the system user the moment it is created, exactly as job 75
// would, so this create call returns only when TaskFlow has finished (it can take up to a minute).
// The integration login itself only needs to create the log (group "Nati integration").
// Then confirm the lead exists. Returns { ok: true, leadId } or { ok: false, error }.
// Note: on an error, action 974 writes the error text into the log's name, so a retry never reuses
// a log; the lead marker (findLeadFor) is what prevents duplicates.
export async function writeToTaskFlow(id, payload) {
  try {
    const already = await findLeadFor(id);
    if (already) return { ok: true, leadId: already, note: "already in TaskFlow" };
    const logId = await kw(LOG_MODEL, "create", [{ x_name: "Nati direct " + id, x_data: JSON.stringify(payload), x_state: "error" }]);
    const log = (await kw(LOG_MODEL, "read", [[logId]], { fields: ["x_state", "x_name"] }))[0];
    const leadId = await findLeadFor(id);
    // "processed" is TaskFlow's own confirmation. When action 974 updates an existing open lead for the
    // same person it keeps that lead's description, so the marker may be missing: still a success.
    if (log && log.x_state === "processed") return { ok: true, leadId: leadId || null, note: leadId ? undefined : "updated an existing lead" };
    const why = log && log.x_name && !String(log.x_name).startsWith("Nati direct") ? ": " + String(log.x_name).slice(0, 200) : "";
    return { ok: false, error: "TaskFlow did not confirm (log " + logId + " " + (log && log.x_state) + ")" + why };
  } catch (e) {
    session = null;
    return { ok: false, error: String(e).slice(0, 300) };
  }
}

// Save a submission and start the background writer. Never throws.
// opts.kick = false saves it without starting the writer; the retry job (every 5 minutes)
// then starts it, one submission at a time (9 Dec 2026, used by the drop-off sweep).
export async function queueSubmission(kind, payload, label, origin, opts = {}) {
  const id = newSubmissionId();
  payload["x_special_instruction"] = (payload["x_special_instruction"] ? payload["x_special_instruction"] + " " : "") + marker(id);
  const rec = { id, kind, label: String(label || "").slice(0, 120), payload, at: Date.now(), attempts: 0, next: Date.now(), status: "pending" };
  await submissions().setJSON(id, rec);
  if (opts.kick !== false) await kick(id, origin);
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

// Shared with the "Rate our Service" survey (netlify/functions/rate.js): same integration login.
export const tfCall = (model, method, args, kwargs = {}) => kw(model, method, args, kwargs);
export const resetSession = () => { session = null; };
