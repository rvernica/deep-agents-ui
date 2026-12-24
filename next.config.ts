import type { NextConfig } from "next";

// `next build` and `next start` both read BASE_PATH and LANGGRAPH_PROXY_URL, and
// pages return 404 when BASE_PATH differs between them.

// URL of a LangGraph server that the UI server proxies at <BASE_PATH>/api.
const langgraphProxyUrl = process.env.LANGGRAPH_PROXY_URL?.replace(/\/+$/, "");

// The UI signs users in with OpenID Connect when both are set.
const oidcAuthority = process.env.NEXT_PUBLIC_OIDC_AUTHORITY;
const oidcClientId = process.env.NEXT_PUBLIC_OIDC_CLIENT_ID;
if (Boolean(oidcAuthority) !== Boolean(oidcClientId)) {
  throw new Error(
    "Set both NEXT_PUBLIC_OIDC_AUTHORITY and NEXT_PUBLIC_OIDC_CLIENT_ID, or neither."
  );
}
// The login leaves no settings dialog to enter these in.
if (
  oidcAuthority &&
  !(
    process.env.NEXT_PUBLIC_DEPLOYMENT_URL &&
    process.env.NEXT_PUBLIC_ASSISTANT_ID
  )
) {
  throw new Error(
    "The login needs NEXT_PUBLIC_DEPLOYMENT_URL and NEXT_PUBLIC_ASSISTANT_ID."
  );
}

const nextConfig: NextConfig = {
  // Path prefix the UI is served under, e.g. "/agent".
  basePath: process.env.BASE_PATH || undefined,
  // The login builds its redirect address from it in the browser.
  env: { BASE_PATH: process.env.BASE_PATH || "" },
  // Hosts allowed to reach the dev server, e.g. when it's fronted by a
  // reverse proxy on a custom domain. Set ALLOWED_DEV_ORIGINS to a
  // comma-separated list (e.g. "agents.paradigm4.sh"). Unset = no extra origins.
  allowedDevOrigins: process.env.ALLOWED_DEV_ORIGINS?.split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  ...(langgraphProxyUrl && {
    rewrites: async () => [
      { source: "/api/:path*", destination: `${langgraphProxyUrl}/:path*` },
    ],
    // Next.js ends a proxied request after 30 seconds without data by default.
    experimental: { proxyTimeout: 10 * 60 * 1000 },
    // Compression holds back streamed events until its buffer fills.
    compress: false,
  }),
};

export default nextConfig;
