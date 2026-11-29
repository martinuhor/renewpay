import { getAddress, isHex, parseAbiItem, type Address, type Hash, type Hex } from "viem";
import { publicClient } from "./account";
import { readPlan, readSubscription, type Renewal, type Subscription } from "./actions";
import { DEPLOY_BLOCK, SUBSCRIPTION_MANAGER } from "./chain";
import { logWindows } from "./logs";

/** One Aevum log window. About seventeen minutes, and the public feed will not walk further. */
export const FEED_LOOKBACK = 1_000n;
const MAX_PLANS = 4;
const MAX_SUBSCRIPTIONS = 8;
const MAX_RENEWALS = 8;

const planCreated = parseAbiItem(
  "event PlanCreated(bytes32 indexed planId, address indexed merchant, uint256 amount, uint256 periodSeconds, uint256 trialSeconds, string metadataURI)",
);
const subscribed = parseAbiItem(
  "event Subscribed(bytes32 indexed subscriptionId, bytes32 indexed planId, address indexed subscriber, address sessionKey, uint256 spendingCapPerPeriod, uint256 expiry, uint256 charged, uint256 paidUntil)",
);
const renewed = parseAbiItem(
  "event SubscriptionRenewed(bytes32 indexed subscriptionId, address indexed subscriber, address indexed merchant, uint256 amount, uint256 paidUntil)",
);

export function feedStartBlock(latest: bigint, deployBlock = DEPLOY_BLOCK, lookback = FEED_LOOKBACK): bigint {
  if (latest <= deployBlock) return deployBlock;
  const start = latest - lookback;
  return start > deployBlock ? start : deployBlock;
}

function planCandidates(planIds: readonly string[]): Hex[] {
  const ids: Hex[] = [];
  for (const value of planIds) {
    if (!isHex(value) || value.length !== 66) continue;
    const id = value.toLowerCase() as Hex;
    if (!ids.includes(id)) ids.push(id);
    if (ids.length >= MAX_PLANS) break;
  }
  return ids;
}

async function ownedPlanIds(merchant: Address, planIds: readonly string[]): Promise<Hex[]> {
  const owned: Hex[] = [];
  for (const id of planCandidates(planIds)) {
    try {
      const plan = await readPlan(id);
      if (getAddress(plan.merchant) === merchant) owned.push(id);
    } catch {
      /* this id is not a plan */
    }
  }
  return owned;
}

export async function recentMerchantActivity(
  merchant: Address,
  planIds: readonly string[] = [],
): Promise<{
  subscriptions: { id: Hex; sub: Subscription }[];
  renewals: Renewal[];
}> {
  const who = getAddress(merchant);
  const latest = await publicClient.getBlockNumber();
  const fromBlock = feedStartBlock(latest);
  const windows = logWindows(fromBlock, latest);
  const window = windows[0];
  if (!window || windows.length !== 1) return { subscriptions: [], renewals: [] };
  let plans = await ownedPlanIds(who, planIds);
  if (plans.length === 0) {
    const created = await publicClient.getLogs({
      address: SUBSCRIPTION_MANAGER,
      event: planCreated,
      args: { merchant: who },
      fromBlock: window.fromBlock,
      toBlock: window.toBlock,
    });
    for (const log of created) {
      const id = log.args.planId;
      if (id && !plans.includes(id)) plans.push(id);
      if (plans.length >= MAX_PLANS) break;
    }
  }
  if (plans.length === 0) return { subscriptions: [], renewals: [] };
  const startedLogs = await Promise.all(
    plans.map((planId) =>
      publicClient.getLogs({
        address: SUBSCRIPTION_MANAGER,
        event: subscribed,
        args: { planId },
        fromBlock: window.fromBlock,
        toBlock: window.toBlock,
      }),
    ),
  );
  const renewedLogs = await publicClient.getLogs({
    address: SUBSCRIPTION_MANAGER,
    event: renewed,
    args: { merchant: who },
    fromBlock: window.fromBlock,
    toBlock: window.toBlock,
  });
  const subscriptionIds: Hex[] = [];
  for (const logs of startedLogs) {
    for (const log of logs) {
      const id = log.args.subscriptionId;
      if (id && !subscriptionIds.includes(id)) subscriptionIds.push(id);
      if (subscriptionIds.length >= MAX_SUBSCRIPTIONS) break;
    }
    if (subscriptionIds.length >= MAX_SUBSCRIPTIONS) break;
  }
  const renewals: Renewal[] = [];
  for (const log of renewedLogs) {
    if (renewals.length >= MAX_RENEWALS) break;
    renewals.push({
      subscriptionId: log.args.subscriptionId as Hex,
      subscriber: log.args.subscriber as Address,
      amount: log.args.amount ?? 0n,
      paidUntil: log.args.paidUntil ?? 0n,
      txHash: log.transactionHash as Hash,
    });
  }
  const rows = await Promise.all(
    subscriptionIds.map(async (id) => {
      try {
        const sub = await readSubscription(id);
        return { id, sub };
      } catch {
        return null;
      }
    }),
  );
  return {
    subscriptions: rows.filter((row): row is { id: Hex; sub: Subscription } => row !== null && getAddress(row.sub.merchant) === who),
    renewals,
  };
}
