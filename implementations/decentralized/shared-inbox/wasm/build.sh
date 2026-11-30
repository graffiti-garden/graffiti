#!/usr/bin/env bash
# Rebuild the lazy browser module from unmodified, release-pinned MongoDB C sources.
set -euo pipefail
adapter=$(cd "$(dirname "$0")" && pwd)
vendor="$adapter/../../client/vendor"
staging=${1:-$(mktemp -d)}
mkdir -p "$staging"
staging=$(cd "$staging" && pwd)
crypt="$staging/libmongocrypt"
bson="$staging/mongo-c-driver"
build="$staging/wasm-mongo-build"
source_at() {
  local dir=$1 project=$2 tag=$3 commit=$4
  if [[ ! -d "$dir/.git" ]]; then git clone --quiet --depth 1 --branch "$tag" "https://github.com/mongodb/$project.git" "$dir"; fi
  [[ $(git -C "$dir" rev-parse HEAD) == "$commit" ]] || { echo "Wrong $project revision" >&2; exit 1; }
}
source_at "$crypt" libmongocrypt 1.21.2 99eafb4d2717d989b8215193f1772492bbc7684a
source_at "$bson" mongo-c-driver 2.5.6 61049c015af6f23630e3cb2ff9419fd12be842a1
emcc --version | grep -F '4.0.23' >/dev/null || { echo 'Activate Emscripten 4.0.23 first' >&2; exit 1; }
# Map source paths embedded in upstream diagnostics to reproducible public names.
flags="-Oz -DNDEBUG -flto -ffile-prefix-map=$staging=/build -ffile-prefix-map=$adapter=/adapter -ffile-prefix-map=$EMSDK=/emsdk"
emcmake cmake -S "$crypt" -B "$build" -DCMAKE_BUILD_TYPE=MinSizeRel \
  -DCMAKE_PROJECT_INCLUDE="$adapter/static-targets.cmake" -DMONGOCRYPT_MONGOC_DIR="$bson" \
  -DCMAKE_C_FLAGS_MINSIZEREL="$flags" -DENABLE_MONGOC=OFF -DENABLE_SHARED=ON \
  -DENABLE_ONLINE_TESTS=OFF -DBUILD_TESTING=OFF -DDISABLE_NATIVE_CRYPTO=ON \
  -DMONGOCRYPT_ENABLE_DECIMAL128=OFF -DENABLE_AUTOMATIC_INIT_AND_CLEANUP=OFF -DENABLE_PIC=OFF
cmake --build "$build" --target mongocrypt_static bson_static --parallel
if emar t "$build/libmongocrypt-static.a" | grep -E '(fold[.]c|fold-map[.]c|mc-text-search-str-encode[.]c)' >/dev/null; then
  echo "Unexpected text-search object in the browser archive" >&2
  exit 1
fi
emcc -Oz -flto "-ffile-prefix-map=$adapter=/adapter" -I "$crypt/src" -I "$build/src" "$adapter/explicit.c" \
  "$build/libmongocrypt-static.a" "$build/_mongo-c-driver/src/libbson/libbson-static-for-libmongocrypt.a" \
  "$build/kms-message/libkms_message-static.a" -Wl,--wrap=clock_gettime \
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=web,worker -sSINGLE_FILE=1 -sFILESYSTEM=0 \
  -sALLOW_MEMORY_GROWTH=1 -sDYNAMIC_EXECUTION=0 -sMALLOC=emmalloc \
  '-sEXPORTED_FUNCTIONS=["_malloc","_free"]' '-sEXPORTED_RUNTIME_METHODS=["HEAPU8","UTF8ToString"]' \
  -o "$vendor/libmongocrypt.mjs"
