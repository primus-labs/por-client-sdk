// node --import tsx --test test/withdraw.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { PrimusNetwork, TokenSymbol } from "@primuslabs/network-core-sdk";
import { PoRClient } from "../src/client/por_client.ts";
import { DataServiceClient } from "../src/client/data_service_client.ts";

function setup(t, subscriptionType = "PLAN_SELF_PAID") {
  const wallet = new ethers.Wallet(ethers.utils.randomBytes(32));
  const client = new PoRClient({
    identity: { projectId: "demo", userToken: "test" },
    services: { data: {}, zkvm: {} },
    blockchain: { network: "base", signer: { privateKey: wallet.privateKey } },
  });
  t.mock.method(DataServiceClient.prototype, "checkPayment", async () => ({ subscriptionType }));
  t.mock.method(ethers.providers.JsonRpcProvider.prototype, "getNetwork", async () => ({ chainId: 8453 }));
  const init = t.mock.method(PrimusNetwork.prototype, "init", async () => true);
  const withdraw = t.mock.method(PrimusNetwork.prototype, "withdrawBalance", async () => []);
  return { client, wallet, init, withdraw };
}

test("startup initializes the signer once before withdrawal", async (t) => {
  const { client, wallet, init, withdraw } = setup(t);
  assert.equal(await client.tryWithdrawBalance(), true);
  assert.equal(await client.tryWithdrawBalance(7), true);
  assert.equal(init.mock.callCount(), 1);
  const [signer, chainId] = init.mock.calls[0].arguments;
  assert.equal(signer.address, wallet.address);
  assert.equal(chainId, 8453);
  assert.deepEqual(withdraw.mock.calls.map(c => c.arguments), [[TokenSymbol.ETH, 100], [TokenSymbol.ETH, 7]]);
});

test("subscription skips initialization and withdrawal", async (t) => {
  const { client, init, withdraw } = setup(t, "PLAN_SUBSCRIPTION");
  assert.equal(await client.tryWithdrawBalance(), true);
  assert.equal(init.mock.callCount(), 0);
  assert.equal(withdraw.mock.callCount(), 0);
});

test("failed initialization blocks withdrawal and can be retried", async (t) => {
  const { client, init, withdraw } = setup(t);
  init.mock.mockImplementationOnce(async () => { throw new Error("offline"); });
  assert.equal(await client.tryWithdrawBalance(), false);
  assert.equal(withdraw.mock.callCount(), 0);
  assert.equal(await client.tryWithdrawBalance(), true);
  assert.equal(init.mock.callCount(), 2);
  assert.equal(withdraw.mock.callCount(), 1);
});

test("withdrawal reuses the network initialized for a zkTLS task", async (t) => {
  const { client, wallet, init, withdraw } = setup(t);
  const zk = client.zktlsClient;
  const submit = t.mock.method(zk, "_submitZkTLSTaskWithRetry", async () => { throw new Error("stop before submission"); });
  await assert.rejects(zk.doZkTLS({ spot: () => ({}) }, { projectName: "demo" }));
  assert.equal(submit.mock.calls[0].arguments[1].address, wallet.address);
  assert.equal(await client.tryWithdrawBalance(), true);
  assert.equal(init.mock.callCount(), 1);
  assert.equal(init.mock.calls[0].arguments[3], "demo");
  assert.equal(withdraw.mock.callCount(), 1);
});
