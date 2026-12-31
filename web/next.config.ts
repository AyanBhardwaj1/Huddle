import type { NextConfig } from "next";

// Security headers on every response. No strict CSP: the TV embeds YouTube, phones open wallet apps and Coinbase
// Onramp, and the box's web preview frames the TV page; the headers below are the ones that break nothing.
const SECURITY_HEADERS = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  // Only this site may frame its pages (the /host laptop view frames the TV page).
  { key: "X-Frame-Options", value: "SAMEORIGIN" },
  { key: "Content-Security-Policy", value: "frame-ancestors 'self'" },
  // Nothing here uses the camera, microphone, location or payment APIs.
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()" },
  { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
];

const nextConfig: NextConfig = {
  // The CDP SDK is only loaded on the server, and only when Coinbase mode is on.
  serverExternalPackages: ["@coinbase/cdp-sdk"],
  poweredByHeader: false,
  async headers() {
    return [
      { source: "/:path*", headers: SECURITY_HEADERS },
      // The service worker (docs/prd/04-offline.md): always revalidated, so an update reaches phones on their next visit.
      {
        source: "/sw.js",
        headers: [
          { key: "Content-Type", value: "application/javascript; charset=utf-8" },
          { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
          { key: "Content-Security-Policy", value: "default-src 'self'; script-src 'self'" },
        ],
      },
    ];
  },
};

export default nextConfig;
