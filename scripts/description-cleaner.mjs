const PROMO_LINE = /(?:\\bsubscribe\\b|\\bsubscribers?\\b|\\bsmash\\s+that\\s+like\\b|\\blike\\s+and\\s+share\\b|\\blike\\s+this\\s+video\\b|\\bcomment\\s+below\\b|\\bturn\\s+on\\s+notifications\\b|\\bbell\\s+icon\\b|\\bfollow\\s+(?:me|us)\\b|\\bjoin\\s+(?:my|our)\\s+(?:channel|discord|community)\\b|\\bcheck\\s+out\\s+my\\s+(?:channel|merch|store)\\b|\\bmerch(?:andise)?\\b|\\bsupport\\s+(?:the\\s+)?channel\\b|\\bdonate\\b|\\bpatreon\\b|\\bko-?fi\\b|\\bpaypal\\b|\\bsponsored\\s+by\\b|\\buse\\s+code\\b|\\baffiliate\\s+link\\b|\\bmy\\s+(?:instagram|twitter|tiktok|facebook|discord)\\b|\\b(?:instagram|twitter|tiktok|facebook|discord)\\s*:\\s*|https?:\\/\\/|www\\.)/i;
const PROMO_HEADING = /^(?:socials?|follow(?:\\s+me)?|connect\\s+with\\s+me|support\\s+(?:me|the\\s+channel)|my\\s+links|important\\s+links|business\\s+inquiries|contact\\s+me|sponsors?|credits?\\s+and\\s+links)\\s*:?$/i;

export function cleanVideoDescription(input) {
  if (!input) return "";
  const lines = String(input).replace(/\\r/g, "").split("\\n");
  const kept = [];
  let skipSection = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      if (kept.length && kept[kept.length - 1] !== "") kept.push("");
      continue;
    }
    if (PROMO_HEADING.test(line)) { skipSection = true; continue; }
    if (skipSection) {
      if (/^(?:about\\s+the\\s+video|synopsis|description|plot|story)\\s*:?$/i.test(line)) skipSection = false;
      else continue;
    }
    if (PROMO_LINE.test(line)) continue;
    if (/^(?:#\\w+\\s*)+$/.test(line)) continue;
    kept.push(line);
  }
  return kept.join("\\n").replace(/\\n{3,}/g, "\\n\\n").trim().slice(0, 3500);
}
