/*
 * Response headers that keep content from running as script.
 *
 * This page is served through ingress, same-origin with Home Assistant's own
 * frontend, so script running here can reach the parent page and the signed-in
 * user's HA session. The frontend already never turns a reply into live HTML
 * (frontend/js/safe-html.js); the policy below is the second layer, so a slip
 * there still runs nothing: scripts only from this server's own files, no
 * inline script or event handlers, no plugins, no <base> tricks.
 *
 * Attachments (/uploads) are user- or agent-supplied files served from the
 * same origin — an uploaded .html would otherwise be a page that runs here.
 * They get a sandboxed policy that runs nothing at all, and nosniff so a file
 * cannot be read as a type it was not served as.
 */
export const APP_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  // Markdown images may point anywhere on the web; data:/blob: are attachment previews.
  "img-src * data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' ws: wss:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'self'",
].join('; ');

export const UPLOAD_CSP = "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox";

export function appSecurityHeaders(_req, res, next) {
  res.setHeader('Content-Security-Policy', APP_CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
}

export function uploadSecurityHeaders(_req, res, next) {
  res.setHeader('Content-Security-Policy', UPLOAD_CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
}
