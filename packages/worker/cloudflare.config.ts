// Deploy with `npx cf deploy` from this directory. Secrets are set once per deployment, never here:
//   npx cf workers secrets update PLATFORM_ADMIN_TOKEN --worker endpaper --type secret_text
//   npx cf workers secrets update CREDENTIAL_KEY --worker endpaper --type secret_text   (openssl rand -base64 32)
// See README.md for hostnames and for stores that bring their own domain.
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
    },
    exports: {
      BusinessDO: exports.durableObject({ storage: "sqlite" }),
      TenantRegistry: exports.durableObject({ storage: "sqlite" }),
    },
  },
});
