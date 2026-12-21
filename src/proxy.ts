import { getSessionCookie } from "better-auth/cookies";
import { NextResponse, type NextRequest } from "next/server";

/**
 * Optimistic check: no session cookie → /login. The (app) layout still validates the session
 * itself (a stale cookie gets there and is redirected by requireUser()).
 * API routes authenticate on their own (session or agent token), so they're not matched.
 */
export function proxy(request: NextRequest) {
  if (getSessionCookie(request)) return NextResponse.next();
  return NextResponse.redirect(new URL("/login", request.url));
}

export const config = {
  // Everything except /api, /login, Next internals, the PWA icons and root-level static files
  // (favicon, manifest, service worker, offline page…).
  matcher: [
    "/((?!api(?:/|$)|login(?:/|$)|_next/|icons/|[^/]+\\.(?:ico|png|svg|txt|xml|webmanifest|js|html)$).*)",
  ],
};
