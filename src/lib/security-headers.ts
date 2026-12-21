/**
 * Security headers for every response (PRD §7). Applied in next.config.ts.
 *
 * CSP without nonces: the app uses Partial Prerendering (Cache Components), and a per-request nonce
 * can't reach scripts in the prerendered static shell (node_modules/next/dist/docs/app/guides/
 * content-security-policy.md). So scripts and styles allow 'unsafe-inline' (Next.js inlines its RSC
 * payload and the theme script); everything else is locked down to this origin.
 */
type HeaderEnv = {
  dev: boolean;
  vercelEnv?: string;
  /** AUTH_PRODUCTION_URL: a preview's OAuth round trip ends with a redirect through production. */
  authProductionURL?: string;
};

// Vercel Toolbar, injected on previews (vercel.com/docs/vercel-toolbar/managing-toolbar).
const TOOLBAR = {
  script: ["https://vercel.live"],
  style: ["https://vercel.live"],
  img: ["https://vercel.live", "https://vercel.com"],
  font: ["https://vercel.live", "https://assets.vercel.com"],
  connect: ["https://vercel.live", "wss://ws-us3.pusher.com"],
  frame: ["https://vercel.live"],
};

export function contentSecurityPolicy(env: HeaderEnv): string {
  const preview = env.vercelEnv === "preview";
  const toolbar = (k: keyof typeof TOOLBAR) => (preview ? TOOLBAR[k] : []);
  const productionOrigin =
    preview && env.authProductionURL ? [new URL(env.authProductionURL).origin] : [];
  const directives: Record<string, string[]> = {
    "default-src": ["'self'"],
    "script-src": [
      "'self'",
      "'unsafe-inline'",
      ...(env.dev ? ["'unsafe-eval'"] : []),
      ...toolbar("script"),
    ],
    "style-src": ["'self'", "'unsafe-inline'", ...toolbar("style")],
    "img-src": [
      "'self'",
      "data:",
      "blob:",
      "https://avatars.githubusercontent.com",
      ...toolbar("img"),
    ],
    "font-src": ["'self'", ...toolbar("font")],
    "connect-src": ["'self'", ...toolbar("connect")],
    "frame-src": preview ? TOOLBAR.frame : ["'none'"],
    "object-src": ["'none'"],
    "base-uri": ["'self'"],
    // Signing in without JavaScript posts the form and follows redirects to GitHub (and, on a
    // preview, back through production): browsers check form-action on every redirect hop.
    "form-action": ["'self'", "https://github.com", ...productionOrigin],
    "frame-ancestors": ["'none'"],
  };
  const policy = Object.entries(directives).map(([k, v]) => `${k} ${v.join(" ")}`);
  // Only over HTTPS: on http://localhost it would rewrite the app's own requests.
  if (env.vercelEnv) policy.push("upgrade-insecure-requests");
  return policy.join("; ");
}

export function securityHeaders(env: HeaderEnv) {
  return [
    { key: "Content-Security-Policy", value: contentSecurityPolicy(env) },
    ...(env.vercelEnv
      ? [
          {
            key: "Strict-Transport-Security",
            // No `preload`: the preload list only takes apex domains, and preloading joaomarcos.dev
            // would force HTTPS on all its subdomains for good.
            value: "max-age=63072000; includeSubDomains",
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
