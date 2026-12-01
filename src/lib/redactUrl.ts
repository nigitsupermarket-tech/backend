// backend/src/lib/redactUrl.ts
// Approval-link tokens are credentials that live in the URL path. Request
// loggers must never write them down, or anyone who can read the access logs
// could use a link that hasn't been used yet.
export function redactApprovalToken(url: string | undefined): string {
  return (url ?? "").replace(
    /(\/approval-links\/)[^/?#]+/g,
    "$1[redacted]",
  );
}
