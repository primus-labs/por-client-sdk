// Mock ccxt so the test pins which accounts are signed (and for which API)
// without depending on ccxt's signing internals or version.
jest.mock("ccxt", () => {
  class MockBinance {
    static instances: MockBinance[] = [];
    apiKey: string;
    secret: string;
    signCalls: any[][] = [];

    constructor(opts: { apiKey: string; secret: string }) {
      this.apiKey = opts.apiKey;
      this.secret = opts.secret;
      MockBinance.instances.push(this);
    }

    sign(path: string, api: string, method: string, params: any) {
      this.signCalls.push([path, api, method, params]);
      return {
        url: `https://dapi.binance.com/dapi/v1/${path}`,
        method,
        headers: { "X-MBX-APIKEY": this.apiKey },
        body: undefined,
      };
    }
  }
  return { __esModule: true, default: { binance: MockBinance } };
});

import ccxt from "ccxt";
import { Binance } from "../src/datasource/binance.js";
import type { BinanceAccount, BinanceKind } from "../src/config_schema.js";

const MockBinance = (ccxt as any).binance;

function account(kind: BinanceKind[], apiKey: string, extra: Partial<BinanceAccount> = {}): BinanceAccount {
  return {
    kind,
    apiKey,
    apiSecret: `secret-${apiKey}`,
    enabled: true,
    description: "",
    subAccountId: "",
    vaultId: "",
    address: "",
    accountIndex: "",
    poolIndex: "",
    passphrase: "",
    requestFile: "",
    tigerId: "",
    account: "",
    privateKey: "",
    ...extra,
  };
}

function signedKeys(): string[] {
  return MockBinance.instances.map((instance: any) => instance.apiKey);
}

beforeEach(() => {
  MockBinance.instances.length = 0;
});

describe("getCoinFutureAccountBalanceRequests", () => {
  it.each([
    ["no accounts", undefined],
    ["empty account list", []],
    ["USDⓈ-futures only", [account(["usds-futures"], "usds-key")]],
    ["spot only", [account(["spot"], "spot-key")]],
    ["disabled coin-futures account", [account(["coin-futures"], "coin-key", { enabled: false })]],
  ])("returns undefined with %s", (_name, accounts) => {
    const binance = new Binance(accounts as BinanceAccount[] | undefined);
    expect(binance.getCoinFutureAccountBalanceRequests()).toBeUndefined();
    expect(MockBinance.instances).toHaveLength(0);
  });

  it("signs the coin-futures account against the dapi balance endpoint", () => {
    const binance = new Binance([account(["coin-futures"], "coin-key")]);
    const result = binance.getCoinFutureAccountBalanceRequests();

    expect(result?.requests).toHaveLength(1);
    expect(result?.requests[0].url).toBe("https://dapi.binance.com/dapi/v1/balance");
    expect(result?.requests[0].method).toBe("GET");
    expect(result?.requests[0].header).toEqual({ "X-MBX-APIKEY": "coin-key" });
    expect(MockBinance.instances[0].signCalls).toEqual([
      ["balance", "dapiPrivate", "GET", { recvWindow: 60 * 1000 }],
    ]);
    expect(result?.responseResolves).toHaveLength(1);
  });

  it("uses only coin-futures accounts in a mixed config, preserving order", () => {
    const binance = new Binance([
      account(["usds-futures"], "usds-key"),
      account(["coin-futures"], "coin-key-1"),
      account(["spot"], "spot-key"),
      account(["coin-futures", "spot"], "coin-key-2"),
      account(["coin-futures"], "disabled-key", { enabled: false }),
    ]);
    const result = binance.getCoinFutureAccountBalanceRequests();

    expect(signedKeys()).toEqual(["coin-key-1", "coin-key-2"]);
    expect(result?.requests.map((request) => (request.header as Record<string, string>)["X-MBX-APIKEY"]))
      .toEqual(["coin-key-1", "coin-key-2"]);
    expect(result?.responseResolves).toHaveLength(2);
  });

  it("signs an account holding both futures kinds exactly once", () => {
    const binance = new Binance([
      account(["usds-futures", "coin-futures"], "both-key"),
    ]);
    const result = binance.getCoinFutureAccountBalanceRequests();

    expect(signedKeys()).toEqual(["both-key"]);
    expect(result?.requests).toHaveLength(1);
  });

  it("does not duplicate an account with a repeated kind entry", () => {
    const binance = new Binance([
      account(["coin-futures", "coin-futures"], "dup-key"),
    ]);
    expect(binance.getCoinFutureAccountBalanceRequests()?.requests).toHaveLength(1);
    expect(signedKeys()).toEqual(["dup-key"]);
  });

  it("rejects an unsupported verify type when coin-futures accounts exist", () => {
    const binance = new Binance([account(["coin-futures"], "coin-key")]);
    expect(() => binance.getCoinFutureAccountBalanceRequests("NOPE" as any))
      .toThrow("not supported verify type");
  });
});
