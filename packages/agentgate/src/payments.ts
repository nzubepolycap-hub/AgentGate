import {
  getAddress,
  isAddressEqual,
  parseAbi,
  type Account,
  type Address,
  type Chain,
  type PublicClient,
  type Transport,
  type WalletClient,
} from "viem";
import {
  X402_VERSION,
  eip3009TypedData,
  type PaymentPayload,
  type PaymentRequirements,
  type SettleResponse,
  type VerifyResponse,
} from "./protocol.js";

/** What a provider charges in: the token, the recipient and the network. */
export interface PaymentConfig {
  chainId: number;
  /** ERC-20 with EIP-3009 `transferWithAuthorization` (x402 `exact`). */
  asset: Address;
  /** EIP-712 domain of the token (e.g. "USD Coin" / "2"). */
  tokenName: string;
  tokenVersion: string;
  payTo: Address;
  maxTimeoutSeconds?: number;
  facilitator: Facilitator;
}

export interface Facilitator {
  verify(payload: PaymentPayload, requirements: PaymentRequirements): Promise<VerifyResponse>;
  settle(payload: PaymentPayload, requirements: PaymentRequirements): Promise<SettleResponse>;
}

export function buildRequirements(cfg: PaymentConfig, amountAtomic: bigint): PaymentRequirements {
  return {
    scheme: "exact",
    network: `eip155:${cfg.chainId}`,
    amount: amountAtomic.toString(),
    asset: getAddress(cfg.asset),
    payTo: getAddress(cfg.payTo),
    maxTimeoutSeconds: cfg.maxTimeoutSeconds ?? 60,
    extra: { name: cfg.tokenName, version: cfg.tokenVersion, assetTransferMethod: "eip3009" },
  };
}

const tokenAbi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function authorizationState(address authorizer, bytes32 nonce) view returns (bool)",
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes signature)",
]);

const invalid = (invalidReason: string, invalidMessage?: string, payer?: string): VerifyResponse => ({
  isValid: false,
  invalidReason,
  ...(invalidMessage ? { invalidMessage } : {}),
  ...(payer ? { payer } : {}),
});

/** Cheap structural checks first so malformed input never reaches an RPC call. */
function validateShape(p: PaymentPayload): string | null {
  const a = p?.payload?.authorization;
  if (!a || typeof p.payload.signature !== "string" || !p.accepted) return "invalid_payload";
  if (!/^0x[0-9a-fA-F]{40}$/.test(a.from) || !/^0x[0-9a-fA-F]{40}$/.test(a.to)) return "invalid_payload";
  if (!/^0x[0-9a-fA-F]{64}$/.test(a.nonce)) return "invalid_payload";
  for (const k of ["value", "validAfter", "validBefore"] as const) {
    if (typeof a[k] !== "string" || !/^\d{1,30}$/.test(a[k])) return "invalid_payload";
  }
  if (!/^0x[0-9a-fA-F]+$/.test(p.payload.signature) || p.payload.signature.length > 1000) return "invalid_payload";
  return null;
}

export interface LocalFacilitatorOptions {
  publicClient: PublicClient;
  /** Needed for `settle`. Omit for verify-only deployments. */
  walletClient?: WalletClient<Transport, Chain, Account>;
  /** Seconds of safety margin before `validBefore` (default 6). */
  expiryBufferSeconds?: number;
  now?: () => number;
}

/**
 * In-process facilitator for the `exact`/EIP-3009 scheme: verifies off-chain, settles by
 * submitting `transferWithAuthorization` from a relayer key. Fine for demos and self-hosted
 * providers; for production prefer a hosted facilitator via {@link HttpFacilitator}.
 */
export class LocalFacilitator implements Facilitator {
  constructor(private readonly o: LocalFacilitatorOptions) {}

  async verify(payload: PaymentPayload, req: PaymentRequirements): Promise<VerifyResponse> {
    const shape = validateShape(payload);
    if (shape) return invalid(shape);
    if (payload.x402Version !== X402_VERSION) return invalid("unsupported_version");

    const auth = payload.payload.authorization;
    const payer = getAddress(auth.from);
    const acc = payload.accepted;

    // The client must pay exactly what *we* asked for, not what it chose to echo back.
    if (acc.scheme !== "exact" || req.scheme !== "exact") return invalid("unsupported_scheme", undefined, payer);
    if (acc.network !== req.network) return invalid("invalid_network", undefined, payer);
    if (!isAddressEqual(acc.asset as Address, req.asset as Address)) return invalid("invalid_asset", undefined, payer);
    if (!isAddressEqual(auth.to as Address, req.payTo as Address)) return invalid("invalid_recipient", undefined, payer);
    if (BigInt(auth.value) !== BigInt(req.amount)) return invalid("invalid_amount", `expected ${req.amount}`, payer);

    const now = BigInt((this.o.now ?? (() => Math.floor(Date.now() / 1000)))());
    const buffer = BigInt(this.o.expiryBufferSeconds ?? 6);
    if (BigInt(auth.validAfter) > now) return invalid("authorization_not_yet_valid", undefined, payer);
    if (BigInt(auth.validBefore) <= now + buffer) return invalid("authorization_expired", undefined, payer);

    let typed;
    try {
      typed = eip3009TypedData(auth, req);
    } catch {
      return invalid("invalid_network", undefined, payer);
    }
    const sigOk = await this.o.publicClient
      .verifyTypedData({ address: payer, ...typed, signature: payload.payload.signature })
      .catch(() => false);
    if (!sigOk) return invalid("invalid_signature", undefined, payer);

    const asset = getAddress(req.asset);
    const [balance, used] = await Promise.all([
      this.o.publicClient.readContract({ address: asset, abi: tokenAbi, functionName: "balanceOf", args: [payer] }),
      this.o.publicClient.readContract({
        address: asset,
        abi: tokenAbi,
        functionName: "authorizationState",
        args: [payer, auth.nonce],
      }),
    ]);
    if (used) return invalid("nonce_already_used", undefined, payer);
    if (balance < BigInt(auth.value)) return invalid("insufficient_funds", undefined, payer);

    return { isValid: true, payer };
  }

  async settle(payload: PaymentPayload, req: PaymentRequirements): Promise<SettleResponse> {
    const fail = (errorReason: string, payer?: string, errorMessage?: string): SettleResponse => ({
      success: false,
      errorReason,
      ...(errorMessage ? { errorMessage } : {}),
      ...(payer ? { payer } : {}),
      transaction: "",
      network: req.network,
    });

    const wallet = this.o.walletClient;
    if (!wallet) return fail("settlement_unavailable", undefined, "no relayer wallet configured");

    const v = await this.verify(payload, req);
    if (!v.isValid) return fail(v.invalidReason ?? "invalid_payment", v.payer);

    const a = payload.payload.authorization;
    try {
      const hash = await wallet.writeContract({
        address: getAddress(req.asset),
        abi: tokenAbi,
        functionName: "transferWithAuthorization",
        args: [
          getAddress(a.from),
          getAddress(a.to),
          BigInt(a.value),
          BigInt(a.validAfter),
          BigInt(a.validBefore),
          a.nonce,
          payload.payload.signature,
        ],
      });
      const receipt = await this.o.publicClient.waitForTransactionReceipt({ hash, timeout: 60_000 });
      if (receipt.status !== "success") return fail("transaction_failed", v.payer);
      return { success: true, transaction: hash, network: req.network, payer: v.payer ?? getAddress(a.from), amount: req.amount };
    } catch (err) {
      return fail("settlement_error", v.payer, (err as Error).message.split("\n")[0]);
    }
  }
}

export interface HttpFacilitatorOptions {
  url: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/** Talks to any x402-spec facilitator over `POST {url}/verify` and `POST {url}/settle`. */
export class HttpFacilitator implements Facilitator {
  constructor(private readonly o: HttpFacilitatorOptions) {}

  private async call<T>(path: "verify" | "settle", body: unknown): Promise<T> {
    const res = await (this.o.fetch ?? fetch)(`${this.o.url.replace(/\/+$/, "")}/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...this.o.headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.o.timeoutMs ?? 15_000),
    });
    if (!res.ok && res.status >= 500) throw new Error(`facilitator ${path} failed: HTTP ${res.status}`);
    return (await res.json()) as T;
  }

  verify(payload: PaymentPayload, req: PaymentRequirements): Promise<VerifyResponse> {
    return this.call("verify", { x402Version: X402_VERSION, paymentPayload: payload, paymentRequirements: req });
  }

  settle(payload: PaymentPayload, req: PaymentRequirements): Promise<SettleResponse> {
    return this.call("settle", { x402Version: X402_VERSION, paymentPayload: payload, paymentRequirements: req });
  }
}
