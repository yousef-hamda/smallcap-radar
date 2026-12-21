import vinext from "vinext";
import { defineConfig } from "vite";
import hostingConfig from "./.openai/hosting.json" with { type: "json" };
import { sites } from "./build/sites-vite-plugin.ts";
import { compressResponses } from "./build/compress-responses.ts";

const SITE_CREATOR_PLACEHOLDER_DATABASE_ID =
  "00000000-0000-4000-8000-000000000000";

const { d1, r2 } = hostingConfig;

// macOS Seatbelt blocks FSEvents, so Codex previews need polling for HMR.
const isCodexSeatbeltSandbox = process.env.CODEX_SANDBOX === "seatbelt";
const railwayHost = process.env.RAILWAY_PUBLIC_DOMAIN;
const railwayPort = Number.parseInt(process.env.PORT || "", 10);
const allowedHosts = ["terminal.local", ".up.railway.app", railwayHost].filter(
  (host): host is string => Boolean(host),
);

const localBindingConfig = {
  main: "./worker/index.ts",
  compatibility_flags: ["nodejs_compat"],
  d1_databases: d1
    ? [
        {
          binding: d1,
          database_name: "site-creator-d1",
          database_id: SITE_CREATOR_PLACEHOLDER_DATABASE_ID,
        },
      ]
    : [],
  r2_buckets: r2
    ? [
        {
          binding: r2,
          bucket_name: "site-creator-r2",
        },
      ]
    : [],
};

export default defineConfig(async () => {
  // Keep Wrangler and Miniflare state project-local. These are non-secret tool
  // settings; application environment belongs in ignored `.env*` files.
  process.env.WRANGLER_WRITE_LOGS ??= "false";
  process.env.WRANGLER_LOG_PATH ??= ".wrangler/logs";
  process.env.MINIFLARE_REGISTRY_PATH ??= ".wrangler/registry";
  // Miniflare otherwise records every request and query in an unbounded trace
  // database under persistState, which filled the production volume.
  process.env.X_LOCAL_OBSERVABILITY ??= "false";

  // Wrangler snapshots its log path while the Cloudflare plugin is imported.
  const { cloudflare } = await import("@cloudflare/vite-plugin");

  return {
    server: {
      host: "0.0.0.0",
      allowedHosts,
      ...(isCodexSeatbeltSandbox
        ? { watch: { useFsEvents: false, usePolling: true } }
        : {}),
    },
    preview: {
      host: "0.0.0.0",
      port: Number.isFinite(railwayPort) ? railwayPort : 4173,
      strictPort: true,
      allowedHosts,
    },
    plugins: [
      compressResponses(),
      vinext(),
      sites(),
      cloudflare({
        viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] },
        inspectorPort: false,
        // Railway mounts durable storage only at runtime. Keep Miniflare's D1
        // state inside that volume so scans, favorites and portfolios survive
        // every deploy; local development keeps the normal project path.
        persistState: { path: process.env.RAILWAY_VOLUME_MOUNT_PATH
          ? `${process.env.RAILWAY_VOLUME_MOUNT_PATH}/state`
          : ".wrangler/state" },
        config: localBindingConfig,
      }),
    ],
  };
});
