#!/bin/sh
# Builds gm_raster.wasm. Needs a clang with the wasm32 target and wasm-ld (or rust-lld); set CC and LD to choose them.
#
# Imports: env.memory, a shared WebAssembly.Memory with at most MAX_PAGES pages (its `maximum` must not be larger).
# Exports:
#   gm_run(cmds, n)             see "Command lists" in glerse/src/gm_raster.h
#   gm_raster_tile(target, tile_x, tile_y, draws, n_draws)
#   __indirect_function_table   add pipelines here: i = table.grow(1); table.set(i, pipeline). gm_draw.pipeline is i.
#                               Each worker has its own instance and table, so use the same indices in all of them.
#   __stack_pointer             each worker must set it to the end of its own stack (aligned to 16) before any call:
#                               all instances start with the same stack. STACK bytes are plenty.
#   __heap_base                 the memory is free from here on.
set -e
cd "$(dirname "$0")"
MAX_PAGES=${MAX_PAGES:-65536}
STACK=${STACK:-65536}
if [ -z "$CC" ]; then
	CC=clang
	for c in /opt/homebrew/opt/llvm/bin/clang /usr/local/opt/llvm/bin/clang; do [ -x "$c" ] && CC=$c && break; done
fi
if [ -z "$LD" ]; then
	if command -v wasm-ld >/dev/null; then LD=wasm-ld
	else LD="$(ls "$(rustc --print sysroot 2>/dev/null)"/lib/rustlib/*/bin/rust-lld 2>/dev/null | head -1) -flavor wasm"; fi
fi
if [ ! -f ../glerse/src/gm_raster.h ]; then echo "glerse/src/gm_raster.h is missing. Run: git submodule update --init" >&2; exit 1; fi
OBJ=$(mktemp -d)
trap 'rm -rf "$OBJ"' EXIT
for f in gm_raster gm_work; do
	"$CC" --target=wasm32 -O3 -msimd128 -mbulk-memory -matomics -mmutable-globals -nostdlib -ffreestanding -Wall -Wno-misleading-indentation -I../glerse/src -c $f.c -o "$OBJ/$f.o"
done
$LD "$OBJ"/*.o -o gm_raster.wasm --no-entry --strip-all --import-memory --shared-memory --max-memory=$((MAX_PAGES * 65536)) \
	-z stack-size="$STACK" --export=gm_run --export=gm_raster_tile --export=__stack_pointer --export=__heap_base --export-table --growable-table
ls -l gm_raster.wasm
