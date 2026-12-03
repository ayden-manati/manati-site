// Rollover 2027 WhatsApp button (3 Dec 2026).
// Meta approved the button link as "https://manati.co.za/apply-bot{{1}}" with no "/" or "?" before the
// variable, so customers arrive on /apply-bot<invite id> (e.g. /apply-bot190206), which does not exist.
// Redirect exactly that shape to Nati with the campaign and invite in the query string, as the email links do.
// Nati still uses the invite only after the SMS code check and the phone match (netlify/lib/invite.js).
// Only /apply-bot followed by 1 to 9 digits (and an optional trailing slash) reaches this function.
const RE = /^\/apply-bot(\d{1,9})\/?$/;

export default async (request, context) => {
  const url = new URL(request.url);
  const m = RE.exec(url.pathname);
  if (!m) return context.next();
  const to = new URL("/apply-bot/", url.origin);
  to.searchParams.set("utm_campaign", "Rollover2027");
  to.searchParams.set("utm_source", "whatsapp");
  to.searchParams.set("r", m[1]);
  return Response.redirect(to.toString(), 302);
};

export const config = { pattern: "^/apply-bot\\d{1,9}/?$" };
