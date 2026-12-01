// Read-only TaskFlow access (the nati-lookup user), shared by functions that
// only need to check something in TaskFlow. Env: TF_LOOKUP_URL, TF_LOOKUP_DB,
// TF_LOOKUP_USER, TF_LOOKUP_PASSWORD.
let session = null;

async function rpc(service, method, args) {
  const r = await fetch(process.env.TF_LOOKUP_URL.replace(/\/$/, "") + "/jsonrpc", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method: "call", params: { service, method, args }, id: Date.now() })
  });
  const j = await r.json();
  if (j.error) throw new Error((j.error.data && j.error.data.message) || j.error.message || "TaskFlow error");
  return j.result;
}
async function uid() {
  if (session) return session.uid;
  const u = await rpc("common", "login", [process.env.TF_LOOKUP_DB, process.env.TF_LOOKUP_USER, process.env.TF_LOOKUP_PASSWORD]);
  if (!u) throw new Error("TaskFlow login failed");
  session = { uid: u };
  return u;
}
export const tfConfigured = () => !!(process.env.TF_LOOKUP_URL && process.env.TF_LOOKUP_PASSWORD);

// True when this mobile (SA, 27xxxxxxxxx) or email already belongs to an OPEN
// Applications lead (any source: Nati, Student Hero, EI website...). A drop-off
// must never be sent for such a person: TaskFlow would update their real lead.
export async function hasOpenApplication(phone27, email) {
  const or = [];
  if (phone27) {
    const n9 = String(phone27).slice(-9);
    const spaced = n9.slice(0, 2) + " " + n9.slice(2, 5) + " " + n9.slice(5);
    for (const f of ["x_related_sponsor1_phone", "x_related_student_phone"]) { or.push([f, "ilike", n9], [f, "ilike", spaced]); }
  }
  if (email) for (const f of ["x_related_sponsor1_email", "x_related_student_email"]) or.push([f, "=ilike", String(email).trim()]);
  if (!or.length) return false;
  const domain = [["team_id", "=", 1], ["type", "=", "opportunity"], ["stage_id.x_is_final_stage", "=", false]];
  for (let i = 1; i < or.length; i++) domain.push("|");
  domain.push(...or);
  const u = await uid();
  const n = await rpc("object", "execute_kw", [process.env.TF_LOOKUP_DB, u, process.env.TF_LOOKUP_PASSWORD, "crm.lead", "search_count", [domain]]);
  return n > 0;
}

// Leads currently in the Applications "Nati drop-off" stage (for reminders).
// Read-only. Staff moving a lead out of the stage, or assigning it, stops reminders.
export async function listDropoffLeads(limit = 300) {
  const u = await uid();
  return rpc("object", "execute_kw", [process.env.TF_LOOKUP_DB, u, process.env.TF_LOOKUP_PASSWORD, "crm.lead", "search_read",
    [[["team_id", "=", 1], ["type", "=", "opportunity"], ["stage_id.name", "=", "Nati drop-off"]]],
    { fields: ["id", "description", "phone", "mobile", "email_from", "partner_id", "user_id"], limit, order: "id asc" }]);
}

// Campaign tags (see campaign.js). Looks for a Link Tracker entry pointing to
// manati.co.za whose campaign matches exactly (case aside), and returns the
// TaskFlow spelling of the campaign and, if one of those links has it, the source.
// Inputs are already cleaned: no % or _, so =ilike is an exact match.
export async function findTrackedLink(campaign, source) {
  const u = await uid();
  const call = (model, domain, fields, limit) => rpc("object", "execute_kw", [process.env.TF_LOOKUP_DB, u, process.env.TF_LOOKUP_PASSWORD, model, "search_read",
    [domain], { fields, limit }]);
  // Two simple steps (campaign by name, then its links) instead of one dotted-path search.
  const camps = await call("utm.campaign", [["name", "=ilike", campaign]], ["name"], 5);
  if (!camps || !camps.length) { console.log("campaign check: no utm.campaign named", campaign); return null; }
  const rows = await call("link.tracker", [["campaign_id", "in", camps.map((c) => c.id)]], ["campaign_id", "source_id", "url"], 300);
  const mine = (rows || []).filter((r) => String(r.url || "").toLowerCase().includes("manati.co.za"));
  if (!mine.length) { console.log("campaign check: campaign", campaign, "has", (rows || []).length, "links, none to manati.co.za"); return null; }
  const src = source ? mine.find((r) => r.source_id && String(r.source_id[1]).toLowerCase() === source.toLowerCase()) : null;
  return { campaign: mine[0].campaign_id ? mine[0].campaign_id[1] : camps[0].name, source: src ? src.source_id[1] : null };
}

// Rollover 2027 invite opportunities (see lib/invite.js). Read-only.
const INVITE_FIELDS = [
  "id", "name", "active", "tag_ids", "ei_id", "partner_id", "student_partner_id",
  "x_related_sponsor1_name", "x_related_sponsor1_surname", "x_related_sponsor1_phone", "x_related_sponsor1_email", "x_related_sponsor1_state_id", "x_relation_to_student",
  "x_related_student_name", "x_related_student_surname", "x_related_student_phone", "x_related_student_email", "x_related_student_state_id"
];
export async function readInvite(id) {
  const u = await uid();
  const rows = await rpc("object", "execute_kw", [process.env.TF_LOOKUP_DB, u, process.env.TF_LOOKUP_PASSWORD, "crm.lead", "read",
    [[Number(id)]], { fields: INVITE_FIELDS }]);
  return rows && rows[0] ? rows[0] : null;
}
// Phone numbers on the invite's client and student contacts (mobile and phone).
export async function partnerPhones(ids) {
  const list = (ids || []).filter(Boolean);
  if (!list.length) return {};
  const u = await uid();
  const rows = await rpc("object", "execute_kw", [process.env.TF_LOOKUP_DB, u, process.env.TF_LOOKUP_PASSWORD, "res.partner", "read",
    [list], { fields: ["phone", "mobile"] }]);
  const out = {};
  for (const r of rows || []) out[r.id] = [r.phone, r.mobile].filter(Boolean);
  return out;
}
export function resetTfSession() { session = null; }
