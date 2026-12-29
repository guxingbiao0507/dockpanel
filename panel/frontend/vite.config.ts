import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { brand } from "./brand";

export default defineConfig({
  plugins: [brand(), react(), tailwindcss()],
  server: {
    proxy: {
      "/api": "http://127.0.0.1:3080",
    },
  },
  resolve: {
    alias: { "@": "/src" },
  },
});
