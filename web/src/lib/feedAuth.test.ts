import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { feedHeader, feedMessage, merchantSignedFeed } from "./feedAuth";
import { takeScanSlot } from "./feedLimit";
import { logWindows, MAX_LOG_SPAN } from "./logs";
import { feedStartBlock, FEED_LOOKBACK } from "./recentFeed";

const origin = "https://renewpay-checkout.apps.grok.bot";

describe("merchant feed auth", () => {
  it("accepts a fresh signature from the merchant and rejects a swapped expiry", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const expires = Math.floor(Date.now() / 1000) + 600;
    const signature = await account.signMessage({ message: feedMessage(account.address, expires, `${origin}/feed`) });
    const header = feedHeader(expires, signature);
    assert.match(feedMessage(account.address, expires, origin), new RegExp(`${origin}\\n44005$`));
    assert.equal(await merchantSignedFeed(account.address, header, origin), true);
    assert.equal(await merchantSignedFeed(account.address, header, "https://evil.example"), false);
    assert.equal(await merchantSignedFeed(account.address, `${expires + 1}.${signature}`, origin), false);
    assert.equal(await merchantSignedFeed(account.address, "", origin), false);
    const old = await account.signMessage({
      message: `RenewPay signed feed\n${account.address}\n${expires}`,
    });
    assert.equal(await merchantSignedFeed(account.address, feedHeader(expires, old), origin), false);
  });

  it("keeps the public feed inside a short lookback", () => {
    const deploy = 3_407_013n;
    const latest = deploy + 200_000n;
    const start = feedStartBlock(latest, deploy);
    assert.equal(start, latest - FEED_LOOKBACK);
    assert.ok(FEED_LOOKBACK <= MAX_LOG_SPAN);
    assert.equal(logWindows(start, latest).length, 1);
    assert.equal(feedStartBlock(deploy + 100n, deploy), deploy);
  });

  it("stops a burst of new feed scans", () => {
    let stamps: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      const next = takeScanSlot(stamps, 1_000);
      assert.equal(next.ok, true);
      stamps = next.stamps;
    }
    assert.equal(takeScanSlot(stamps, 1_000).ok, false);
    assert.equal(takeScanSlot(stamps, 61_000).ok, true);
  });
});
