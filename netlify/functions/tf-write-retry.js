// Scheduled every 5 minutes: restarts saved Nati submissions that are due a retry
// (or whose first start was lost, or that were queued without one, e.g. drop-offs),
// and forgets old ones. See lib/tfwrite.js.
//
// 9 Dec 2026: starts at most ONE write per run, and none while another write is still
// running. Several writes starting at the same moment clash in TaskFlow ("current
// transaction is aborted"); on 7 Dec two retries started in the same second and both failed.
import { submissions, kick, KEEP_MS } from "../lib/tfwrite.js";

export const config = { schedule: "*/5 * * * *" };
const DONE_KEEP_MS = 2 * 24 * 60 * 60 * 1000;
const LOCK_MS = 10 * 60 * 1000;

export default async () => {
  const store = submissions();
  const { blobs } = await store.list();
  let kicked = 0, pending = 0, failed = 0, purged = 0, running = 0;
  const due = [];
  for (const b of blobs) {
    const rec = await store.get(b.key, { type: "json" });
    if (!rec) continue;
    const age = Date.now() - (rec.at || 0);
    if (rec.status === "done") { if (age > DONE_KEEP_MS) { await store.delete(b.key); purged++; } continue; }
    if (rec.status === "failed") { failed++; if (age > KEEP_MS) { await store.delete(b.key); purged++; } continue; }
    pending++;
    if (rec.lockedAt && Date.now() - rec.lockedAt < LOCK_MS) { running++; continue; }
    if (rec.next && rec.next > Date.now()) continue;
    due.push({ key: b.key, rec });
  }
  if (!running && due.length) {
    // Oldest first, so nothing waits behind newer submissions.
    due.sort((x, y) => ((x.rec.next || x.rec.at || 0) - (y.rec.next || y.rec.at || 0)));
    const { key, rec } = due[0];
    if (rec.lockedAt) { rec.lockedAt = null; await store.setJSON(key, rec); } // a run that died: let it try again
    await kick(rec.id);
    kicked++;
  }
  console.log("tf-write-retry pending", pending, "due", due.length, "running", running, "kicked", kicked, "failed (alerted)", failed, "purged", purged);
  return new Response("ok");
};
