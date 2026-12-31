// Deploy from this directory. Secret values never go here. Both declared below must come with the first
// deploy, which creates the Worker: `npm run deploy -- --secrets-file .env.deploy`. To change one later:
//   npx cf workers secrets update CREDENTIAL_KEY --worker endpaper --type secret_text
// See README.md for how to make that file, for hostnames and for stores that bring their own domain.
import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "endpaper",
    compatibilityDate: "2026-12-01",
    entrypoint: "src/index.ts",
    observability: { enabled: true },
    env: {
      PLATFORM_ADMIN_TOKEN: bindings.secret(),
      CREDENTIAL_KEY: bindings.secret(),
      BACKUPS: bindings.r2({ name: "endpaper-backups" }),
      LIMIT_CHECKOUT: bindings.rateLimit({ namespace: "1001", simple: { limit: 20, period: 60 } }),
      LIMIT_SEARCH: bindings.rateLimit({ namespace: "1002", simple: { limit: 60, period: 60 } }),
      LIMIT_SITEMAP: bindings.rateLimit({ namespace: "1003", simple: { limit: 10, period: 60 } }),
    },
    exports: {
      BusinessDO: exports.durableObject({ storage: "sqlite" }),
      TenantRegistry: exports.durableObject({ storage: "sqlite" }),
    },
  },
});
