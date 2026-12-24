import type { Graffiti, GraffitiLoginEvent } from "@graffiti-garden/api";
import { GraffitiModal } from "@graffiti-garden/modal";
import type { LoginAttempt } from "../sessions/login-attempt.js";
import type { Sessions } from "../sessions/index.js";

const LOCAL_STORAGE_REMEMBERED_HANDLE_KEY = "graffiti-login-remembered-handle";

/** Present login on the current platform and resume the same attempt after redirects. */
export class Login {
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

  private getRememberedHandleFromBrowserStorage() {
    if (typeof window === "undefined") return undefined;

    try {
      return (
        window.localStorage.getItem(LOCAL_STORAGE_REMEMBERED_HANDLE_KEY) ?? undefined
      );
    } catch (error) {
      console.error("Failed to load handle from browser storage:", error);
      return undefined;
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
    const choose = view.querySelector<HTMLButtonElement>("#login-choose")!;
    const changeProvider = view.querySelector<HTMLAnchorElement>("#change-provider")!;
    const providerHost = view.querySelector<HTMLElement>("#provider-host")!;
    const useHandle = view.querySelector<HTMLAnchorElement>("#use-handle")!;
    const picker = provider.querySelector<HTMLSelectElement>("select")!;
    const address = provider.querySelector<HTMLInputElement>("input")!;
    const username = handle.querySelector<HTMLInputElement>("input")!;
    const handleError = view.querySelector<HTMLElement>("#handle-error")!;
    const notice = view.querySelector<HTMLElement>("#login-notice")!;
    const defaultProvider = new URL(this.defaultAccountProviderEndpoint);
    const selectedProvider = () =>
      attempt.providerEndpoint ?? this.defaultAccountProviderEndpoint;
    const updateWelcome = () => {
      const { host } = new URL(selectedProvider());
      providerHost.textContent = host;
      username.placeholder = `you.${host}`;
    };
    picker.options[0].textContent = defaultProvider.host;
    username.value =
      proposedHandle ?? this.getRememberedHandleFromBrowserStorage() ?? "";
    updateWelcome();

    const customField = provider.querySelector<HTMLElement>("#custom-provider")!;
    const updateCustomField = () => {
      address.disabled = picker.value !== "custom";
      customField.hidden = address.disabled;
      address.setCustomValidity("");
    };
    const clearFeedback = () => {
      notice.textContent = "";
      handleError.hidden = true;
      username.removeAttribute("aria-invalid");
    };
    const show = (screen: HTMLElement, focus: HTMLElement) => {
      if (screen === provider) {
        picker.value = attempt.providerEndpoint ? "custom" : "default";
        address.value = attempt.providerEndpoint ?? "";
        updateCustomField();
      }
      for (const panel of [welcome, provider, handle]) panel.hidden = panel !== screen;
      clearFeedback();
      focus.focus();
      if (screen === handle) username.select();
    };
    const go = (link: HTMLAnchorElement, screen: HTMLElement, focus: HTMLElement) => {
      link.addEventListener("click", (event) => {
        event.preventDefault();
        if (!choose.disabled) show(screen, focus);
      });
    };
    go(changeProvider, provider, picker);
    go(useHandle, handle, username);
    go(provider.querySelector("a")!, welcome, changeProvider);
    go(handle.querySelector(".login-back a")!, welcome, useHandle);
    go(handleError.querySelector("a")!, welcome, choose);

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
    choose.addEventListener("click", () => void select("choose"));
    view
      .querySelector("#login-create")!
      .addEventListener("click", () => void select("create"));

    picker.addEventListener("change", () => {
      updateCustomField();
      if (!address.disabled) address.focus();
    });
    address.addEventListener("input", () => address.setCustomValidity(""));
    provider.querySelector("form")!.addEventListener("submit", (event) => {
      event.preventDefault();
      let endpoint = defaultProvider;
      if (picker.value === "custom") {
        try {
          const input = address.value.trim();
          endpoint = new URL(input.includes("://") ? input : `https://${input}`);
          if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password)
            throw new Error();
        } catch {
          address.setCustomValidity(
            "Enter an HTTPS provider address, such as provider.example.",
          );
          address.reportValidity();
          return;
        }
      }
      attempt.providerEndpoint =
        endpoint.href === defaultProvider.href ? undefined : endpoint.href;
      updateWelcome();
      show(welcome, choose);
    });

    username.addEventListener("input", clearFeedback);
    handle.querySelector("form")!.addEventListener("submit", (event) => {
      event.preventDefault();
      void run(async () => {
        const submitted = username.value;
        const input = submitted.trim().replace(/^@/, "");
        // A bare username assumes the provider's host is the handle suffix.
        // A full handle can name a different domain.
        const name =
          input.includes(".") || input.startsWith("localhost")
            ? input
            : `${input}.${new URL(selectedProvider()).host}`;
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
    await this.modal?.open();
    if (proposedHandle) show(handle, username);
    else choose.focus();
    notice.textContent = message ?? "";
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

  private rememberHandleInBrowserStorage(handle: string) {
    if (typeof window === "undefined") return;

    try {
      window.localStorage.setItem(LOCAL_STORAGE_REMEMBERED_HANDLE_KEY, handle);
    } catch (error) {
      console.error("Failed to remember handle in browser storage:", error);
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

      if (handle) {
        this.rememberHandleInBrowserStorage(handle);
      }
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
