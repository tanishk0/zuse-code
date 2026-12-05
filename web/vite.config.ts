// Runs the React dev server with same-origin API proxying; production assets are served by Fastify.
import { defineConfig } from "vite";
const paths = [
  "/auth",
  "/github",
  "/sessions",
  "/runs",
  "/questions",
  "/reviews",
  "/publications",
  "/models",
  "/usage",
  "/workspaces",
  "/healthz",
  "/readyz",
];
export default defineConfig({
  root: "web",
  build: { outDir: "dist", emptyOutDir: true },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: Object.fromEntries(
      paths.map((path) => [
        path,
        {
          target: process.env.ZUSE_DEV_API_ORIGIN ?? "http://127.0.0.1:3001",
          changeOrigin: false,
        },
      ]),
    ),
  },
});
