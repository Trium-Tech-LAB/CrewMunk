import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { type PluginOption, defineConfig } from "vite";
import { readE6TlsLoopback } from "../../quality/e6/tls-loopback.mjs";

export default defineConfig(({ isPreview }) => {
  const {
    CREWMUNK_API_PROXY_TARGET,
    CREWMUNK_E6_TLS_PORT,
    CREWMUNK_E6_TLS_CERT,
    CREWMUNK_E6_TLS_KEY,
  } = process.env;
  const proxy = { "/api": CREWMUNK_API_PROXY_TARGET ?? "http://127.0.0.1:3001" };
  const plugins: PluginOption[] = [react(), tailwindcss()];
  if (
    [CREWMUNK_E6_TLS_PORT, CREWMUNK_E6_TLS_CERT, CREWMUNK_E6_TLS_KEY].some((v) => v !== undefined)
  ) {
    if (!isPreview || CREWMUNK_API_PROXY_TARGET !== "http://127.0.0.1:3203")
      throw new Error("Le profil HTTPS E6 requiert le proxy API local.");
    const tls = readE6TlsLoopback({
      port: CREWMUNK_E6_TLS_PORT ?? "",
      certPath: CREWMUNK_E6_TLS_CERT ?? "",
      keyPath: CREWMUNK_E6_TLS_KEY ?? "",
    });
    const host = "127.0.0.1";
    const authority = `${host}:${tls.port}`;
    plugins.push({
      name: "crewmunk-e6-tls-loopback",
      configurePreviewServer({ config, middlewares }) {
        const preview = config.preview;
        if (preview.host !== host || preview.port !== tls.port || !preview.strictPort)
          throw new Error("Écoute HTTPS E6 privée invalide.");
        middlewares.use((request, response, next) => {
          if ((request.headers[":authority"] ?? request.headers.host) === authority) next();
          else {
            response.statusCode = 421;
            response.end();
          }
        });
      },
    });
    return {
      plugins,
      preview: { host, port: tls.port, strictPort: true, https: tls.https, cors: false, proxy },
    };
  }
  return {
    plugins,
    server: { host: "127.0.0.1", port: 4173, strictPort: true, proxy },
    preview: { proxy },
  };
});
