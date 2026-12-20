import { resolve } from "node:path";
import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  server: {
    // En local : lancer `python3 server/transfert/transfert.py` avec TRANSFERT_STORAGE.
    proxy: {
      "/api/transfert": "http://127.0.0.1:8765"
    }
  },
  build: {
    rollupOptions: {
      input: {
        index: resolve(import.meta.dirname, "index.html"),
        wireguard: resolve(import.meta.dirname, "wg.html"),
        horloge: resolve(import.meta.dirname, "horloge.html"),
        transfert: resolve(import.meta.dirname, "transfert.html"),
        aPropos: resolve(import.meta.dirname, "HTML/A-Propos.html"),
        matthieu: resolve(import.meta.dirname, "HTML/Matthieu.html")
      }
    }
  }
});
