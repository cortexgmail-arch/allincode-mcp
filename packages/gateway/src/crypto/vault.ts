const AES_GCM_KEY_BYTES = 32;
const AES_GCM_IV_BYTES = 12;
const AES_GCM_TAG_BITS = 128;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

export interface VaultKeyring {
  masterKey: string;
  activeKeyVersion: number;
  previousMasterKey?: string;
  previousKeyVersion?: number;
}

export interface ParsedEnvelope {
  version: number;
  iv: Uint8Array<ArrayBuffer>;
  ciphertext: Uint8Array<ArrayBuffer>;
}

function toArrayBufferBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}

export function utf8ToBytes(value: string): Uint8Array<ArrayBuffer> {
  return toArrayBufferBytes(textEncoder.encode(value));
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    const byte = bytes[i]!;
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

export function base64ToBytes(encoded: string): Uint8Array<ArrayBuffer> {
  if (encoded.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw new Error("Invalid base64 encoding.");
  }
  const binary = atob(encoded);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

export async function sha256Bytes(input: string | Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const data = typeof input === "string" ? utf8ToBytes(input) : toArrayBufferBytes(input);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return new Uint8Array(digest);
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  return bytesToHex(await sha256Bytes(input));
}

/**
 * Produces deterministic JSON by recursively sorting object keys so logically
 * identical payloads hash to the exact same `args_sha256`.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const pairs: string[] = [];
  for (const key of keys) {
    const val = record[key];
    if (val === undefined) {
      continue;
    }
    pairs.push(`${JSON.stringify(key)}:${canonicalJson(val)}`);
  }
  return `{${pairs.join(",")}}`;
}

async function importAesGcmKey(
  base64Key: string,
  usage: "encrypt" | "decrypt"
): Promise<CryptoKey> {
  const keyBytes = base64ToBytes(base64Key.trim());
  if (keyBytes.byteLength !== AES_GCM_KEY_BYTES) {
    throw new Error(`MASTER_KEY must decode to exactly ${AES_GCM_KEY_BYTES} bytes for AES-GCM-256.`);
  }
  return crypto.subtle.importKey("raw", keyBytes, { name: "AES-GCM" }, false, [usage]);
}

export function parseEnvelope(envelope: string): ParsedEnvelope {
  const parts = envelope.split(":");
  if (parts.length !== 3) {
    throw new Error("Invalid vault envelope format.");
  }
  const [versionPart, ivPart, ctPart] = parts as [string, string, string];
  if (!/^v[1-9]\d*$/.test(versionPart)) {
    throw new Error("Invalid vault envelope key version.");
  }
  const version = Number.parseInt(versionPart.slice(1), 10);
  const iv = base64ToBytes(ivPart);
  if (iv.byteLength !== AES_GCM_IV_BYTES) {
    throw new Error(`Invalid vault envelope IV length: expected ${AES_GCM_IV_BYTES} bytes.`);
  }
  const ciphertext = base64ToBytes(ctPart);
  if (ciphertext.byteLength < AES_GCM_TAG_BITS / 8) {
    throw new Error("Invalid vault envelope ciphertext length.");
  }
  return { version, iv, ciphertext };
}

/**
 * Encrypts plaintext into `v<key_version>:<base64_12byte_iv>:<base64_ciphertext_with_tag>`.
 * Always generates a fresh cryptographically random 12-byte IV.
 */
export async function encryptEnvelope(
  plaintext: string,
  masterKey: string,
  keyVersion = 1
): Promise<string> {
  if (!Number.isInteger(keyVersion) || keyVersion < 1) {
    throw new Error("keyVersion must be a positive integer.");
  }
  const key = await importAesGcmKey(masterKey, "encrypt");
  const iv = new Uint8Array(new ArrayBuffer(AES_GCM_IV_BYTES));
  crypto.getRandomValues(iv);
  const aad = utf8ToBytes(`v${keyVersion}`);
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aad, tagLength: AES_GCM_TAG_BITS },
    key,
    utf8ToBytes(plaintext)
  );
  const ctBytes = new Uint8Array(encrypted);
  return `v${keyVersion}:${bytesToBase64(iv)}:${bytesToBase64(ctBytes)}`;
}

async function tryDecryptWithKey(
  parsed: ParsedEnvelope,
  base64Key: string
): Promise<string> {
  const key = await importAesGcmKey(base64Key, "decrypt");
  const aad = utf8ToBytes(`v${parsed.version}`);
  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: parsed.iv, additionalData: aad, tagLength: AES_GCM_TAG_BITS },
    key,
    parsed.ciphertext
  );
  return textDecoder.decode(new Uint8Array(decrypted));
}

/**
 * Decrypts a vault envelope using `MASTER_KEY`, falling back to `PREVIOUS_MASTER_KEY`
 * when the envelope's `key_version` differs from `activeKeyVersion`.
 */
export async function decryptEnvelope(
  envelope: string,
  keyring: VaultKeyring
): Promise<{ plaintext: string; keyVersion: number; usedPreviousKey: boolean }> {
  const parsed = parseEnvelope(envelope);

  if (parsed.version === keyring.activeKeyVersion) {
    const plaintext = await tryDecryptWithKey(parsed, keyring.masterKey);
    return { plaintext, keyVersion: parsed.version, usedPreviousKey: false };
  }

  const prev = keyring.previousMasterKey?.trim();
  if (!prev) {
    throw new Error(
      `Envelope key version v${parsed.version} does not match active v${keyring.activeKeyVersion} and PREVIOUS_MASTER_KEY is unset.`
    );
  }
  if (
    keyring.previousKeyVersion !== undefined &&
    parsed.version !== keyring.previousKeyVersion
  ) {
    throw new Error(
      `Envelope key version v${parsed.version} does not match previous key version v${keyring.previousKeyVersion}.`
    );
  }

  const plaintext = await tryDecryptWithKey(parsed, prev);
  return { plaintext, keyVersion: parsed.version, usedPreviousKey: true };
}

/**
 * Decrypts an envelope (using `PREVIOUS_MASTER_KEY` if rotated) and re-encrypts it
 * under `MASTER_KEY` at `activeKeyVersion` with a fresh 12-byte IV.
 */
export async function reencryptEnvelope(
  envelope: string,
  keyring: VaultKeyring
): Promise<{ envelope: string; keyVersion: number }> {
  const { plaintext } = await decryptEnvelope(envelope, keyring);
  const rotated = await encryptEnvelope(plaintext, keyring.masterKey, keyring.activeKeyVersion);
  return { envelope: rotated, keyVersion: keyring.activeKeyVersion };
}
