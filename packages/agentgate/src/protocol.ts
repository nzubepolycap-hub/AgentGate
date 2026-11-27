/**
 * Wire protocol shared by the gateway (server) and the client SDK.
 * Deliberately free of server-only dependencies so agents can import it cheaply.
 *
 * Two layers:
 *  1. AgentGate identity: a SIWE-style challenge/response proving control of an address
 *     that holds an Agent ID. Headers prefixed `agentgate-`.
 *  2. x402 v2 payments (https://github.com/x402-foundation/x402): `payment-required`,
 *     `payment-signature`, `payment-response`, `exact` scheme settled with EIP-3009.
 */
import { getAddress } from "viem";

export const PROTOCOL_VERSION = 1;
export const X402_VERSION = 2;

export const HEADERS = {
  /** Server -> client (401): base64 JSON {@link Challenge}. */
  challenge: "agentgate-challenge",
  /** Client -> server: base64 JSON {@link AuthPayload}. */
  auth: "agentgate-auth",
  /** Server -> client after successful auth; client -> server on later calls. */
  session: "agentgate-session",
  /** Server -> client: resolved tier name (informational). */
  tier: "agentgate-tier",
  paymentRequired: "payment-required",
  paymentSignature: "payment-signature",
  paymentResponse: "payment-response",
} as const;

// ---------------------------------------------------------------------------
// Header (de)serialisation
// ---------------------------------------------------------------------------

/** Standard base64 of UTF-8 JSON (x402 uses standard, not url-safe, base64). */
export function encodeHeader(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** Returns `null` (never throws) on malformed input so callers can reply 400/401 cleanly. */
export function decodeHeader<T>(raw: string | null | undefined, maxBytes = 16_384): T | null {
  if (!raw || raw.length > maxBytes) return null;
  try {
    const bin = atob(raw.trim());
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Identity challenge
// ---------------------------------------------------------------------------

export interface Challenge {
  version: number;
  /** Opaque HMAC-signed token; returned verbatim by the client. */
  token: string;
  nonce: string;
  domain: string;
  chainId: number;
  issuedAt: string;
  expiresAt: string;
}

export interface AuthPayload {
  address: string;
  /** Token id in the Agent ID (ERC-721) collection, as a decimal string. Optional. */
  agentId?: string;
  token: string;
  signature: `0x${string}`;
}

export interface AuthMessageFields {
  domain: string;
  address: string;
  agentId?: string | null;
  chainId: number;
  nonce: string;
  issuedAt: string;
  expiresAt: string;
}

/**
 * The exact text the agent signs (EIP-191 personal_sign). Both sides MUST build it with this
 * function; the server rebuilds it from the signed token, never from client-supplied fields.
 */
export function buildAuthMessage(f: AuthMessageFields): string {
  return [
    "AgentGate authentication request",
    `Domain: ${f.domain}`,
    `Address: ${getAddress(f.address)}`,
    `Agent ID: ${f.agentId ?? "none"}`,
    `Chain ID: ${f.chainId}`,
    `Nonce: ${f.nonce}`,
    `Issued At: ${f.issuedAt}`,
    `Expiration Time: ${f.expiresAt}`,
  ].join("\n");
}

export const AGENT_ID_PATTERN = /^[0-9]{1,78}$/;

// ---------------------------------------------------------------------------
// x402 v2 types (subset used by the `exact` EVM scheme)
// ---------------------------------------------------------------------------

export interface ResourceInfo {
  url: string;
  description?: string;
  mimeType?: string;
}

export interface PaymentRequirements {
  scheme: "exact";
  /** CAIP-2, e.g. `eip155:97` (BSC testnet) / `eip155:56` (BSC mainnet). */
  network: string;
  /** Atomic units of `asset`. */
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  /** EIP-712 domain `name`/`version` of the token, required for EIP-3009 signing. */
  extra: { name: string; version: string; assetTransferMethod?: "eip3009" } & Record<string, unknown>;
}

export interface PaymentRequired {
  x402Version: number;
  error?: string;
  resource: ResourceInfo;
  accepts: PaymentRequirements[];
}

export interface Eip3009Authorization {
  from: string;
  to: string;
  value: string;
  validAfter: string;
  validBefore: string;
  nonce: `0x${string}`;
}

export interface PaymentPayload {
  x402Version: number;
  resource?: ResourceInfo;
  accepted: PaymentRequirements;
  payload: { signature: `0x${string}`; authorization: Eip3009Authorization };
}

export interface VerifyResponse {
  isValid: boolean;
  invalidReason?: string;
  invalidMessage?: string;
  payer?: string;
}

export interface SettleResponse {
  success: boolean;
  errorReason?: string;
  errorMessage?: string;
  payer?: string;
  transaction: string;
  network: string;
  amount?: string;
}

export const caip2 = (chainId: number): string => `eip155:${chainId}`;

export function parseCaip2(network: string): number | null {
  const m = /^eip155:([0-9]+)$/.exec(network);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export const EIP3009_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

/** Typed data to sign (client) / recover against (facilitator) for an EIP-3009 authorization. */
export function eip3009TypedData(auth: Eip3009Authorization, req: PaymentRequirements) {
  const chainId = parseCaip2(req.network);
  if (chainId === null) throw new Error(`unsupported network ${req.network}`);
  return {
    domain: {
      name: req.extra.name,
      version: req.extra.version,
      chainId,
      verifyingContract: getAddress(req.asset),
    },
    types: EIP3009_TYPES,
    primaryType: "TransferWithAuthorization" as const,
    message: {
      from: getAddress(auth.from),
      to: getAddress(auth.to),
      value: BigInt(auth.value),
      validAfter: BigInt(auth.validAfter),
      validBefore: BigInt(auth.validBefore),
      nonce: auth.nonce,
    },
  };
}
