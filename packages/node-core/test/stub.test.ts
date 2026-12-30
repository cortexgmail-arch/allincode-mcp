import { describe, expect, it } from "vitest";
import { NODE_CORE_VERSION, verifySharedContractSanity } from "../src/index.js";

describe("node-core stub package", () => {
  it("imports @allincode/shared contracts cleanly", () => {
    const result = verifySharedContractSanity();
    expect(result.version).toBe(NODE_CORE_VERSION);
    expect(result.defaultPolicyCount).toBe(9);
    expect(result.errorCodeCount).toBe(10);
    expect(result.sampleSessionValid).toBe(true);
  });
});
