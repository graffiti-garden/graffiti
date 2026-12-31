<template>
    <h1 id="login-title">Welcome to {{ host }}</h1>
    <h2>
        A
        <a href="https://graffiti.garden" target="_blank">Graffiti</a>
        Provider
    </h2>
</template>

<script setup lang="ts">
const host = window.location.host;
</script>
