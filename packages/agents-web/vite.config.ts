import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const packageJson = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string };

// Keep in sync with the supported serviceApi array in scripts/write-manifest.mjs.
const supportedServiceApi = [1];

export default defineConfig({
  base: "./",
  plugins: [react()],
  define: {
    __ARKCODE_WEB_VERSION__: JSON.stringify(packageJson.version),
    __ARKCODE_WEB_SERVICE_API__: JSON.stringify(supportedServiceApi),
  },
  server: {
    port: 5173,
    proxy: {
      "/api": { target: "https://localhost:8444", secure: false, ws: true },
      "/ws": { target: "wss://localhost:8444", secure: false, ws: true },
    },
  },
  build: { outDir: "../../lib/agents-web", emptyOutDir: true },
});
