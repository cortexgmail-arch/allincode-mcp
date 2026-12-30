import { describe, expect, it } from "vitest";
import {
  base64ToBytes,
  bytesToBase64,
  decryptEnvelope,
  encryptEnvelope,
  parseEnvelope,
  reencryptEnvelope
} from "../src/crypto/vault.js";
import { generateBase64Key } from "./helpers/sqlite-fake.js";

describe("AES-GCM-256 vault", () => {
  it("round-trips multi-header auth JSON with v<n>:<iv>:<ct> envelope format", async () => {
    const key = generateBase64Key();
    const payload = JSON.stringify({
      headers: {
        Authorization: "Bearer ghp_supersecret1234",
        "CF-Access-Client-Id": "client-id-abc.access",
        "CF-Access-Client-Secret": "client-secret-xyz9"
      }
    });

    const envelope = await encryptEnvelope(payload, key, 1);
    expect(envelope).toMatch(/^v1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);

    const parsed = parseEnvelope(envelope);
    expect(parsed.version).toBe(1);
    expect(parsed.iv.byteLength).toBe(12);

    const decrypted = await decryptEnvelope(envelope, {
      masterKey: key,
      activeKeyVersion: 1
    });
    expect(decrypted.plaintext).toBe(payload);
    expect(decrypted.keyVersion).toBe(1);
    expect(decrypted.usedPreviousKey).toBe(false);
  });

  it("generates a unique random 12-byte IV on every call", async () => {
    const key = generateBase64Key();
    const e1 = await encryptEnvelope("same-secret", key, 1);
    const e2 = await encryptEnvelope("same-secret", key, 1);
    expect(e1).not.toBe(e2);
    expect(bytesToBase64(parseEnvelope(e1).iv)).not.toBe(bytesToBase64(parseEnvelope(e2).iv));
  });

  it("rejects tampered ciphertext, IV, or key version metadata", async () => {
    const key = generateBase64Key();
    const envelope = await encryptEnvelope("sensitive-data", key, 1);
    const [ver, ivB64, ctB64] = envelope.split(":") as [string, string, string];

    const ctBytes = base64ToBytes(ctB64);
    ctBytes[0] = ctBytes[0]! ^ 0xff;
    await expect(
      decryptEnvelope(`${ver}:${ivB64}:${bytesToBase64(ctBytes)}`, {
        masterKey: key,
        activeKeyVersion: 1
      })
    ).rejects.toThrow();

    const ivBytes = base64ToBytes(ivB64);
    ivBytes[0] = ivBytes[0]! ^ 0x01;
    await expect(
      decryptEnvelope(`${ver}:${bytesToBase64(ivBytes)}:${ctB64}`, {
        masterKey: key,
        activeKeyVersion: 1
      })
    ).rejects.toThrow();

    // Tampering key version breaks AAD authentication even if same key is passed as previous
    await expect(
      decryptEnvelope(`v2:${ivB64}:${ctB64}`, {
        masterKey: generateBase64Key(),
        activeKeyVersion: 3,
        previousMasterKey: key
      })
    ).rejects.toThrow();
  });

  it("supports zero-downtime key rotation via PREVIOUS_MASTER_KEY -> MASTER_KEY", async () => {
    const oldKey = generateBase64Key();
    const newKey = generateBase64Key();
    const secret = JSON.stringify({ headers: { Authorization: "Bearer rotate-me-42" } });

    const oldEnvelope = await encryptEnvelope(secret, oldKey, 1);

    // Fails when PREVIOUS_MASTER_KEY is missing
    await expect(
      decryptEnvelope(oldEnvelope, { masterKey: newKey, activeKeyVersion: 2 })
    ).rejects.toThrow();

    // Decrypts via PREVIOUS_MASTER_KEY fallback
    const legacyRead = await decryptEnvelope(oldEnvelope, {
      masterKey: newKey,
      activeKeyVersion: 2,
      previousMasterKey: oldKey,
      previousKeyVersion: 1
    });
    expect(legacyRead.plaintext).toBe(secret);
    expect(legacyRead.keyVersion).toBe(1);
    expect(legacyRead.usedPreviousKey).toBe(true);

    // Re-encrypts under active MASTER_KEY at v2 with fresh IV
    const rotated = await reencryptEnvelope(oldEnvelope, {
      masterKey: newKey,
      activeKeyVersion: 2,
      previousMasterKey: oldKey
    });
    expect(rotated.keyVersion).toBe(2);
    expect(rotated.envelope.startsWith("v2:")).toBe(true);
    expect(parseEnvelope(rotated.envelope).iv).not.toEqual(parseEnvelope(oldEnvelope).iv);

    // Now decrypts strictly with new MASTER_KEY alone
    const afterRotation = await decryptEnvelope(rotated.envelope, {
      masterKey: newKey,
      activeKeyVersion: 2
    });
    expect(afterRotation.plaintext).toBe(secret);
    expect(afterRotation.usedPreviousKey).toBe(false);
  });

  it("rejects non-32-byte keys", async () => {
    const shortKey = bytesToBase64(new Uint8Array(16));
    await expect(encryptEnvelope("data", shortKey, 1)).rejects.toThrow(/32 bytes/);
  });
});
