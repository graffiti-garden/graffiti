<template>
    <button
        v-if="!expanded"
        v-bind="$attrs"
        ref="loginButton"
        @click="login('immediate')"
        :disabled="loggingIn || disabled"
    >
        <template v-if="loggingIn">Logging in…</template>
        <slot v-else>Log In</slot>
        <StatusIcon v-if="loggingIn" status="loading" />
    </button>
    <form v-else @submit.prevent="login('password')" @input="error = ''">
        <label>
            Handle
            <input
                name="username"
                v-model.trim="handle"
                :placeholder="completeHandle('you')"
                @blur="handle = completeHandle(handle)"
                v-focus
                required
                autocomplete="username webauthn"
                autocapitalize="none"
                spellcheck="false"
            />
        </label>
        <label>
            Password
            <input ref="passwordInput" type="password" name="password" v-model="password"
                required autocomplete="current-password" />
        </label>
        <p v-if="error" role="alert">{{ error }}</p>
        <button type="submit" :disabled="loggingIn || disabled">
            {{ loggingIn ? "Logging in…" : "Log in" }}
        </button>
        <button
            v-if="supportsPasskeys"
            type="button"
            class="passkey"
            :disabled="loggingIn || disabled"
            @click="login('passkey')"
        >
            Use a passkey
        </button>
    </form>
    <span class="visually-hidden" role="status">{{ loggingIn ? "Logging in…" : "" }}</span>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from "vue";
import {
    startAuthentication,
    WebAuthnAbortService,
    base64URLStringToBuffer,
    browserSupportsWebAuthn,
    browserSupportsWebAuthnAutofill,
} from "@simplewebauthn/browser";
import { localNameToHandle } from "../../../shared/did-schemas";
import { fetchFromSelf, postAuth, refreshAccounts } from "../globals";
import StatusIcon from "../utils/StatusIcon.vue";
import { signalPasskeyHandle } from "./passkey-handle";

defineOptions({ inheritAttrs: false });
defineProps<{ disabled?: boolean }>();
const emit = defineEmits<{ (e: "success", accountId: number): void }>();
const expanded = defineModel<boolean>({ default: false });
const loginButton = ref<HTMLButtonElement>();
const passwordInput = ref<HTMLInputElement>();
const supportsPasskeys = browserSupportsWebAuthn();
const loggingIn = ref(false);
const handle = ref("");
const password = ref("");
const error = ref("");
type Mode = "immediate" | "autofill" | "passkey" | "password";

function completeHandle(input: string) {
    const name = input.replace(/^@/, "");
    return /^[a-z0-9_-]+$/i.test(name)
        ? localNameToHandle(name, window.location.host)
        : input;
}

// A conditional request can still be waiting when the user chooses another
// method, goes back to the account list, or leaves the page.
let attempt = 0;
let challenge: Promise<{ challenge: string }> | undefined;
function cancel() {
    WebAuthnAbortService.cancelCeremony();
    loggingIn.value = false;
    return ++attempt;
}
onBeforeUnmount(cancel);
watch(expanded, (open) => {
    if (open) {
        void login("autofill");
    } else {
        cancel();
        challenge = undefined;
        handle.value = "";
        password.value = "";
        error.value = "";
        loginButton.value?.focus();
    }
}, { flush: "post" });

async function credentials(mode: Mode, current: number) {
    if (mode === "password") return { handle: handle.value, password: password.value };

    if (mode === "immediate") {
        const capabilities = await window.PublicKeyCredential?.getClientCapabilities?.();
        if (!capabilities?.immediateGet) return;
    }
    if (mode === "autofill" && !(await browserSupportsWebAuthnAutofill())) return;

    if (current !== attempt) return;
    // These prompts share one server-side challenge. A second request would
    // invalidate the first, even if its response hasn't arrived yet.
    challenge ??= fetchFromSelf("/app/webauthn/authenticate/challenge", {}, false);
    const optionsJSON = await challenge;
    if (current !== attempt) return;
    if (mode !== "immediate") {
        challenge = undefined;
        return startAuthentication({ optionsJSON, useBrowserAutofill: mode === "autofill" });
    }

    // SimpleWebAuthn's standard picker only handles passkeys.
    const options = {
        publicKey: { challenge: base64URLStringToBuffer(optionsJSON.challenge) },
        password: true,
        uiMode: "immediate",
        signal: WebAuthnAbortService.createNewAbortSignal(),
    };
    const saved = await navigator.credentials.get(options);
    if (saved instanceof PublicKeyCredential) return saved.toJSON();
    if (saved && "password" in saved) return { handle: saved.id, password: saved.password };
}

async function login(mode: Mode) {
    const current = cancel();
    loggingIn.value = mode !== "autofill";
    if (mode !== "autofill") error.value = "";
    let data;
    try {
        data = await credentials(mode, current);
        if (current !== attempt) return;
        if (!data) {
            if (mode === "immediate") expanded.value = true;
            return;
        }
        loggingIn.value = true;
        const isPassword = "password" in data;
        if (isPassword) {
            data.handle = completeHandle(data.handle);
            handle.value = data.handle;
        }
        const { accountId } = await postAuth(
            isPassword ? "/app/password/login" : "/app/webauthn/authenticate/verify",
            data,
        );
        if (current !== attempt) return;
        await refreshAccounts(accountId);
        if (!isPassword) void signalPasskeyHandle(accountId).catch(console.error);
        if (current === attempt) emit("success", accountId);
    } catch (cause) {
        if (current !== attempt) return;
        const dismissed = cause instanceof Error && cause.name === "NotAllowedError";
        if (data || (mode === "passkey" && !dismissed)) {
            error.value = cause instanceof Error ? cause.message : String(cause);
        }
        if (!dismissed && mode !== "password") challenge = undefined;
        if (mode === "password") passwordInput.value?.focus();
        if (mode === "immediate") expanded.value = true;
        else if (mode !== "autofill" || data) void login("autofill");
    } finally {
        if (current === attempt) loggingIn.value = false;
    }
}
</script>

<style scoped>
form {
    width: 100%;
    text-align: left;
    margin-bottom: 0;
}
button.passkey {
    font-size: 0.9rem;
    color: var(--pico-primary);
    text-decoration: underline;
    background: transparent;
    border: none;
    margin-bottom: 0;
}
[role="alert"] {
    color: var(--pico-del-color);
}
</style>
