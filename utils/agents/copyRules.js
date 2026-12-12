/**
 * Business rules for anything an agent drafts that a customer could read.
 *
 * Checked in code, not just asked for in a prompt: a draft that breaks one is
 * refused with the reasons, so the agent rewrites it. The rules come from
 * decisions the owner has already made (memory notes: membership is a pace,
 * Suffolk-only license, the Free Visit is a to-do-list visit with no labor
 * (since 2026-10-30), no discounts without approval).
 */

const RULES = [
  /*
   * The Free Visit program ended (owner, 2026-12-12). No customer copy may offer
   * it or any free visit, estimate or walkthrough - drafts AND the send-time
   * re-check of approved emails and Google posts.
   */
  {
    re: /\bfree\s+(first\s+)?visit\b|\bfirst visit (is )?free\b|\bfree\s+(walk-?\s?through|consultation)\b|\/book\/free\b/i,
    why: "The Free Visit program has ended: never offer a free visit, a free first visit, a free walkthrough or consultation, or link /book/free.",
  },
  { re: /\bunlimited\b/i, why: 'Never "unlimited" - membership is a pace, not unlimited service.' },
  { re: /\b\d+\s+visits?\s+(per|a|each)\s+month\b/i, why: 'Never "N visits per month" for standard visits - membership is a pace.' },
  { re: /\bvisit credits?\b|\bactive (booking|appointment)s?\b/i, why: '"visit credits" / "active booking" are internal words, never customer copy.' },
  { re: /\bno monthly visit limit\b/i, why: '"no monthly visit limit" reads as unlimited and contradicts the Terms.' },
  { re: /\b(ny|new york) state licen[cs]ed\b|\blicen[cs]ed in nassau\b/i, why: "The license (HI-71484) is Suffolk County only." },
  { re: /\bfree (first )?(visit|inspection)\b[^.]{0,40}\b(inspection|estimate|assessment|quote)\b|\bfree (inspection|estimate|assessment)\b/i, why: "Never call the Free Visit an inspection, estimate, assessment or quote." },
  /*
   * Since 2026-10-30 the Free Visit goes over the to-do list and recommends a
   * service; the booking page says repairs and labor are not included. Copy
   * that promises work on it (the old offer) is refused - drafts AND the
   * send-time re-check of approved emails and Google posts.
   */
  {
    re: /\b(real |paid )?(working|labou?r) visit\b|\breal (handyman )?work\b|\b90[- ]?minutes?\b|\bget(s)? (started|to work) on your list\b|\bdoes the work on your list\b|\b(spend|spends|spent) up to\b/i,
    why: "The Free Visit includes no labor (since 2026-10-30): we walk through the to-do list and help choose the right service. Never promise work, repairs, a working visit or 90 minutes on it.",
  },
  { re: /\b(first|only)\b[^.]{0,30}\bhandyman membership\b/i, why: 'Never claim to be the first or only handyman membership on Long Island.' },
  { re: /\bhouseholds?\b/i, why: 'Say "customers", not "households".' },
  { re: /\b(one|once|1)\s+(free\s+(first\s+)?visit\s+)?(per|for each|each)\s+(home|house|address|property|household)\b/i, why: 'The free first visit is ONE PER CUSTOMER (new customers only), never "one per home" or "per address".' },
  { re: /\b\d+\s?%\s?off\b|\bdiscount|\bcoupon|\bpromo(tion)? code|\bon sale\b|\bfree month\b|\bspecial offer\b/i, why: "No discounts or offers: pricing and promotions are owner decisions." },
  { re: /\$\s?\d/, why: "No prices in agent copy: prices change and must come from the live catalogue." },
  { re: /\b(reviews? say|customers say|rated #?1|best in|award)/i, why: "No claimed reviews, ratings or awards in drafted copy." },
  { re: /\b(sms|text message|we'?ll text)\b/i, why: "Email playbooks must not promise texts (marketing SMS consent is separate)." },
];

/** Returns a list of reasons the text breaks the rules (empty = OK). */
function checkCopy(text) {
  const t = String(text || "");
  return RULES.filter((r) => r.re.test(t)).map((r) => r.why);
}

module.exports = { RULES, checkCopy };
