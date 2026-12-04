<template>
    <header>
        <h2>{{ type === "inbox" ? "Inboxes" : "Bucket" }}</h2>
        <nav
            v-if="services?.every((service) => service.serviceId === 'shared')"
        >
            <ul>
                <li>
                    <form @submit.prevent="createService">
                        <button :disabled="creating">
                            {{
                                creating
                                    ? "Creating..."
                                    : type === "inbox"
                                      ? "Create Personal Inbox"
                                      : "Create New Storage Bucket"
                            }}
                        </button>
                    </form>
                </li>
            </ul>
        </nav>
    </header>

    <p v-if="type === 'inbox'">
        You can receive messages from other Graffiti users through your
        personal inbox or the shared inbox.
    </p>
    <p v-else>
        Your bucket is a simple file hosting service where your posts, images,
        and other media are stored.
    </p>

    <p v-if="services === undefined">
        <em>Loading...</em>
    </p>
    <template v-else-if="services === null">
        <p><em>Error loading {{ type === "inbox" ? "inbox" : "storage bucket" }}!</em></p>
        <button @click="fetchServices">Retry</button>
    </template>
    <p v-else-if="services.every((service) => service.serviceId === 'shared')">
        <em
            >You have no
            {{ type === "inbox" ? "personal inbox" : "storage bucket" }}.</em
        >
    </p>
    <ul v-if="services?.length" class="cards">
        <li v-for="service in services" :key="service.serviceId">
            <DisplayService
                :service="service"
                :onDelete="() => services?.splice(services.indexOf(service), 1)"
            />
        </li>
    </ul>
</template>

<script setup lang="ts">
import { ref, watch } from "vue";
import { fetchFromSelf } from "../globals";
import type { Service } from "./types";
import { createPersonalInbox } from "./create-personal-inbox";
import DisplayService from "./DisplayService.vue";

const emit = defineEmits(["loaded"]);
const services = ref<Array<Service> | null | undefined>(undefined);

const props = defineProps<{
    type: "bucket" | "inbox";
}>();

function fetchServices() {
    services.value = undefined;
    fetchFromSelf(`/app/service-instances/${props.type}/list`)
        .then((value: Array<Service>) => {
            services.value = value
                .sort((a, b) => b.createdAt - a.createdAt)
                .map((s) => ({ ...s, type: props.type }));
            if (props.type === "inbox") {
                services.value = [
                    ...services.value,
                    {
                        createdAt: 0,
                        serviceId: "shared",
                        type: "inbox",
                    },
                ];
            }
        })
        .catch((error) => {
            console.error(error);
            services.value = null;
        })
        .finally(() => emit("loaded"));
}
fetchServices();

watch(
    () => props.type,
    () => {
        fetchServices();
    },
);

const creating = ref(false);
function createService() {
    creating.value = true;
    const request = props.type === "inbox" ? createPersonalInbox() :
        fetchFromSelf("/app/service-instances/bucket/create", { method: "POST" });
    request
        .then(({ serviceId, createdAt }) => {
            services.value = [
                { serviceId, createdAt, type: props.type },
                ...(services.value ?? []),
            ];
        })
        .catch((error) => {
            alert(error.message);
        })
        .finally(() => {
            creating.value = false;
        });
}
</script>
