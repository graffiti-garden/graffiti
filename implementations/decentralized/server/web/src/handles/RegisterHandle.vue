<template>
    <header>
        <h3>Choose your handle</h3>
        <aside>Handles can always be changed later.</aside>
    </header>
    <form @submit.prevent="registerHandle" @input="registrationError = ''">
        <div>
            <label class="handle-control" :data-status="availabilityStatus">
                <span class="visually-hidden">Handle</span>
                <span class="prefix" aria-hidden="true">@</span>

                <input
                    id="graffiti-handle-name"
                    :name="replace ? undefined : 'username'"
                    ref="handleInput"
                    v-model="localName"
                    :style="{ width: Math.max(inputHandleWidth, 1) + 'px' }"
                    required
                    v-focus
                    :disabled="registering || registered"
                    autocapitalize="none"
                    :autocomplete="replace ? 'off' : 'username'"
                    spellcheck="false"
                    inputmode="text"
                    aria-describedby="handle-status"
                    :aria-invalid="availabilityStatus === 'unavailable' ? 'true' : undefined"
                />
                <span class="mirror" ref="mirrorHandleEl" aria-hidden="true">{{
                    localName
                }}</span>

                <span class="suffix" aria-hidden="true">.{{ baseHost }}</span>

                <StatusIcon
                    class="status"
                    :status="
                        availabilityStatus === 'available'
                            ? 'ok'
                            : availabilityStatus === 'unavailable' ||
                                availabilityStatus === 'error'
                              ? 'error'
                              : availabilityStatus === 'checking'
                                ? 'loading'
                                : null
                    "
                />
            </label>

            <output id="handle-status" role="status" aria-live="polite" :class="{ error: errorStatus }">
                <span v-if="errorStatus">{{ errorStatus }}</span>
                <span v-else-if="availabilityStatus === 'checking'">
                    Checking availability…
                </span>
                <span v-else-if="availabilityStatus === 'available'">
                    Handle Available
                </span>
                <span v-else-if="availabilityStatus === 'unavailable'">
                    Handle Not Available
                </span>
            </output>
        </div>

        <label v-if="step === 'password'">
            Choose a password
            <input
                v-model="password"
                ref="passwordInput"
                name="password"
                type="password"
                autocomplete="new-password"
                minlength="15"
                :aria-describedby="registrationError ? 'registration-error' : undefined"
                :disabled="registering"
                required
            />
        </label>
        <p v-if="registrationError" id="registration-error" class="error" role="alert">
            {{ registrationError }}
        </p>
        <div class="controls">
            <button
                v-if="step === 'password' && supportsPasskeys"
                type="button"
                class="secondary"
                :disabled="registering"
                @click="backToHandle"
            >
                Back
            </button>
            <button
                v-else-if="onCancel"
                type="button"
                class="secondary"
                @click="onCancel"
                :class="{ hidden: registered }"
                :disabled="registering || registered"
            >
                Cancel
            </button>
            <button
                ref="submitButton"
                :disabled="
                    registering ||
                    availabilityStatus !== 'available' ||
                    registered
                "
                type="submit"
            >
                {{ submitLabel }}
                <StatusIcon v-if="registering" status="loading" />
            </button>
        </div>
        <button
            v-if="step === 'retry'"
            type="button"
            class="shortcut"
            :disabled="registering"
            @click="choosePassword"
        >
            Use a password instead
        </button>
    </form>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { browserSupportsWebAuthn } from "@simplewebauthn/browser";
import { fetchFromSelf } from "../globals";
import StatusIcon from "../utils/StatusIcon.vue";

const props = defineProps<{
    onRegister: (localName: string, password?: string) => void | Promise<boolean>;
    onCancel?: () => void;
    onInput?: (localName: string) => void;
    replace?: boolean;
    continueOnly?: boolean;
}>();

const registered = ref(false);
const registering = ref(false);
const registrationError = ref("");
const supportsPasskeys = browserSupportsWebAuthn();
const step = ref<"passkey" | "retry" | "password">(
    props.replace || supportsPasskeys ? "passkey" : "password",
);
const password = ref("");
const handleInput = ref<HTMLInputElement>();
const passwordInput = ref<HTMLInputElement>();
const submitButton = ref<HTMLButtonElement>();

function choosePassword() {
    step.value = "password";
    nextTick(() => passwordInput.value?.focus());
}

function backToHandle() {
    password.value = "";
    registrationError.value = "";
    step.value = "retry";
    handleInput.value?.focus();
}

const submitLabel = computed(() => {
    if (registering.value)
        return props.replace ? "Replacing handle..." : "Creating Account...";
    if (registered.value) return props.replace ? "Replaced" : "Created";
    if (step.value === "retry") return "Try again";
    return props.replace && !props.continueOnly ? "Replace handle" : "Continue";
});

const baseHost = window.location.host;

const localName = ref("");

// and disable the register button if checking/unavailable
type AvailabilityStatus =
    | "idle"
    | "checking"
    | "available"
    | "unavailable"
    | "error";
const availabilityStatus = ref<AvailabilityStatus>("idle");
const errorStatus = ref<string | null>(null);
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let requestSeq = 0;

watch(
    localName,
    (newLocalName) => {
        errorStatus.value = null;
        props.onInput?.(newLocalName);
        const normalizedName = newLocalName.toLowerCase();
        if (normalizedName !== newLocalName) {
            localName.value = normalizedName;
            return;
        }
        const mySeq = ++requestSeq;
        if (debounceTimer) clearTimeout(debounceTimer);

        if (!newLocalName) {
            availabilityStatus.value = "idle";
        } else if (newLocalName.length > 64) {
            errorStatus.value = "Handle is too long";
            availabilityStatus.value = "error";
        } else if (!newLocalName.match(/^[a-z0-9_-]+$/)) {
            errorStatus.value =
                "Handle can only contain lowercase letters, numbers, underscores, and hyphens";
            availabilityStatus.value = "error";
        } else {
            availabilityStatus.value = "checking";
            debounceTimer = setTimeout(() => {
                if (mySeq !== requestSeq) return;
                checkHandleAvailability(newLocalName, mySeq);
            }, 500);
        }
    },
    { flush: "post" },
);

async function checkHandleAvailability(localName: string, mySeq: number) {
    try {
        const { available } = await fetchFromSelf(
            `/app/handles/available/${localName}`,
        );
        if (mySeq !== requestSeq) return;
        availabilityStatus.value = available ? "available" : "unavailable";
    } catch (error) {
        if (mySeq !== requestSeq) return;
        availabilityStatus.value = "error";
        errorStatus.value = String(error);
    }
}

async function registerHandle() {
    registrationError.value = "";
    registering.value = true;
    const name = localName.value;
    try {
        const created = await props.onRegister(
            name,
            step.value === "password" ? password.value : undefined,
        );
        if (created === false) {
            if (!props.replace) {
                step.value = "retry";
                nextTick(() => submitButton.value?.focus());
            }
            return;
        }
        registered.value = true;
    } catch (error) {
        registrationError.value = error instanceof Error ? error.message : String(error);
        nextTick(() => (passwordInput.value ?? handleInput.value)?.focus());
    } finally {
        registering.value = false;
    }
}

const mirrorHandleEl = ref<HTMLElement | null>(null);
const inputHandleWidth = ref(0);
watch(localName, () => {
    nextTick(() => {
        inputHandleWidth.value = (mirrorHandleEl.value?.offsetWidth ?? 0) + 2;
    });
});
</script>

<style scoped>
.mirror {
    position: absolute;
    visibility: hidden;
    white-space: pre;
    font: inherit;
    padding: 0;
    margin: 0;
    border: 0;
}

.handle-control {
    --handle-border-color: var(--pico-form-element-border-color);

    display: flex;
    align-items: center;
    margin-top: 0.5rem;

    border: var(--pico-border-width, 1px) solid var(--handle-border-color);
    border-radius: var(--pico-border-radius);
    background: var(--pico-form-element-background-color);
    padding: 0rem 0.5rem;

    input {
        border: 0;
        margin: 0;
        padding: 0;
        background: transparent;
        outline: none;
        min-width: 0;
        text-align: right;
    }

    input:focus {
        outline: none;
        box-shadow: none;
    }
}

.handle-control:focus-within {
    --handle-border-color: var(--pico-form-element-active-border-color);

    box-shadow: inset 0 0 0 2px var(--handle-border-color);
}

.prefix,
.suffix {
    opacity: 0.7;
    white-space: nowrap;
    user-select: none;
}

.prefix {
    margin-right: 0.2rem;
}

.suffix {
    flex: 1 1 auto;
}
.status {
    margin-left: 0.3rem;
}

/* Border feedback */
.handle-control[data-status="available"] {
    --handle-border-color: var(--pico-form-element-valid-border-color);
}
.handle-control[data-status="unavailable"],
.handle-control[data-status="error"] {
    --handle-border-color: var(--pico-form-element-invalid-border-color);
}

.controls {
    display: flex;
    justify-content: space-between;
}

.controls button:last-child {
    margin-left: auto;
}

.controls:has(+ .shortcut) button {
    margin-bottom: 0;
}

button.shortcut {
    display: block;
    margin: 0.25rem 0 0 auto;
    padding-inline: 0;
    border: 0;
    background: transparent;
    color: var(--pico-muted-color);
    font-size: 0.875rem;
    text-decoration: underline;
    text-underline-offset: 0.2em;
}

button.shortcut:is(:hover, :focus-visible) {
    color: var(--pico-color);
}

.hidden {
    opacity: 0;
}

output {
    display: block;
    text-align: center;
    min-height: 1.5rem;
    font-size: 0.9em;
    color: var(--pico-muted-color);
}

/* Make error text read as error, but keep it subtle */
.error,
.handle-control[data-status="unavailable"] + output {
    color: var(--pico-del-color);
}

button[type="submit"] {
    width: auto;
}
</style>
