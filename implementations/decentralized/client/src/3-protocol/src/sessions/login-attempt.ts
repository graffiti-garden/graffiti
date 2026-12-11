import type { GraffitiLoginEvent } from "@graffiti-garden/api";
import { array, enum as enum_, object, optional, string, tuple, url, type infer as infer_ } from "zod/mini";

import { PendingLoginStorage } from "../../../shared/pending-login-storage.js";

const pendingAttempts = new PendingLoginStorage("graffiti-pending-attempt:");

/** One explicit login, including retries and redirects; never a restored session. */
export class LoginAttempts {
  current: LoginAttempt | undefined;

  constructor(
    private events: EventTarget,
    private onFinish?: (attempt: LoginAttempt) => void,
  ) {}

  restore(requestId: string) {
    const parsed = LoginAttemptSchema.safeParse(pendingAttempts.load(requestId));
    if (!parsed.success || parsed.data.requestId !== requestId) {
      throw new Error("Login expired or missing login attempt. Please start again.");
    }
    this.current = parsed.data;
    return this.current;
  }

  begin(state?: string): LoginAttempt {
    if (this.current) throw new Error("A login is already in progress");
    this.current = { state };
    return this.current;
  }

  saveRedirect(attempt: LoginAttempt, requestId: string) {
    pendingAttempts.save(requestId, { ...attempt, requestId });
    attempt.requestId = requestId;
  }

  endRequest(attempt: LoginAttempt) {
    if (attempt.requestId) pendingAttempts.remove(attempt.requestId);
    delete attempt.requestId;
  }

  finish(
    attempt: LoginAttempt,
    detail: GraffitiLoginEvent["detail"],
  ) {
    if (this.current !== attempt) return;
    this.endRequest(attempt);
    this.current = undefined;
    this.onFinish?.(attempt);
    this.events.dispatchEvent(new CustomEvent("login", {
      detail: {
        ...detail,
        state: attempt.state,
      },
    }));
  }
}

// Each authorization endpoint maps to its services (buckets and inboxes).
const ServicesByAuthorizationSchema = array(
  tuple([
    url(), // Authorization endpoint
    array(
      object({
        endpoint: url(), // Service endpoint
        type: enum_(["bucket", "personal-inbox", "shared-inbox"]),
      }),
    ),
  ]),
);

export const AuthorizationProgressSchema = object({
  actor: url(),
  // tokens[i] authorizes the services in servicesByAuthorization[i].
  tokens: array(string()),
  servicesByAuthorization: ServicesByAuthorizationSchema,
});

const LoginAttemptSchema = object({
  providerEndpoint: optional(url()),
  requestId: optional(string()),
  state: optional(string()),
  authorization: optional(AuthorizationProgressSchema),
});

export type LoginAttempt = infer_<typeof LoginAttemptSchema>;
