import { describe, expect, it } from "vitest";
import { SelfHostedEntitlements } from "../src/entitlements.ts";

describe("self-hosted entitlements", () => {
  it("unlocks everything, and a caller cannot change what the next one sees", async () => {
    const everything = {
      max_tills: null,
      managed_edi: true,
      wallet_passes: true,
      managed_feeds: true,
      custom_domain: true,
      ai_credits: null,
    };
    const provider = new SelfHostedEntitlements();
    const first = await provider.getEntitlements("t");
    expect(first).toEqual(everything);
    first.managed_edi = false;
    expect(await provider.getEntitlements("t")).toEqual(everything);
  });
});
