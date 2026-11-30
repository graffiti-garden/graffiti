/* Browser adapter for the public libmongocrypt API. Only explicit encryption and
 * locally wrapped data keys are supported. No key request ever goes to a KMS. */
#include <emscripten.h>
#include <mongocrypt.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define API EMSCRIPTEN_KEEPALIVE
static char error_message[512];
API const char *qe_error(void) { return error_message; }

/* The JS binding supplies the same synchronous primitive hooks as the native
 * driver. libmongocrypt implements the complete Indexed and Range protocols. */
EM_JS(int, js_primitive, (int op, void *k, int nk, void *iv, int ni, void *p, int np, void *o, int no), {
    return Module['primitive'](op, HEAPU8.subarray(k,k+nk), HEAPU8.subarray(iv,iv+ni),
                               HEAPU8.subarray(p,p+np), HEAPU8.subarray(o,o+no));
});
static uint8_t *data(mongocrypt_binary_t *b) { return b ? mongocrypt_binary_data(b) : NULL; }
static uint32_t len(mongocrypt_binary_t *b) { return b ? mongocrypt_binary_len(b) : 0; }
static bool primitive(int op, mongocrypt_binary_t *k, mongocrypt_binary_t *iv, mongocrypt_binary_t *in,
                      mongocrypt_binary_t *out, uint32_t *written, mongocrypt_status_t *status) {
    int n = js_primitive(op, data(k), len(k), data(iv), len(iv), data(in), len(in), data(out), len(out));
    if (n < 0 || (uint32_t)n > len(out)) {
        mongocrypt_status_set(status, MONGOCRYPT_STATUS_ERROR_CLIENT, 1, "Browser crypto operation failed", -1);
        return false;
    }
    if (written) *written = (uint32_t)n;
    return true;
}
#define CIPHER(name, op) static bool name(void *ctx, mongocrypt_binary_t *key, mongocrypt_binary_t *iv, \
        mongocrypt_binary_t *in, mongocrypt_binary_t *out, uint32_t *n, mongocrypt_status_t *s) { \
    return primitive(op, key, iv, in, out, n, s); }
CIPHER(cbc_encrypt, 0)
CIPHER(cbc_decrypt, 1)
CIPHER(ctr, 2)
#define MAC(name, op) static bool name(void *ctx, mongocrypt_binary_t *key, mongocrypt_binary_t *in, \
        mongocrypt_binary_t *out, mongocrypt_status_t *s) { return primitive(op, key, NULL, in, out, NULL, s); }
MAC(mac512, 3)
MAC(mac256, 4)
static bool hash256(void *ctx, mongocrypt_binary_t *in, mongocrypt_binary_t *out, mongocrypt_status_t *s) {
    return primitive(5, NULL, NULL, in, out, NULL, s);
}
static bool random_bytes(void *ctx, mongocrypt_binary_t *out, uint32_t count, mongocrypt_status_t *s) {
    return count == len(out) && primitive(6, NULL, NULL, NULL, out, NULL, s);
}
static void remember_error(mongocrypt_t *crypt, mongocrypt_ctx_t *ctx) {
    mongocrypt_status_t *status = mongocrypt_status_new();
    if (ctx) mongocrypt_ctx_status(ctx, status); else mongocrypt_status(crypt, status);
    const char *message = mongocrypt_status_message(status, NULL);
    snprintf(error_message, sizeof(error_message), "%s", message && *message ? message : "Unexpected encryption state");
    mongocrypt_status_destroy(status);
}
API mongocrypt_t *qe_open(uint8_t *wrapping_key) {
    mongocrypt_t *crypt = mongocrypt_new();
    mongocrypt_binary_t *key = mongocrypt_binary_new_from_data(wrapping_key, 96);
    mongocrypt_setopt_bypass_query_analysis(crypt);
    bool ok = mongocrypt_setopt_kms_provider_local(crypt, key)
           && mongocrypt_setopt_crypto_hooks(crypt, cbc_encrypt, cbc_decrypt, random_bytes, mac512, mac256, hash256, NULL)
           && mongocrypt_setopt_aes_256_ctr(crypt, ctr, ctr, NULL) && mongocrypt_init(crypt);
    mongocrypt_binary_destroy(key);
    if (ok) return crypt;
    remember_error(crypt, NULL);
    mongocrypt_destroy(crypt);
    return NULL;
}
API void qe_close(mongocrypt_t *crypt) { mongocrypt_destroy(crypt); }

/* A returned BSON document belongs to the caller. NULL reports a context error. */
static uint8_t *finish(mongocrypt_t *crypt, mongocrypt_ctx_t *ctx, bool ok, mongocrypt_binary_t *key_doc) {
    uint8_t *copy = NULL;
    mongocrypt_binary_t *result = mongocrypt_binary_new();
    if (ok && mongocrypt_ctx_state(ctx) == MONGOCRYPT_CTX_NEED_MONGO_KEYS) {
        ok = key_doc && mongocrypt_ctx_mongo_feed(ctx, key_doc) && mongocrypt_ctx_mongo_done(ctx);
    }
    if (ok && mongocrypt_ctx_state(ctx) == MONGOCRYPT_CTX_READY && mongocrypt_ctx_finalize(ctx, result)) {
        copy = malloc(len(result));
        if (copy) memcpy(copy, data(result), len(result));
        else snprintf(error_message, sizeof(error_message), "Out of memory copying encrypted BSON");
    } else {
        remember_error(crypt, ctx);
    }
    mongocrypt_binary_destroy(result);
    mongocrypt_ctx_destroy(ctx);
    return copy;
}
API uint8_t *qe_create_key(mongocrypt_t *crypt) {
    mongocrypt_ctx_t *ctx = mongocrypt_ctx_new(crypt);
    bool ok = mongocrypt_ctx_setopt_masterkey_local(ctx) && mongocrypt_ctx_datakey_init(ctx);
    return finish(crypt, ctx, ok, NULL);
}
/* mode 0/1 = indexed insert/equality find, mode 2/3 = range insert/range find. */
API uint8_t *qe_transform(mongocrypt_t *crypt, int mode, uint8_t *uuid, uint8_t *key_doc, int key_len,
                          uint8_t *input, int input_len, uint8_t *opts, int opts_len) {
    mongocrypt_ctx_t *ctx = mongocrypt_ctx_new(crypt);
    mongocrypt_binary_t *id = mongocrypt_binary_new_from_data(uuid, 16);
    mongocrypt_binary_t *key = mongocrypt_binary_new_from_data(key_doc, key_len);
    mongocrypt_binary_t *msg = mongocrypt_binary_new_from_data(input, input_len);
    mongocrypt_binary_t *range = mongocrypt_binary_new_from_data(opts, opts_len);
    bool ok = mode >= 0 && mode <= 3 && mongocrypt_ctx_setopt_key_id(ctx, id)
           && mongocrypt_ctx_setopt_algorithm(ctx, mode < 2 ? "Indexed" : "Range", -1)
           && mongocrypt_ctx_setopt_contention_factor(ctx, 0);
    if (ok && mode >= 2) ok = mongocrypt_ctx_setopt_algorithm_range(ctx, range);
    if (ok && mode == 1) ok = mongocrypt_ctx_setopt_query_type(ctx, "equality", -1);
    if (ok && mode == 3) ok = mongocrypt_ctx_setopt_query_type(ctx, "range", -1);
    if (ok) ok = mode == 3 ? mongocrypt_ctx_explicit_encrypt_expression_init(ctx, msg)
                           : mongocrypt_ctx_explicit_encrypt_init(ctx, msg);
    uint8_t *result = finish(crypt, ctx, ok, key);
    mongocrypt_binary_destroy(range);
    mongocrypt_binary_destroy(msg);
    mongocrypt_binary_destroy(key);
    mongocrypt_binary_destroy(id);
    return result;
}

/* Emscripten's libc defines the Linux RAW clock ID, but its POSIX bridge only
 * implements CLOCK_MONOTONIC. This clock is used for the local key cache. */
#include <time.h>
int __real_clock_gettime(clockid_t clock, struct timespec *value);
int __wrap_clock_gettime(clockid_t clock, struct timespec *value) {
    return __real_clock_gettime(clock == CLOCK_MONOTONIC_RAW ? CLOCK_MONOTONIC : clock, value);
}
