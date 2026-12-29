ROOT := $(abspath ..)
LOCAL := $(ROOT)/.local
ENGINE := $(HOME)/dev/oss/privacy-filter.cpp
CMAKE := env UV_CACHE_DIR=$(LOCAL)/uv-cache uvx --from cmake==3.31.6 cmake
REV := 3b87bf8793f440a20fe8b2dcd00f6f27e3bfd69d
GGML_REV := 3af5f5760e19a96427f5f7a93b79cbdf3d4b265b

.PHONY: build
build:
	@test "$$(git -C '$(ENGINE)' rev-parse HEAD 2>/dev/null)" = '$(REV)' || { echo 'privacy-filter.cpp checkout is missing or not at $(REV); see native/README.md' >&2; exit 1; }
	@test "$$(git -C '$(ENGINE)/ggml' rev-parse HEAD 2>/dev/null)" = '$(GGML_REV)' || { echo 'ggml submodule is missing or not at $(GGML_REV)' >&2; exit 1; }
	@test "$$(blood -V)" = 'blood 0.0.25 (store vintage #e480e909)' || { echo 'Blood 0.0.25 vintage #e480e909 required' >&2; exit 1; }
	mkdir -p '$(LOCAL)/blood-package'
	$(CMAKE) -S '$(ENGINE)' -B '$(LOCAL)/pf-build' -DCMAKE_BUILD_TYPE=Release -DPF_BUILD_TESTS=OFF -DPF_BUILD_TOOLS=OFF -DBUILD_SHARED_LIBS=OFF -DGGML_METAL=ON
	$(CMAKE) --build '$(LOCAL)/pf-build' --parallel 3
	clang -c '$(ROOT)/native/detector.c' -I '$(ENGINE)/include' -o '$(LOCAL)/detector.o'
	clang++ -dynamiclib -o '$(LOCAL)/blood-package/libdetector.dylib' '$(LOCAL)/detector.o' '$(LOCAL)/pf-build/libpf.a' '$(LOCAL)/pf-build/ggml/src/libggml.a' '$(LOCAL)/pf-build/ggml/src/libggml-cpu.a' '$(LOCAL)/pf-build/ggml/src/ggml-blas/libggml-blas.a' '$(LOCAL)/pf-build/ggml/src/ggml-metal/libggml-metal.a' '$(LOCAL)/pf-build/ggml/src/libggml-base.a' -framework Foundation -framework Metal -framework MetalKit -framework Accelerate -framework CoreGraphics -framework QuartzCore -Wl,-install_name,@loader_path/blood-package/libdetector.dylib
	cp '$(ROOT)/native/main.blood' '$(ROOT)/native/package.blood' '$(LOCAL)/blood-package/'
	cd '$(LOCAL)/blood-package' && blood build native.main --release -o ../detect
