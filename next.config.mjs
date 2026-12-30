/** @type {import('next').NextConfig} */

// Deliberately not a script-src CSP. This page pulls artwork from 13k publisher
// domains and audio from as many again, and the ad and analytics loaders inject
// their own markup — a source allowlist over that is a list nobody can keep
// correct, and getting it wrong takes the artwork out silently. The headers
// here are the ones that are unambiguous on a site with no user-generated HTML.
// frame-ancestors is the clickjacking control and constrains only who may embed
// us, so it costs nothing to set.
const securityHeaders = [
  {
    key: "Strict-Transport-Security",
    // Safe here: http already 301s to https, and the apex has no subdomains.
    // No preload — that list is one-way and its own operator discourages it.
    value: "max-age=31536000; includeSubDomains",
  },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Content-Security-Policy", value: "frame-ancestors 'self'" },
  // The legacy half of the same control, for browsers that predate it.
  { key: "X-Frame-Options", value: "SAMEORIGIN" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  // Features this site does not use. WebAuthn is intentionally absent from the
  // list: naming publickey-credentials-* here would disable passkey sign-in.
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  },
];

const nextConfig = {
  reactStrictMode: true,
  // Dynamic pages stream their metadata into <body> by default, except for a
  // short list of bots. The DB-backed pages used to be prerendered, with title,
  // canonical and og:* in <head>; keep them there for every client.
  htmlLimitedBots: /.*/,
  // The database client (and pg underneath it) runs in the Node server only;
  // keep them external so the bundler never tries to pull them in.
  serverExternalPackages: ["@profullstack/libsql-pg", "pg"],
  images: { unoptimized: true },
  poweredByHeader: false,
  // /mcp is a documentation page in a browser and the MCP server for a client
  // (same rules as rssamp.com). Each test is something only a client sends.
  async rewrites() {
    const mcp = (key, value) => ({
      source: "/mcp",
      has: [{ type: "header", key, ...(value ? { value } : {}) }],
      destination: "/api/mcp",
    });
    return {
      beforeFiles: [
        mcp("mcp-protocol-version"),
        mcp("accept", ".*text/event-stream.*"),
        mcp("access-control-request-method"),
        mcp("content-type", ".*application/json.*"),
      ],
      afterFiles: [],
      fallback: [],
    };
  },
  async headers() {
    return [
      { source: "/:path*", headers: securityHeaders },
      // The Studio room records the visitor's own microphone and camera, so it
      // alone lifts the camera/microphone ban above (later rules win in Next).
      {
        source: "/studio/r/:slug*",
        headers: [{ key: "Permissions-Policy", value: "camera=(self), microphone=(self), geolocation=(), payment=(), usb=()" }],
      },
      // The podcaster's OpenProfile.md, discoverable from the show page
      // without parsing it (logicsrc.com/openprofile, discovery rule 2).
      {
        source: "/podcast/:slug",
        headers: [{ key: "Link", value: '<https://p0dcasters.com/podcast/:slug/openprofile.md>; rel="openprofile"' }],
      },
    ];
  },
};
export default nextConfig;
