import type { GraffitiLoginEvent } from "@graffiti-garden/api";
import {
  array,
  enum as enum_,
  object,
  optional,
  string,
  tuple,
  url,
  type infer as infer_,
} from "zod/mini";
import { ExpiringStorage } from "../../../../0-shared/expiring-storage.js";

const pendingAttempts = new ExpiringStorage("graffiti-pending-attempt:");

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

/** One explicit login, including retries and redirects; never a restored session. */
export class LoginAttempts {
  current: LoginAttempt | undefined;

  constructor(
    private events: EventTarget,
    private onFinish: () => void,
    private onCancel: (progress: NonNullable<LoginAttempt["authorization"]>) => void,
  ) {}

  pending() {
    let entries: [string, unknown][];
    try {
      entries = pendingAttempts.entries();
    } catch {
      // Browsers can block local storage while still allowing session cookies.
      return [];
    }
    return entries.flatMap(([requestId, value]) => {
      const parsed = LoginAttemptSchema.safeParse(value);
      if (parsed.success && parsed.data.requestId === requestId) {
        return [{ ...parsed.data, requestId }];
      }
      pendingAttempts.remove(requestId);
      return [];
    });
  }

  resume(attempt: LoginAttempt & { requestId: string }) {
    // A newer login may have started here, or another tab may have cancelled.
    if (pendingAttempts.load(attempt.requestId) === undefined) return;
    this.endRequest(attempt);
    if (!this.current) this.current = attempt;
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

  cancelAuthorization(attempt: LoginAttempt) {
    const { authorization, requestId } = attempt;
    // Another tab may have already completed this redirect and kept the grants.
    if (
      authorization?.tokens.length &&
      (!requestId || pendingAttempts.load(requestId))
    ) {
      this.onCancel(authorization);
    }
    attempt.authorization = undefined;
    this.endRequest(attempt);
  }

  finish(attempt: LoginAttempt, detail: GraffitiLoginEvent["detail"]) {
    if (this.current !== attempt) return;
    if (detail.error) this.cancelAuthorization(attempt);
    else this.endRequest(attempt);
    this.current = undefined;
    this.onFinish();
    this.events.dispatchEvent(
      new CustomEvent("login", {
        detail: {
          ...detail,
          state: attempt.state,
        },
      }),
    );
  }
}
