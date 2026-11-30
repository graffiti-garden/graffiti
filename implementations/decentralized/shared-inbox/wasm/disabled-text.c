/* Graffiti uses only equality and numeric range. Keep upstream's optional
 * substring, prefix and suffix implementation out of the browser binary. */
#include "mc-text-search-str-encode-private.h"

mc_str_encode_sets_t *mc_text_search_str_encode(const mc_FLE2TextSearchInsertSpec_t *spec,
                                                mongocrypt_status_t *status) {
    mongocrypt_status_set(status, MONGOCRYPT_STATUS_ERROR_CLIENT, 1, "Text search is unavailable", -1);
    return NULL;
}

bool mc_text_search_str_query(const mc_FLE2TextSearchInsertSpec_t *spec, _mongocrypt_buffer_t *out,
                              mongocrypt_status_t *status) {
    mongocrypt_status_set(status, MONGOCRYPT_STATUS_ERROR_CLIENT, 1, "Text search is unavailable", -1);
    return false;
}

void mc_str_encode_sets_destroy(mc_str_encode_sets_t *sets) {
    /* This build never constructs a text-search encoding. */
    BSON_ASSERT(sets == NULL);
}
