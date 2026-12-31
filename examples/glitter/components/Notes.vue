<script setup lang="ts">
import { ref, computed } from "vue";
import Note from "./Note.vue";
import { noteSchema } from "./schemas";
import { publishedTime } from "../../published";
import {
    useGraffiti,
    useGraffitiDiscover,
    useGraffitiSession,
} from "@graffiti-garden/wrapper-vue";

const graffiti = useGraffiti();
const sessionRef = useGraffitiSession();

const props = withDefaults(
    defineProps<{
        actors?: string[];
        inReplyTo?: string;
        to?: string[];
        prompt: string;
    }>(),
    {
        actors: () => [],
        prompt: "what's on your mind?",
    },
);

function channels() {
    const channels = [...props.actors];
    if (props.inReplyTo) channels.push(props.inReplyTo);
    if (props.to) channels.push(...props.to);
    return channels;
}

const {
    objects: notes,
    poll: pollNotes,
    isFirstPoll: isPolling,
} = useGraffitiDiscover(
    channels,
    () => noteSchema(props.inReplyTo),
);

const notesSorted = computed(() =>
    notes.value.toSorted((a, b) => publishedTime(b) - publishedTime(a)),
);

const isSubmitting = ref(false);
const noteContent = ref("");
async function submitNote() {
    if (!noteContent.value) return;
    const session = sessionRef.value;
    if (!session) {
        alert("You are not logged in!");
        return;
    }
    isSubmitting.value = true;

    const note = {
        content: noteContent.value,
        published: Date.now(),
        to: undefined,
        inReplyTo: undefined,
    } as const;

    if (props.inReplyTo) {
        await graffiti.post<ReturnType<typeof noteSchema>>(
            {
                value: {
                    ...note,
                    inReplyTo: props.inReplyTo,
                    isNotQuote: true,
                },
                channels: [props.inReplyTo, session.actor],
            },
            session,
        );
    } else if (props.to) {
        await graffiti.post<ReturnType<typeof noteSchema>>(
            {
                value: {
                    ...note,
                    to: props.to,
                },
                channels: [...props.to, session.actor],
            },
            session,
        );
    } else {
        await graffiti.post<ReturnType<typeof noteSchema>>(
            {
                value: note,
                channels: [session.actor],
            },
            session,
        );
    }

    isSubmitting.value = false;
    noteContent.value = "";
}
</script>

<template>
    <form @submit.prevent="submitNote">
        <textarea
            v-model="noteContent"
            autofocus
            :placeholder="prompt"
            :disabled="isSubmitting"
        />
        <input type="submit" value="post" />
    </form>

    <div class="refresher">
        <button v-if="!isPolling" type="button" @click="pollNotes">
            refresh posts
        </button>
        <button v-else disabled>refreshing...</button>
    </div>
    <ul>
        <template v-for="note in notesSorted" :key="note.url">
            <li
                v-if="
                    (!note.value.isNotQuote ||
                        note.value.inReplyTo === inReplyTo) &&
                    (inReplyTo ||
                        (to?.length
                            ? to.every((actor) =>
                                  note.value.to?.includes(actor),
                              )
                            : actors.includes(note.actor)))
                "
            >
                <Note :note="note" :showInReplyTo="!inReplyTo" />
            </li>
        </template>
    </ul>
</template>

<style>
form {
    margin: 0;
    margin-bottom: 1rem;
}

.refresher {
    padding-top: 0.5rem;
    padding-bottom: 0.5rem;
    margin: 0;
    /* display: flex;
    flex-direction: column;
    align-items: flex; */

    button {
        border: none;
        padding: 0;
    }

    button:hover {
        cursor: pointer;
        background: unset;
        color: inherit;
        text-decoration: underline;
    }
}
</style>
