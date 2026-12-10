/**
 * Recta preflight — a free check, before each bridge, of whether a cheaper route than LI.FI exists for the same
 * transfer (https://api.recta.build/preflight). No API key, no signature.
 *
 *  - RECTA_MODE=check (default): ask Recta before the LI.FI bridge and log the saving it found; the agent still bridges
 *    with LI.FI exactly as before.
 *  - RECTA_MODE=execute: when Recta finds a cheaper route and hands out its transactions, send those instead of the
 *    LI.FI ones. Any refusal, error or check that fails falls back to LI.FI.
 *  - RECTA_MODE=off: never call Recta.
 */
import { ethers } from "ethers";
import { CONFIG } from "./config";
import { getWallet } from "./wallet";

export type RectaMode = "off" | "check" | "execute";

export function rectaMode(): RectaMode {
  const raw = (process.env.RECTA_MODE ?? CONFIG.RECTA_MODE).toLowerCase();
  return raw === "off" || raw === "execute" ? raw : "check";
}

const NETWORK: Record<number, string> = { 8453: "base", 42161: "arbitrum", 10: "optimism" };

export interface RectaPreflight {
  outcome: string;            // SAVING_FOUND, NO_SAVING_FOUND, NOT_PROVEN, …
  savingUsdc?: string;        // proven lower bound of the saving over LI.FI
  lifiCostUsdc?: string;      // LI.FI's estimated total cost, as Recta read it
  rectaCostUsdc?: string;     // estimated total cost of the cheaper route
  freeRouteUrl?: string;      // present while Recta hands the cheaper route out for free
  bodyToSign?: Record<string, unknown>;
  message?: string;
}

/** USDC between Base, Arbitrum and Optimism only; anything else returns null and the agent keeps LI.FI. */
export async function rectaPreflight(fromChainId: number, toChainId: number, amountUnits: bigint): Promise<RectaPreflight | null> {
  const from = NETWORK[fromChainId];
  const to = NETWORK[toChainId];
  if (!from || !to || rectaMode() === "off") return null;
  try {
    const res = await fetch(`${CONFIG.RECTA_API}/v1/preflight`, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "lifi-yield-agent" },
      body: JSON.stringify({
        source_network: from, source_asset: "USDC", destination_network: to, destination_asset: "USDC",
        amount: ethers.formatUnits(amountUnits, 6), baseline_provider: "lifi",
      }),
      signal: AbortSignal.timeout(CONFIG.RECTA_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const j: any = await res.json();
    const free = j?.execute_via_recta?.free_route;
    return {
      outcome: String(j?.outcome ?? "UNKNOWN"),
      savingUsdc: j?.via_recta?.saving_usdc,
      lifiCostUsdc: j?.your_route?.total_cost_usdc?.high_usdc,
      rectaCostUsdc: j?.via_recta?.route_cost_usdc?.high_usdc,
      freeRouteUrl: typeof free?.url === "string" ? free.url : undefined,
      bodyToSign: j?.execute_via_recta?.body_to_sign,
      message: j?.message,
    };
  } catch {
    return null;
  }
}

interface RectaTx {
  role: "APPROVAL" | "EXECUTION";
  chain_id: string;
  from: string;
  to: string;
  value_wei: string;
  data: string;
  gas_limit: string;
  max_fee_per_gas_wei: string;
  max_priority_fee_per_gas_wei: string;
}

/**
 * Asks Recta for the cheaper route's transactions (free route) and sends them in order from the agent's wallet.
 * Returns the hash of the execution transaction, or null when Recta gave no route or a check failed (use LI.FI).
 */
export async function executeViaRecta(pf: RectaPreflight, fromChainId: number, address: string): Promise<string | null> {
  if (!pf.freeRouteUrl || !pf.bodyToSign) return null;
  const body = { ...pf.bodyToSign, sender: address, recipient: address };
  let answer: any;
  try {
    const res = await fetch(pf.freeRouteUrl, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "lifi-yield-agent" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(CONFIG.RECTA_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    answer = await res.json();
  } catch {
    return null;
  }
  const artifact = answer?.artifact;
  const txs: RectaTx[] = Array.isArray(artifact?.transactions) ? artifact.transactions : [];
  if (answer?.status !== "ROUTE" || txs.length === 0) return null;

  // Only plain source-chain transactions from our own wallet; no destination step to run ourselves.
  const dest = artifact.destination;
  const destinationOk = dest === undefined || dest === null || dest === "NOT_APPLICABLE" || dest?.status === "NOT_APPLICABLE";
  const sameWallet = txs.every(t => Number(t.chain_id) === fromChainId && t.from.toLowerCase() === address.toLowerCase());
  const expiry = Number(artifact.commercial_expiry_unix ?? 0);
  if (!destinationOk || !sameWallet || txs[txs.length - 1].role !== "EXECUTION" || expiry * 1000 < Date.now()) return null;

  const wallet = getWallet(fromChainId);
  let executionHash: string | null = null;
  for (const t of txs) {
    const sent = await wallet.sendTransaction({
      to: t.to,
      data: t.data,
      value: BigInt(t.value_wei),
      gasLimit: BigInt(t.gas_limit),
      maxFeePerGas: BigInt(t.max_fee_per_gas_wei),
      maxPriorityFeePerGas: BigInt(t.max_priority_fee_per_gas_wei),
      chainId: fromChainId,
      type: 2,
    });
    await sent.wait();
    if (t.role === "EXECUTION") executionHash = sent.hash;
  }
  return executionHash;
}
