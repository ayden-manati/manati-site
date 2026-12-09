// Netlify Function: /r/<token>  "Rate our Service" survey (replaces the Student Hero Landbot bots, Dec 2026).
//
// Each borrower gets a personal link in the loan activation email (and, later, the cancelled
// application message). The token is the access token of a pending rating record
// (rating.rating) that TaskFlow creates against the lead when it reaches Loan Activated or a
// Cancelled stage. So we never ask for a name, every answer lands on the right lead, and the
// lead owner is recorded as the agent.
//
// GET shows the survey (link scanners in email apps only ever GET, so they can't answer it).
// POST hands the answer to TaskFlow as a carrier log "Rating <token>"; TaskFlow automation
// "Rate our Service: save answer" checks the token, saves score and comment on the rating,
// notes it on the lead and flags low scores. A link can be answered once.
import { getStore } from "@netlify/blobs";
import { tfCall, resetSession } from "../lib/tfwrite.js";

export const config = { path: "/r/:token" };

const TOKEN_RE = /^[A-Za-z0-9_-]{20,64}$/;
const MAX_TRIES = 3;
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const shell = (title, inner, status = 200) => new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)} | Manati</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link href="https://fonts.googleapis.com/css2?family=Varela+Round&family=Duru+Sans&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box}body{margin:0;background:#f6f5f0;color:#231f20;font-family:'Duru Sans',Verdana,sans-serif;line-height:1.5}
main{max-width:520px;margin:6vh auto 40px;background:#fff;border-radius:18px;padding:28px 22px;box-shadow:0 1px 3px rgba(0,0,0,.08)}
.brand{font-family:'Varela Round',Verdana,sans-serif;font-weight:bold;letter-spacing:.02em;font-size:15px;margin-bottom:14px}.brand span{background:#dec323;border-radius:6px;padding:2px 8px}
h1{font-family:'Varela Round',Verdana,sans-serif;font-size:22px;margin:0 0 8px}h2{font-family:'Varela Round',Verdana,sans-serif;font-size:17px;margin:22px 0 10px}
.opts{display:flex;gap:10px;flex-wrap:wrap}.opts label{flex:1;min-width:110px}
.scale{display:grid;grid-template-columns:repeat(5,1fr);gap:8px}
input[type=radio]{position:absolute;opacity:0;pointer-events:none}
.pill{display:block;text-align:center;border:2px solid #d9d6cc;border-radius:12px;padding:12px 0;font-size:17px;font-weight:bold;cursor:pointer;user-select:none}
input[type=radio]:checked+.pill{background:#dec323;border-color:#231f20}input[type=radio]:focus-visible+.pill{outline:3px solid #1c4ea2}
.ends{display:flex;justify-content:space-between;font-size:13px;color:#6b665c;margin-top:6px}
textarea{width:100%;min-height:110px;border:2px solid #d9d6cc;border-radius:12px;padding:10px;font:inherit;font-size:16px}
button{margin-top:20px;width:100%;background:#231f20;color:#fff;border:0;border-radius:999px;padding:14px 22px;font-size:16px;font-weight:bold;cursor:pointer}button[disabled]{opacity:.6}
.note{font-size:13px;color:#6b665c;margin-top:16px}a{color:#231f20}.err{color:#ef4136;font-weight:bold;min-height:1.5em;margin-top:10px}
</style></head><body><main><div class="brand"><span>manati</span></div>${inner}</main></body></html>`,
  { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } });

const message = (title, body, status) => shell(title, `<h1>${esc(title)}</h1>${body}`, status);

function surveyPage(kind) {
  const cancelled = kind === "c";
  const intro = cancelled
    ? "Thank you for considering Manati for your study funding. Please tell us how we did, even though your application didn't go ahead. It takes about a minute."
    : "Congratulations on your study loan. Please tell us how we did. It takes about a minute.";
  const scale = Array.from({ length: 10 }, (_, i) => i + 1)
    .map((n) => `<label><input type="radio" name="score" value="${n}" required><span class="pill">${n}</span></label>`).join("");
  return shell("Rate our service", `
<h1>Rate our service</h1><p>${intro}</p>
<form method="post" id="f" novalidate>
<h2>Would you recommend Manati to your friends, family and colleagues?</h2>
<div class="opts"><label><input type="radio" name="recommend" value="Yes" required><span class="pill">Yes</span></label><label><input type="radio" name="recommend" value="No"><span class="pill">No</span></label></div>
<h2>Overall, how satisfied are you with our service?</h2>
<div class="scale">${scale}</div><div class="ends"><span>1 = not satisfied at all</span><span>10 = extremely satisfied</span></div>
<h2 id="q3">Is there anything you'd like to tell us? (optional)</h2>
<textarea name="comment" maxlength="2000" aria-labelledby="q3"></textarea>
<div class="err" id="err" role="alert"></div>
<button type="submit" id="b">Send my feedback</button>
<p class="note">Please don't include ID numbers or bank details. Your answers are linked to your application so we can follow up if something went wrong. See our <a href="https://manati.co.za/privacy/">Privacy Notice</a>.</p>
</form>
<script>
(function(){
var f=document.getElementById('f'),q=document.getElementById('q3'),err=document.getElementById('err'),b=document.getElementById('b');
function val(n){var x=f.querySelector('input[name="'+n+'"]:checked');return x?x.value:'';}
function prompt(){var s=parseInt(val('score'),10),r=val('recommend');
 if(!s){q.textContent="Is there anything you'd like to tell us? (optional)";return;}
 if(s<=7)q.textContent="What is the main reason for your score? (optional)";
 else if(r==='No')q.textContent="Why wouldn't you recommend Manati? (optional)";
 else q.textContent="Is there anything we could have done to make your experience even better? (optional)";}
f.addEventListener('change',prompt);
f.addEventListener('submit',function(e){
 if(!val('recommend')||!val('score')){e.preventDefault();err.textContent='Please answer both questions before sending.';return;}
 b.disabled=true;b.textContent='Sending...';});
})();
</script>`);
}

const tries = () => getStore({ name: "rate-our-service", consistency: "strong" });

async function saveToTaskFlow(token, score, recommend, comment) {
  // Plain "key=value" lines (TaskFlow server actions can't import json); comment last, may span lines.
  const data = "token=" + token + "\nscore=" + score + "\nrecommend=" + recommend + "\ncomment=" + comment;
  const logId = await tfCall("x_webhook_logs", "create", [{ x_name: "Rating " + token, x_data: data, x_state: "error" }]);
  const log = (await tfCall("x_webhook_logs", "read", [[logId]], { fields: ["x_state", "x_name"] }))[0] || {};
  const name = String(log.x_name || "");
  if (log.x_state === "processed" && name.startsWith("Rating saved")) return "saved";
  if (name.startsWith("Rating: already answered")) return "already";
  if (name.startsWith("Rating: unknown link")) return "unknown";
  return "error:" + logId + " " + log.x_state + " " + name.slice(0, 120);
}

export default async (req, context) => {
  const url = new URL(req.url);
  const token = (context && context.params && context.params.token) || url.pathname.split("/").pop();
  const kind = url.searchParams.get("k") === "c" ? "c" : "s";
  const contact = '<p>Please email <a href="mailto:info@manati.co.za">info@manati.co.za</a> if you would like to tell us anything.</p>';
  if (!TOKEN_RE.test(token || "")) return message("Link not recognised", "<p>This feedback link isn't valid.</p>" + contact, 404);

  if (req.method !== "POST") return surveyPage(kind);

  const form = await req.formData().catch(() => null);
  const score = parseInt(form && form.get("score"), 10);
  const recommend = form && form.get("recommend");
  const comment = String((form && form.get("comment")) || "").replace(/\r/g, "").trim().slice(0, 2000);
  if (!(score >= 1 && score <= 10) || !["Yes", "No"].includes(recommend)) return surveyPage(kind);

  // Never more than a few attempts per link, so a broken link can't flood TaskFlow.
  const key = "t-" + token;
  const rec = (await tries().get(key, { type: "json" }).catch(() => null)) || { n: 0 };
  if (rec.done) return message("Thank you", "<p>We've already received your feedback. Thank you for taking the time.</p>");
  if (rec.n >= MAX_TRIES) return message("Something went wrong", "<p>We couldn't save your feedback.</p>" + contact, 429);
  await tries().setJSON(key, { ...rec, n: rec.n + 1, at: Date.now() });

  let result;
  try { result = await saveToTaskFlow(token, score, recommend, comment); }
  catch (e) { resetSession(); result = "error:" + String(e).slice(0, 150); }
  console.log("rate", token.slice(0, 6) + "…", "score", score, "->", result.slice(0, 160));

  if (result === "saved" || result === "already") {
    await tries().setJSON(key, { ...rec, n: rec.n + 1, done: true, at: Date.now() });
    if (result === "already") return message("Thank you", "<p>We've already received your feedback. Thank you for taking the time.</p>");
    const share = score >= 8 && recommend === "Yes"
      ? '<p>If you know someone who needs help with study fees, they can apply at <a href="https://manati.co.za/">manati.co.za</a>.</p>' : "";
    const follow = score <= 6 ? "<p>We're sorry we fell short. Someone from our team will look at your comments.</p>" : "";
    return message("Thank you for your feedback", "<p>We value your time and read every response.</p>" + follow + share);
  }
  if (result === "unknown") return message("Link not recognised", "<p>We couldn't match this feedback link to an application.</p>" + contact, 404);
  return message("Something went wrong", "<p>We couldn't save your feedback just now. Please try the link again a little later.</p>" + contact, 502);
};
