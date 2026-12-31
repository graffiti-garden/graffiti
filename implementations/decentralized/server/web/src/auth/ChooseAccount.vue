<template>
    <dialog open :aria-labelledby="accounts && 'login-title'">
        <header>
            <a :href="returnToApp?.toString() ?? '/'" @click="handleBack">← Back</a>
            <h1 v-if="showForm" id="login-title">Log in</h1>
            <h1 v-else-if="accounts?.length" id="login-title">Choose an account</h1>
            <ProviderWelcome v-else-if="accounts" />
        </header>

        <main v-if="returnToApp">
            <p v-if="accounts === undefined" role="status">Loading accounts…</p>
            <button
                v-for="account in accounts"
                v-show="!showForm"
                :key="account.id"
                :disabled="returning"
                @click="returnActor(account.id)"
            >
                Continue as {{ account.handle }}
            </button>
            <Login
                v-if="accounts"
                v-model="showForm"
                :class="{ secondary: accounts.length }"
                :disabled="returning"
                @success="returnActor"
            >
                {{ accounts.length ? "Use another account" : "Log in" }}
            </Login>
            <p v-if="error" role="alert">{{ error }}</p>
        </main>
        <main v-else>
            <p>Invalid application return address.</p>
        </main>
    </dialog>
</template>

<script setup lang="ts">
import { useRoute } from "vue-router";
import { ref } from "vue";
import { accounts, selectAccount, fetchFromSelf } from "../globals";
import Login from "./Login.vue";
import ProviderWelcome from "./ProviderWelcome.vue";
import "./floating-panel.css";

const redirectUri = useRoute().query.redirect_uri;
const showForm = ref(false);

let returnToApp: URL | undefined;
if (typeof redirectUri === "string") {
    try {
        const url = new URL(redirectUri);
        if (url.protocol === "https:" || url.protocol === "http:") {
            returnToApp = url;
        }
    } catch {}
}

function handleBack(event: MouseEvent) {
    if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
    ) return;
    event.preventDefault();
    if (showForm.value) {
        showForm.value = false;
        return;
    }
    window.location.replace(returnToApp?.toString() ?? "/");
}

const returning = ref(false);
const error = ref("");

async function returnActor(accountId: number) {
    if (!returnToApp || returning.value) return;
    returning.value = true;
    error.value = "";
    try {
        const { actors } = await fetchFromSelf("/app/actors/list", {
            headers: { "X-Graffiti-Account": String(accountId) },
        }) as { actors: Array<{ did: string }> };
        const actor = actors[0]?.did;
        if (!actor) throw new Error("This account does not have an actor.");
        selectAccount(accountId);
        const url = new URL(returnToApp);
        url.searchParams.set("actor", encodeURIComponent(actor));
        window.location.replace(url.toString());
    } catch (cause) {
        error.value = cause instanceof Error ? cause.message : String(cause);
        returning.value = false;
    }
}
</script>

<style scoped>
header > a {
    align-self: flex-start;
}
</style>
