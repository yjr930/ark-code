import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  base: "./",
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": { target: "https://localhost:8444", secure: false, ws: true },
      "/ws": { target: "wss://localhost:8444", secure: false, ws: true },
    },
  },
  build: { outDir: "../../lib/agents-web", emptyOutDir: true },
});
