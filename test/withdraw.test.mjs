// node --import tsx --test test/withdraw.test.mjs
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { PrimusNetwork, TokenSymbol } from "@primuslabs/network-core-sdk";
import { PoRClient } from "../src/client/por_client.ts";
import { DataServiceClient } from "../src/client/data_service_client.ts";

function setup(t, subscriptionType = "PLAN_SELF_PAID") {
  t.mock.method(console, "log", () => {});
  const wallet = new ethers.Wallet(ethers.utils.randomBytes(32));
  const makeClient = (signer = wallet) => new PoRClient({
    identity: { projectId: "demo", userToken: "test" },
    services: { data: {}, zkvm: {} },
    blockchain: { network: "base", signer: { privateKey: signer.privateKey } },
  });
  t.mock.method(DataServiceClient.prototype, "checkPayment", async () => ({ subscriptionType }));
  t.mock.method(ethers.providers.JsonRpcProvider.prototype, "detectNetwork", async () => ({ chainId: 8453 }));
  const getNetwork = t.mock.method(ethers.providers.JsonRpcProvider.prototype, "getNetwork", async () => ({ chainId: 8453 }));
  const init = t.mock.method(PrimusNetwork.prototype, "init", async () => true);
  const withdraw = t.mock.method(PrimusNetwork.prototype, "withdrawBalance", async () => []);
  return { client: makeClient(), makeClient, wallet, init, withdraw, getNetwork };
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

test("a delayed receipt releases startup but keeps the signer busy until confirmation", async (t) => {
  const { client, makeClient, withdraw } = setup(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const receipt = Promise.withResolvers();
  withdraw.mock.mockImplementationOnce(() => receipt.promise);
  const submit = t.mock.method(PrimusNetwork.prototype, "submitTask", async () => ({}));
  const alert = t.mock.method(DataServiceClient.prototype, "alertTrigger", async () => {});
  const next = makeClient();
  let result;
  const startup = client.tryWithdrawBalance().then(value => { result = value; });
  await flush();
  assert.equal(withdraw.mock.callCount(), 1);
  t.mock.timers.tick(119_999);
  await flush();
  assert.equal(result, undefined);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(result, false);
  await startup;

  // Unitas and XAUT create a new client on every tick.
  assert.equal(await next.tryWithdrawBalance(), false);
  await assert.rejects(next.run({ spot: () => ({}) }), { code: "71015" });
  assert.equal(alert.mock.callCount(), 0);
  assert.equal(submit.mock.callCount(), 0);
  assert.equal(withdraw.mock.callCount(), 1);

  receipt.resolve([]);
  await flush();
  assert.equal(withdraw.mock.callCount(), 1);
  assert.equal(await next.tryWithdrawBalance(), true);
  assert.equal(withdraw.mock.callCount(), 2);
});

test("a late rejection is handled and releases the signer without retrying", async (t) => {
  const { client, withdraw } = setup(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const receipt = Promise.withResolvers();
  withdraw.mock.mockImplementationOnce(() => receipt.promise);
  let result;
  const pending = client.tryWithdrawBalance().then(value => { result = value; });
  await flush();
  t.mock.timers.tick(120_000);
  await flush();
  assert.equal(result, false);
  receipt.reject(new Error("receipt lookup failed"));
  await pending;
  await flush();
  assert.equal(withdraw.mock.callCount(), 1);
  assert.equal(await client.tryWithdrawBalance(), true);
});

test("other signers and networks remain independent during withdrawal", async (t) => {
  const { client, makeClient, withdraw, getNetwork } = setup(t);
  const receipt = Promise.withResolvers();
  withdraw.mock.mockImplementationOnce(() => receipt.promise);
  const pending = client.tryWithdrawBalance();
  try {
    await flush();
    assert.equal(await makeClient().tryWithdrawBalance(), false);
    const other = new ethers.Wallet(ethers.utils.randomBytes(32));
    assert.equal(await makeClient(other).tryWithdrawBalance(), true);
    getNetwork.mock.mockImplementation(async () => ({ chainId: 56 }));
    assert.equal(await makeClient().tryWithdrawBalance(), true);
    assert.equal(withdraw.mock.callCount(), 3);
  } finally {
    receipt.resolve([]);
    await pending;
  }
});

test("withdrawal cannot interrupt a self-paid task submission", async (t) => {
  const { client, makeClient, withdraw } = setup(t);
  const task = Promise.withResolvers();
  const submit = t.mock.method(PrimusNetwork.prototype, "submitTask", () => task.promise);
  const zk = client.zktlsClient;
  t.mock.method(zk, "_attestWithRetry", async () => { throw new Error("stop after submission"); });
  const run = assert.rejects(zk.doZkTLS({ spot: () => ({}) }), { code: "71099" });
  try {
    await flush();
    assert.equal(submit.mock.callCount(), 1);
    assert.equal(await makeClient().tryWithdrawBalance(), false);
    assert.equal(withdraw.mock.callCount(), 0);
  } finally {
    task.resolve({});
    await run;
  }
  assert.equal(await client.tryWithdrawBalance(), true);
});
