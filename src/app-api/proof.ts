import { bytesToHex, sha256Hex } from "../crypto-utils";

// Every request carries one signed statement: this method, this URL, this body, now. The private key cannot leave
// the device, so a copied Access token alone is not enough, and a captured request is good for a minute and only
// for repeating itself.
const MAX_SKEW_SECONDS = 60;

// {"alg":"ES256","typ":"device-proof+jwt"}, compared as text: nothing in the token gets to choose the algorithm.
export const DEVICE_PROOF_HEADER = "eyJhbGciOiJFUzI1NiIsInR5cCI6ImRldmljZS1wcm9vZitqd3QifQ";

// 86 characters are the 64 bytes of r and s. A DER signature is longer and stops here.
const PROOF = /^([\w-]{1,100})\.([\w-]{1,600})\.([\w-]{86})$/;

const decode = (text: string) =>
  Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (char) => char.codePointAt(0) ?? 0);

export type DeviceProof =
  | { ok: true; signedBy: (publicKey: string) => Promise<boolean> }
  | { ok: false; error: "device" | "clock" };

/** Checks everything a proof says, before any lookup. The signature waits for the key of the device it belongs to. */
export const readDeviceProof = async (input: {
  proof: string | undefined;
  method: string;
  url: string;
  body: ArrayBuffer;
  nowMs: number;
}): Promise<DeviceProof> => {
  const refused = { ok: false, error: "device" } as const;
  const [, header, payload, signature] = PROOF.exec(input.proof ?? "") ?? [];
  if (header !== DEVICE_PROOF_HEADER) return refused;

  let claims: { iat?: unknown; m?: unknown; u?: unknown; b?: unknown } | null;
  try {
    claims = JSON.parse(new TextDecoder().decode(decode(payload)));
  } catch {
    return refused;
  }
  if (typeof claims !== "object" || claims === null || !Number.isInteger(claims.iat)) return refused;
  if (
    claims.m !== input.method ||
    claims.u !== await sha256Hex(input.url) ||
    claims.b !== bytesToHex(await crypto.subtle.digest("SHA-256", input.body))
  ) return refused;
  if (Math.abs(input.nowMs / 1000 - (claims.iat as number)) > MAX_SKEW_SECONDS) return { ok: false, error: "clock" };

  return {
    ok: true,
    signedBy: async (publicKey) => {
      try {
        const key = await crypto.subtle.importKey("raw", decode(publicKey), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
        return await crypto.subtle.verify(
          { name: "ECDSA", hash: "SHA-256" }, key, decode(signature), new TextEncoder().encode(`${header}.${payload}`)
        );
      } catch {
        return false;
      }
    }
  };
};
