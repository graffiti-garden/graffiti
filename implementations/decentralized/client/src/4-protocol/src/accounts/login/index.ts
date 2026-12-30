import type { Graffiti, GraffitiLoginEvent } from "@graffiti-garden/api";
import { GraffitiModal } from "@graffiti-garden/modal";
import type { LoginAttempt } from "../sessions/login-attempt.js";
import type { Sessions } from "../sessions/index.js";

const REMEMBERED_HANDLE_KEY = "graffiti-login-remembered-handle";
// "default", "handle", or a custom provider's HTTPS URL.
const LOGIN_METHOD_KEY = "graffiti-login-method";

function parseProvider(address: string) {
  const endpoint = URL.parse(address);
  if (endpoint?.protocol === "https:" && !endpoint.username && !endpoint.password)
    return endpoint;
}

/** Present login on the current platform and resume the same attempt after redirects. */
export class Login {
  private readonly unsavedPreferences = new Map<string, string>();
  private readonly modal: GraffitiModal | undefined =
    typeof window === "undefined"
      ? undefined
      : new GraffitiModal({
          ariaLabel: "Graffiti Log In",
          useTemplateHTML: () =>
            import("./dialog.html.js").then(({ template }) => template),
          onManualClose: () => {
            const attempt = this.sessions.loginAttempts.current;
            if (attempt)
              this.sessions.loginAttempts.finish(attempt, {
                error: new Error("User cancelled login"),
              });
          },
        });

  private readPreference(key: string) {
    try {
      return this.unsavedPreferences.get(key) ?? window.localStorage.getItem(key);
    } catch {}
  }

  private writePreference(key: string, value: string) {
    try {
      window.localStorage.setItem(key, value);
      this.unsavedPreferences.delete(key);
    } catch {
      // Keep the choice for the next login even when storage is blocked.
      this.unsavedPreferences.set(key, value);
    }
  }

  async prompt(attempt: LoginAttempt, proposedHandle?: string, message?: string) {
    if (typeof window === "undefined") {
      const readline = await import("node:readline/promises").catch(() => {
        throw new Error("Interactive login requires a browser or Node.js.");
      });
      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
      });
      try {
        const answer =
          (
            await rl.question(
              `Enter a Graffiti handle${proposedHandle ? ` (default: ${proposedHandle})` : " or press Enter to choose an account"}, or type /new to create one: `,
            )
          ).trim() || proposedHandle;
        if (!answer || answer === "/new") {
          await this.sessions.selectIdentity(
            answer ? "create" : "choose",
            this.defaultAccountProviderEndpoint,
            attempt,
          );
        } else {
          await this.sessions.login(await this.handles.handleToActor(answer), attempt);
        }
      } finally {
        rl.close();
      }
      return;
    }

    const view = await this.modal?.displayTemplate("graffiti-login");
    if (!view || this.sessions.loginAttempts.current !== attempt) return;

    const welcome = view.querySelector<HTMLElement>("#login-welcome")!;
    const provider = view.querySelector<HTMLElement>("#login-provider")!;
    const handle = view.querySelector<HTMLElement>("#login-handle")!;
    const create = view.querySelector<HTMLButtonElement>("#login-create")!;
    const choose = view.querySelector<HTMLButtonElement>("#login-choose")!;
    const providerHost = view.querySelector<HTMLElement>("#provider-host")!;
    const back = provider.querySelector("a")!;
    const picker = provider.querySelector<HTMLSelectElement>("select")!;
    const address = provider.querySelector<HTMLInputElement>("input")!;
    const username = handle.querySelector<HTMLInputElement>("input")!;
    const handleError = view.querySelector<HTMLElement>("#handle-error")!;
    const notice = view.querySelector<HTMLElement>("#login-notice")!;

    const savedMethod = this.readPreference(LOGIN_METHOD_KEY);
    if (savedMethod) attempt.providerEndpoint ??= parseProvider(savedMethod)?.href;
    let choice = attempt.providerEndpoint ? "custom" : "default";
    if (savedMethod === "handle") choice = "handle";
    const defaultProvider = new URL(this.defaultAccountProviderEndpoint);
    const selectedProvider = () =>
      attempt.providerEndpoint ?? this.defaultAccountProviderEndpoint;
    picker.options[0].textContent = defaultProvider.host;
    providerHost.textContent = new URL(selectedProvider()).host;
    username.value =
      proposedHandle ?? this.readPreference(REMEMBERED_HANDLE_KEY) ?? "";

    const updateCustomField = () => {
      address.disabled = picker.value !== "custom";
      address.setCustomValidity("");
    };
    const clearFeedback = () => {
      notice.textContent = "";
      handleError.hidden = true;
      username.removeAttribute("aria-invalid");
    };
    const show = (screen: HTMLElement, focus: HTMLElement, options?: FocusOptions) => {
      for (const panel of [welcome, provider, handle]) panel.hidden = panel !== screen;
      clearFeedback();
      focus.focus(options);
    };

    let returnTo = welcome;
    for (const link of view.querySelectorAll('a[href="#login-provider"]')) {
      link.addEventListener("click", (event) => {
        event.preventDefault();
        if (choose.disabled) return;
        returnTo = link.closest("section")!;
        back.hash = returnTo.id;
        picker.value = choice;
        address.value = attempt.providerEndpoint ?? "";
        updateCustomField();
        show(provider, picker, { focusVisible: link.matches(":focus-visible") });
      });
    }
    back.addEventListener("click", (event) => {
      event.preventDefault();
      show(returnTo, returnTo.querySelector(".login-option")!);
    });

    const buttons = view.querySelectorAll("button");
    const run = async (action: () => Promise<void>) => {
      if (choose.disabled || this.sessions.loginAttempts.current !== attempt) return;
      for (const button of buttons) button.disabled = true;
      clearFeedback();
      try {
        await action();
      } finally {
        if (!attempt.requestId) {
          for (const button of buttons) button.disabled = false;
        }
      }
    };
    const select = (action: "choose" | "create") =>
      run(() => this.sessions.selectIdentity(action, selectedProvider(), attempt));
    create.addEventListener("click", () => void select("create"));
    choose.addEventListener("click", () => void select("choose"));

    picker.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.target !== picker) return;
      event.preventDefault();
      picker.showPicker?.();
    });
    picker.addEventListener("change", () => {
      updateCustomField();
      if (address.disabled) return;
      // An open option menu returns focus to the select after the change event.
      if (picker.querySelector("option:focus")) {
        picker.addEventListener("focus", () => address.focus(), { once: true });
      } else address.focus();
    });
    address.addEventListener("input", () => address.setCustomValidity(""));
    provider.querySelector("form")!.addEventListener("submit", (event) => {
      event.preventDefault();
      if (picker.value === "handle") {
        choice = "handle";
        this.writePreference(LOGIN_METHOD_KEY, choice);
        show(handle, username);
        username.select();
        return;
      }

      const input = address.value.trim();
      const endpoint =
        picker.value === "custom"
          ? parseProvider(input.includes("://") ? input : `https://${input}`)
          : defaultProvider;
      if (!endpoint) {
        address.setCustomValidity(
          "Enter an HTTPS provider address, such as provider.example.",
        );
        address.reportValidity();
        return;
      }
      attempt.providerEndpoint =
        endpoint.href === defaultProvider.href ? undefined : endpoint.href;
      choice = attempt.providerEndpoint ? "custom" : "default";
      this.writePreference(LOGIN_METHOD_KEY, attempt.providerEndpoint ?? "default");
      providerHost.textContent = endpoint.host;
      show(welcome, create);
    });

    username.addEventListener("input", clearFeedback);
    handle.querySelector("form")!.addEventListener("submit", (event) => {
      event.preventDefault();
      void run(async () => {
        const submitted = username.value;
        const name = submitted.trim().replace(/^@/, "");
        let actor: string;
        try {
          actor = await this.handles.handleToActor(name);
        } catch {
          if (username.value !== submitted) return;
          username.setAttribute("aria-invalid", "true");
          handleError.hidden = false;
          username.focus();
          return;
        }
        if (username.value === submitted) await this.sessions.login(actor, attempt);
      });
    });
    const useHandle = !!proposedHandle || choice === "handle";
    const initialFocus = useHandle ? username : create;
    initialFocus.autofocus = true;
    show(useHandle ? handle : welcome, initialFocus);
    notice.textContent = message ?? "";
    await this.modal?.open();
    if (useHandle) username.select();
  }

  private async showLogin(
    attempt: LoginAttempt,
    proposedHandle?: string,
    message?: string,
  ) {
    if (this.sessions.loginAttempts.current !== attempt) return;
    try {
      await this.prompt(attempt, proposedHandle, message);
    } catch (error) {
      this.sessions.loginAttempts.finish(attempt, {
        error: error instanceof Error ? error : new Error(String(error)),
      });
    }
  }

  constructor(
    private readonly sessions: Sessions,
    private readonly handles: Pick<Graffiti, "actorToHandle" | "handleToActor">,
    private readonly defaultAccountProviderEndpoint: string,
  ) {
    this.sessions.onLoginFinish = () => this.modal?.close();
    if (this.modal) {
      this.sessions.onLoginError = async (attempt, error, actor) => {
        let handle: string | undefined;
        try {
          if (actor) handle = await this.handles.actorToHandle(actor);
        } catch (error) {
          console.error("Failed to load handle from actor:", error);
        }
        await this.showLogin(attempt, handle, error.message);
      };
    }

    this.sessions.sessionEvents.addEventListener("login", async (event) => {
      if (!(event instanceof CustomEvent)) return;
      const detail = event.detail as GraffitiLoginEvent["detail"];
      if (detail.error) return;
      const actor = detail.session.actor;

      let handle: string | undefined;
      try {
        handle = await this.handles.actorToHandle(actor);
      } catch (error) {
        console.error("Failed to load handle from actor:", error);
      }

      if (this.modal && handle) this.writePreference(REMEMBERED_HANDLE_KEY, handle);
    });
  }

  login: Graffiti["login"] = async (options) => {
    let attempt: LoginAttempt;
    try {
      attempt = this.sessions.loginAttempts.begin(options?.state);
    } catch (error) {
      this.sessions.sessionEvents.dispatchEvent(
        new CustomEvent("login", {
          detail: {
            error,
            state: options?.state,
          },
        }),
      );
      return;
    }
    let proposedHandle: string | undefined;
    try {
      if (options?.actor)
        proposedHandle = await this.handles.actorToHandle(options.actor);
    } catch (error) {
      console.error("Error fetching handle for actor:", error);
    }
    await this.showLogin(attempt, proposedHandle);
  };
}
