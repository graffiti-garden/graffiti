# Upstream also declares shared targets. Only the static archives are built.
set_property(GLOBAL PROPERTY TARGET_SUPPORTS_SHARED_LIBS TRUE)

# This adapter accepts only Indexed and Range. Exclude the preview text search
# implementation and its separately licensed Unicode folding tables entirely.
if(CMAKE_CURRENT_SOURCE_DIR STREQUAL CMAKE_SOURCE_DIR)
  function(omit_text_search)
    get_target_property(files mongocrypt_static SOURCES)
    list(FILTER files EXCLUDE REGEX "/unicode/|mc-text-search-str-encode[.]c$")
    set_property(TARGET mongocrypt_static PROPERTY SOURCES "${files}")
    target_sources(mongocrypt_static PRIVATE "${CMAKE_CURRENT_FUNCTION_LIST_DIR}/disabled-text.c")
    target_include_directories(mongocrypt_static PRIVATE "${CMAKE_SOURCE_DIR}/src")
  endfunction()
  cmake_language(DEFER CALL omit_text_search)
endif()
