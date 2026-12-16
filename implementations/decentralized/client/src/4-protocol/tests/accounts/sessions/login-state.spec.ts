import type { GraffitiLoginEvent } from "@graffiti-garden/api";
import { expect, test } from "vitest";
import {
  AccountProviders,
  AuthorizationIssuers,
  DecentralizedIdentifiers,
  Inboxes,
  StorageBuckets,
} from "../../../../1-services/src/index.js";
import { Sessions } from "../../../src/accounts/sessions/index.js";
import { useProtocolTestEnvironment } from "../../environment.js";

const fixture = useProtocolTestEnvironment();

test("login state belongs to an explicit request, not restored sessions", async () => {
  const { sessions, handles, sessionMethods, login, logout } = fixture;
  const actor = sessions[1].actor;
  const restored = new Sessions({
    dids: new DecentralizedIdentifiers(),
    accountProviders: new AccountProviders(),
    authorizationIssuers: new AuthorizationIssuers(),
    inboxes: new Inboxes(),
    storageBuckets: new StorageBuckets(),
  });
  const restoredEvents: GraffitiLoginEvent["detail"][] = [];
  restored.sessionEvents.addEventListener("login", (event) => {
    restoredEvents.push((event as GraffitiLoginEvent).detail);
  });
  await new Promise<void>((resolve) =>
    restored.sessionEvents.addEventListener("initialized", () => resolve(), {
      once: true,
    }),
  );
  expect(
    restoredEvents.some((detail) => !detail.error && detail.session.actor === actor),
  ).toBe(true);
  expect(restoredEvents.every((detail) => !("state" in detail))).toBe(true);

  const selected = new Promise<GraffitiLoginEvent["detail"]>((resolve) =>
    restored.sessionEvents.addEventListener(
      "login",
      (event) => resolve((event as GraffitiLoginEvent).detail),
      { once: true },
    ),
  );
  await restored.login(actor, restored.loginAttempts.begin("selected-account"));
  expect((await selected).state).toBe("selected-account");

  await logout(actor);
  const completed = new Promise<GraffitiLoginEvent["detail"]>((resolve) => {
    const listener = (event: Event) => {
      const detail = (event as GraffitiLoginEvent).detail;
      if (detail.session?.actor !== actor) return;
      sessionMethods.sessionEvents.removeEventListener("login", listener);
      resolve(detail);
    };
    sessionMethods.sessionEvents.addEventListener("login", listener);
  });
  sessions[1] = await login(handles[1], "fresh-authorization");
  expect((await completed).state).toBe("fresh-authorization");
});
