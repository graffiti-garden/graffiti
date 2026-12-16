import type {
  GraffitiLoginEvent,
  GraffitiLogoutEvent,
  GraffitiSession,
} from "@graffiti-garden/api";
import { afterAll, beforeAll } from "vitest";
import {
  AccountProviders,
  AuthorizationIssuers,
  DecentralizedIdentifiers,
  Inboxes,
  StorageBuckets,
} from "../../1-services/src/index.js";
import {
  DecentralizedTestEnvironment,
  decentralizedSharedInbox,
  decentralizedTestUsers,
} from "../../1-services/src/common/custom-cloudflare/tests/environment.js";
import { GraffitiDecentralized } from "../../index.js";
import { Handles } from "../src/accounts/handles.js";
import { Sessions } from "../src/accounts/sessions/index.js";

export function createGraffiti() {
  return new GraffitiDecentralized({
    defaultInboxEndpoints: [decentralizedSharedInbox],
  });
}

export function useProtocolTestEnvironment() {
  const environment = new DecentralizedTestEnvironment();
  const handles = decentralizedTestUsers.map((user) => user.handle);
  const sessions: GraffitiSession[] = [];
  let sessionMethods: Sessions;
  let handleMethods: Handles;

  beforeAll(async () => {
    await environment.start();

    const dids = new DecentralizedIdentifiers();
    sessionMethods = new Sessions({
      dids,
      accountProviders: new AccountProviders(),
      authorizationIssuers: new AuthorizationIssuers(),
      inboxes: new Inboxes(),
      storageBuckets: new StorageBuckets(),
    });
    handleMethods = new Handles({ dids });

    for (const handle of handles) {
      sessions.push(await login(handle));
    }
  });

  afterAll(async () => {
    try {
      for (const session of sessions) {
        await logout(session.actor);
      }
    } finally {
      await environment.stop();
    }
  });

  return {
    environment,
    sessions,
    handles,
    login,
    logout,
    get sessionMethods() {
      return sessionMethods;
    },
  };

  async function login(handle: string, state?: string) {
    const actor = await handleMethods.handleToActor(handle);

    return await new Promise<GraffitiSession>((resolve, reject) => {
      let timeout: ReturnType<typeof setTimeout>;
      const cleanup = () => {
        clearTimeout(timeout);
        sessionMethods.sessionEvents.removeEventListener("login", listener);
      };
      const listener = (e: unknown) => {
        if (!(e instanceof CustomEvent)) return;
        const detail = e.detail as GraffitiLoginEvent["detail"];
        if (detail.session?.actor !== actor) return;
        cleanup();
        if (detail.error) {
          reject(detail.error);
        } else {
          resolve(detail.session);
        }
      };
      sessionMethods.sessionEvents.addEventListener("login", listener);

      timeout = setTimeout(() => {
        cleanup();
        reject(new Error("Authorization timed out"));
      }, 30 * 1000);

      void sessionMethods.login(actor, sessionMethods.loginAttempts.begin(state));
    });
  }

  async function logout(actor: string) {
    return await new Promise<void>((resolve, reject) => {
      let timeout: ReturnType<typeof setTimeout>;
      const cleanup = () => {
        clearTimeout(timeout);
        sessionMethods.sessionEvents.removeEventListener("logout", listener);
      };
      const listener = (e: unknown) => {
        if (!(e instanceof CustomEvent)) return;
        const detail = e.detail as GraffitiLogoutEvent["detail"];
        if (detail.actor !== actor) return;
        cleanup();

        if (detail.error) {
          reject(detail.error);
        } else {
          resolve();
        }
      };
      sessionMethods.sessionEvents.addEventListener("logout", listener);

      timeout = setTimeout(() => {
        cleanup();
        reject(new Error("Logout timed out"));
      }, 30 * 1000);

      void sessionMethods.logout(actor);
    });
  }
}
