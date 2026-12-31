<template>
    <dialog open aria-labelledby="login-title">
        <header>
            <button
                v-if="addingAccount || showForm"
                type="button"
                class="back"
                @click="back"
            >
                ← Back
            </button>
            <ProviderWelcome />
        </header>

        <main>
            <RouterLink v-if="!showForm" :to="{ name: 'create' }" role="button">
                Create Account
            </RouterLink>
            <Login v-model="showForm" class="secondary" @success="leaveIfAddingAccount" />
        </main>
    </dialog>
</template>

<script setup lang="ts">
import Login from "./Login.vue";
import ProviderWelcome from "./ProviderWelcome.vue";
import { ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import "./floating-panel.css";

const showForm = ref(false);
const router = useRouter();
const addingAccount = useRoute().name === "add-account";

function back() {
    if (showForm.value) showForm.value = false;
    else router.back();
}

function leaveIfAddingAccount() {
    if (addingAccount) router.replace({ name: "home" });
}
</script>

<style scoped>
.back {
    align-self: flex-start;
    width: auto;
    padding: 0;
    border: 0;
    background: none;
    color: var(--pico-primary);
    text-decoration: underline;
}
</style>
