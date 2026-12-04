// Scheduled every 5 minutes: restarts saved Nati submissions that are due a retry
// (or whose first start was lost), and forgets old ones. See lib/tfwrite.js.
import { submissions, kick, KEEP_MS } from "../lib/tfwrite.js";

export const config = { schedule: "*/5 * * * *" };
const DONE_KEEP_MS = 2 * 24 * 60 * 60 * 1000;
const LOCK_MS = 10 * 60 * 1000;

export default async () => {
  const store = submissions();
  const { blobs } = await store.list();
  let kicked = 0, pending = 0, failed = 0, purged = 0;
  for (const b of blobs) {
    const rec = await store.get(b.key, { type: "json" });
    if (!rec) continue;
    const age = Date.now() - (rec.at || 0);
    if (rec.status === "done") { if (age > DONE_KEEP_MS) { await store.delete(b.key); purged++; } continue; }
    if (rec.status === "failed") { failed++; if (age > KEEP_MS) { await store.delete(b.key); purged++; } continue; }
    pending++;
    if (rec.lockedAt && Date.now() - rec.lockedAt < LOCK_MS) continue;
    if (rec.next && rec.next > Date.now()) continue;
    if (rec.lockedAt) { rec.lockedAt = null; await store.setJSON(b.key, rec); } // a run that died: let it try again
    await kick(rec.id);
    kicked++;
  }
  console.log("tf-write-retry pending", pending, "kicked", kicked, "failed (alerted)", failed, "purged", purged);
  return new Response("ok");
};
