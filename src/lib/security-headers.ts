/**
 * Security headers for every response (PRD §7). Applied in next.config.ts.
 *
 * CSP without nonces: the app uses Partial Prerendering (Cache Components), and a per-request nonce
 * can't reach scripts in the prerendered static shell (node_modules/next/dist/docs/app/guides/
 * content-security-policy.md). So scripts and styles allow 'unsafe-inline' (Next.js inlines its RSC
 * payload and the theme script); everything else is locked down to this origin.
 */
export function contentSecurityPolicy(env: { dev: boolean; vercelEnv?: string }): string {
  const preview = env.vercelEnv === "preview";
  const directives: Record<string, string[]> = {
    "default-src": ["'self'"],
    "script-src": [
      "'self'",
      "'unsafe-inline'",
      ...(env.dev ? ["'unsafe-eval'"] : []),
      ...(preview ? ["https://vercel.live"] : []),
    ],
    "style-src": ["'self'", "'unsafe-inline'"],
    "img-src": ["'self'", "data:", "blob:", "https://avatars.githubusercontent.com"],
    "font-src": ["'self'", ...(preview ? ["https://vercel.live"] : [])],
    "connect-src": ["'self'", ...(preview ? ["https://vercel.live"] : [])],
    "frame-src": preview ? ["https://vercel.live"] : ["'none'"],
    "object-src": ["'none'"],
    "base-uri": ["'self'"],
    // Signing in without JavaScript posts the form and is redirected to GitHub.
    "form-action": ["'self'", "https://github.com"],
    "frame-ancestors": ["'none'"],
  };
  const policy = Object.entries(directives).map(([k, v]) => `${k} ${v.join(" ")}`);
  // Only over HTTPS: on http://localhost it would rewrite the app's own requests.
  if (env.vercelEnv) policy.push("upgrade-insecure-requests");
  return policy.join("; ");
}

export function securityHeaders(env: { dev: boolean; vercelEnv?: string }) {
  return [
    { key: "Content-Security-Policy", value: contentSecurityPolicy(env) },
    ...(env.vercelEnv
      ? [
          {
            key: "Strict-Transport-Security",
            value: "max-age=63072000; includeSubDomains; preload",
          },
        ]
      : []),
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    { key: "X-Frame-Options", value: "DENY" },
    {
      key: "Permissions-Policy",
      value: "camera=(), microphone=(), geolocation=(), browsing-topics=()",
    },
  ];
}
