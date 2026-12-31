import { computed, ref } from "vue";

export type Account = { id: number; handle: string };

export function accountHandle(account: Account | undefined) {
  return account?.handle ?? "";
}

// accounts = undefined -> loading
// accounts = [] -> loaded but no logged in accounts
export const accounts = ref<Account[] | undefined>();
export const selectedAccount = ref<number | undefined>(
  Number(sessionStorage.getItem("graffiti-account")) || undefined,
);
export const currentAccount = computed(() =>
  accounts.value?.find((account) => account.id === selectedAccount.value),
);
export const isLoggedIn = computed(() =>
  accounts.value === undefined ? undefined : !!currentAccount.value,
);

export function selectAccount(accountId: number) {
  selectedAccount.value = accountId;
  sessionStorage.setItem("graffiti-account", String(accountId));
}

export async function refreshAccounts(accountId?: number) {
  const response = await fetch("/app/webauthn/accounts");
  if (!response.ok) throw new Error(await response.text());
  accounts.value = (await response.json()).accounts;
  if (accountId) {
    // Never fall back to a different account during signup or login.
    if (!accounts.value?.some((account) => account.id === accountId)) {
      throw new Error("Not logged in.");
    }
    selectAccount(accountId);
  } else if (
    !accounts.value?.some((account) => account.id === selectedAccount.value)
  ) {
    if (accounts.value?.length) {
      selectAccount(accounts.value[0].id);
    } else {
      selectedAccount.value = undefined;
      sessionStorage.removeItem("graffiti-account");
    }
  }
}

// Signup and login never act on the account already selected in this tab.
export function postAuth(path: string, data: unknown) {
  return fetchFromSelf(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  }, false);
}

export async function fetchFromSelf(
  path: string,
  options?: RequestInit | undefined,
  withSelectedAccount = true,
) {
  const headers = new Headers(options?.headers);
  if (
    withSelectedAccount &&
    selectedAccount.value &&
    !headers.has("X-Graffiti-Account")
  ) {
    headers.set("X-Graffiti-Account", String(selectedAccount.value));
  }
  const response = await fetch(path, { ...options, headers });
  if (!response.ok) {
    // A wrong password doesn't invalidate any existing account sessions.
    if (response.status === 401 && headers.has("X-Graffiti-Account")) {
      void refreshAccounts().catch(console.error);
    }
    const message = await response.text();
    throw new Error(message);
  } else {
    return await response.json();
  }
}
