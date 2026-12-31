import { ClientError } from "../error.js";

const WITHDRAWAL_TIMEOUT_MS = 120_000;
export const WITHDRAWAL_PENDING = "71015";

// Scheduled jobs can create a new client each time. Coordinate within this
// module by chain ID and public address across all client instances.
const pendingWithdrawals = new Set<string>();
const activeSubmissions = new Map<string, number>();

export async function submitSelfPaid<T>(signer: string, submit: () => Promise<T>): Promise<T> {
  if (pendingWithdrawals.has(signer)) {
    throw new ClientError(WITHDRAWAL_PENDING, "Withdrawal still pending for this signer on this chain.");
  }

  activeSubmissions.set(signer, (activeSubmissions.get(signer) ?? 0) + 1);
  try {
    return await submit();
  } finally {
    const remaining = activeSubmissions.get(signer)! - 1;
    if (remaining === 0) activeSubmissions.delete(signer);
    else activeSubmissions.set(signer, remaining);
  }
}

export async function tryWithdrawSelfPaid(signer: string, withdraw: () => Promise<unknown>): Promise<boolean> {
  if (pendingWithdrawals.has(signer) || activeSubmissions.has(signer)) {
    console.warn("Skipping withdrawal while this signer has an operation in progress.");
    return false;
  }

  pendingWithdrawals.add(signer);
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<false>(resolve => {
    timer = setTimeout(() => {
      timedOut = true;
      console.warn(`Withdrawal still pending after ${WITHDRAWAL_TIMEOUT_MS}ms. No automatic retry.`);
      resolve(false);
    }, WITHDRAWAL_TIMEOUT_MS);
  });

  // Timing out only releases the caller. Keep observing the original promise
  // and release the signer only when that operation actually settles.
  const attempt = async () => {
    try {
      await withdraw();
      if (timedOut) console.log("Pending withdrawal completed.");
      return true;
    } catch {
      console.warn("Withdrawal did not confirm. Check its status before retrying.");
      return false;
    } finally {
      clearTimeout(timer);
      pendingWithdrawals.delete(signer);
    }
  };

  return Promise.race([attempt(), deadline]);
}
