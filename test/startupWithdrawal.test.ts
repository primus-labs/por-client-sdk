import { PoRClient } from "../src/client/por_client.js";
import type { AppConfig } from "../src/config_schema.js";
import { TokenSymbol } from "@primuslabs/network-core-sdk/dist/types";

const mockPayment = jest.fn();
const mockNetwork = {
  init: jest.fn(),
  submitTask: jest.fn(),
  withdrawBalance: jest.fn(),
  attest: jest.fn(),
  verifyAndPollTaskResult: jest.fn(),
  getAllJsonResponse: jest.fn(),
};

jest.mock("uuid", () => ({ v4: () => "request" }));
jest.mock("../src/client/data_service_client.js", () => ({
  DataServiceClient: class { checkPayment = mockPayment; },
}));
jest.mock("@primuslabs/network-core-sdk", () => ({
  PrimusNetwork: jest.fn(() => mockNetwork),
}));
jest.mock("ethers", () => ({
  ethers: {
    providers: { JsonRpcProvider: class { async getNetwork() { return { chainId: 8453 }; } } },
    Wallet: class { address = "mock-signer"; },
  },
}));

function createClient(privateKey = "mock") {
  return new PoRClient({
    identity: { userToken: "mock", projectId: "unitas" },
    services: { data: { url: "https://example.invalid" }, zkvm: {} },
    blockchain: { network: "base", signer: { privateKey } },
  } as AppConfig);
}

beforeEach(() => {
  for (const fn of Object.values(mockNetwork)) fn.mockReset();
  mockPayment.mockResolvedValue({ subscriptionType: "PLAN_SELF_PAID" });
  mockNetwork.withdrawBalance.mockImplementation(async () => {
    if (!mockNetwork.init.mock.calls.length) throw new Error("Task contract unavailable");
    return [];
  });
});

test("a fresh self-paid client initializes before withdrawing without submitting a task", async () => {
  await expect(createClient().tryWithdrawBalance()).resolves.toBe(true);
  expect(mockNetwork.init).toHaveBeenCalledTimes(1);
  expect(mockNetwork.init.mock.calls[0][0].address).toBe("mock-signer");
  expect(mockNetwork.init.mock.calls[0][1]).toBe(8453);
  expect(mockNetwork.withdrawBalance).toHaveBeenCalledWith(TokenSymbol.ETH, 100);
  expect(mockNetwork.submitTask).not.toHaveBeenCalled();
});

test("subscriptions skip network initialization and withdrawal", async () => {
  mockPayment.mockResolvedValue({ subscriptionType: "SUBSCRIPTION" });
  await expect(createClient().tryWithdrawBalance()).resolves.toBe(true);
  expect(mockNetwork.init).not.toHaveBeenCalled();
  expect(mockNetwork.withdrawBalance).not.toHaveBeenCalled();
});

test("failed initialization prevents withdrawal and can be retried explicitly", async () => {
  mockNetwork.init.mockRejectedValueOnce(new Error("offline"));
  const client = createClient();
  await expect(client.tryWithdrawBalance()).resolves.toBe(false);
  expect(mockNetwork.withdrawBalance).not.toHaveBeenCalled();
  await expect(client.tryWithdrawBalance(7)).resolves.toBe(true);
  expect(mockNetwork.init).toHaveBeenCalledTimes(2);
  expect(mockNetwork.withdrawBalance).toHaveBeenCalledWith(TokenSymbol.ETH, 7);
});

test("a rejected withdrawal returns false without automatic retries", async () => {
  mockNetwork.withdrawBalance.mockRejectedValueOnce(new Error("unavailable"));
  await expect(createClient().tryWithdrawBalance()).resolves.toBe(false);
  expect(mockNetwork.withdrawBalance).toHaveBeenCalledTimes(1);
});

test("withdrawal after a task reuses its initialized client", async () => {
  const client = createClient();
  mockNetwork.submitTask.mockResolvedValue({ taskId: "task" });
  mockNetwork.attest.mockResolvedValue([{ taskId: "task" }]);
  mockNetwork.getAllJsonResponse.mockReturnValue(["{}"]);
  await client.run({
    sample: () => ({ verifyType: "HASH_COMPARISON", requests: [], responseResolves: [] }),
  }, { saveAtt: false, runZkvm: false });
  await expect(client.tryWithdrawBalance()).resolves.toBe(true);
  expect(mockNetwork.init).toHaveBeenCalledTimes(1);
  expect(mockNetwork.withdrawBalance).toHaveBeenCalledTimes(1);
});

test("a disabled project never initializes or requests a withdrawal", async () => {
  mockPayment.mockResolvedValue({ subscriptionType: "PLAN_SELF_PAID", disableOffchain: true });
  await expect(createClient().tryWithdrawBalance()).rejects.toMatchObject({ code: "71009" });
  expect(mockNetwork.init).not.toHaveBeenCalled();
  expect(mockNetwork.withdrawBalance).not.toHaveBeenCalled();
});

test("subsequent withdrawals reuse initialization and preserve the supplied limit", async () => {
  const client = createClient();
  await expect(client.tryWithdrawBalance(3)).resolves.toBe(true);
  await expect(client.tryWithdrawBalance(9)).resolves.toBe(true);
  expect(mockNetwork.init).toHaveBeenCalledTimes(1);
  expect(mockNetwork.withdrawBalance.mock.calls).toEqual([[TokenSymbol.ETH, 3], [TokenSymbol.ETH, 9]]);
});

test("a missing signer cannot leave a cached self-paid plan on retry", async () => {
  const client = createClient("");
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(client.tryWithdrawBalance()).rejects.toMatchObject({ code: "71008" });
  }
  expect(mockNetwork.init).not.toHaveBeenCalled();
  expect(mockNetwork.withdrawBalance).not.toHaveBeenCalled();
});
