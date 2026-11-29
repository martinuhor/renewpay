import { getAddress, isHex, recoverMessageAddress, type Address, type Hex } from "viem";
import { AEVUM_CHAIN_ID } from "./chain";

const MAX_AHEAD_SECONDS = 15 * 60;
const MAX_BEHIND_SECONDS = 30;

/** The signature names this site and Aevum, so a grant from another page or chain does not replay here. */
export function feedMessage(merchant: Address, expires: number, origin: string): string {
  const site = new URL(origin).origin;
  if (site === "null") throw new Error("The feed signature needs the site address.");
  return `RenewPay signed feed\n${getAddress(merchant)}\n${expires}\n${site}\n${AEVUM_CHAIN_ID}`;
}

export function feedHeader(expires: number, signature: Hex): string {
  return `${expires}.${signature}`;
}

/** The merchant wallet must have signed this request. A bad header never reaches the chain. */
export async function merchantSignedFeed(merchant: Address, header: string, origin: string): Promise<boolean> {
  const split = header.indexOf(".");
  if (split <= 0) return false;
  const expires = Number(header.slice(0, split));
  const signature = header.slice(split + 1);
  if (!Number.isInteger(expires) || !isHex(signature) || signature.length < 132) return false;
  const now = Math.floor(Date.now() / 1000);
  if (expires < now - MAX_BEHIND_SECONDS || expires > now + MAX_AHEAD_SECONDS) return false;
  try {
    const signer = await recoverMessageAddress({ message: feedMessage(merchant, expires, origin), signature });
    return getAddress(signer) === getAddress(merchant);
  } catch {
    return false;
  }
}
