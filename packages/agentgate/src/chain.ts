import { BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError, type PublicClient } from "viem";

/** The chain/RPC could not be consulted. Callers must fail closed (503), never treat as "no". */
export class UpstreamError extends Error {
  override name = "UpstreamError";
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
  }
}

/** True when a read call failed because the contract *reverted* (a definitive on-chain "no"). */
export function isRevert(err: unknown): boolean {
  if (!(err instanceof BaseError)) return false;
  return (
    err.walk((e) => e instanceof ContractFunctionRevertedError || e instanceof ContractFunctionZeroDataError) !== null
  );
}

/** Run a read, mapping reverts to `onRevert` and any other failure to {@link UpstreamError}. */
export async function readOr<T>(what: string, run: () => Promise<T>, onRevert: T): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (isRevert(err)) return onRevert;
    throw new UpstreamError(`${what} failed: ${(err as Error).message.split("\n")[0]}`, { cause: err });
  }
}

export type Client = PublicClient;
