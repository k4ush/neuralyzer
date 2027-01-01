export MACOSX_DEPLOYMENT_TARGET := 15.0
LOCAL := ../.local
CMAKE := $(LOCAL)/cmake/CMake.app/Contents/bin/cmake
BUILD := $(LOCAL)/engine-build
GGML := $(BUILD)/ggml/src
BLOOD := $(LOCAL)/blood-package
FLAGS := -O2 -std=c++17 -I$(LOCAL)/engine/include -I$(LOCAL)/engine/src -I$(LOCAL)/engine/ggml/include -I$(LOCAL)/include
LIBS := $(BUILD)/libpf.a $(GGML)/libggml.a $(GGML)/libggml-cpu.a \
        $(GGML)/ggml-blas/libggml-blas.a $(GGML)/ggml-metal/libggml-metal.a $(GGML)/libggml-base.a
FRAMEWORKS := -framework Foundation -framework Metal -framework MetalKit \
              -framework Accelerate -framework CoreGraphics -framework QuartzCore

.PHONY: build test
build:
	sh install.sh
	mkdir -p $(BLOOD)
	$(CMAKE) -S $(LOCAL)/engine -B $(BUILD) -DCMAKE_BUILD_TYPE=Release \
	    -DCMAKE_OSX_DEPLOYMENT_TARGET=15.0 -DPF_BUILD_TESTS=OFF -DPF_BUILD_TOOLS=OFF \
	    -DBUILD_SHARED_LIBS=OFF -DGGML_METAL=ON
	$(CMAKE) --build $(BUILD) --parallel 3
	clang -c detector.c -I$(LOCAL)/engine/include -o $(LOCAL)/detector.o
	clang++ $(FLAGS) -dynamiclib -o $(BLOOD)/libdetector.dylib $(LOCAL)/detector.o \
	    detection.cpp sessions.cpp http_server.cpp $(LIBS) $(FRAMEWORKS) \
	    -Wl,-install_name,@loader_path/blood-package/libdetector.dylib
	strip -x $(BLOOD)/libdetector.dylib
	cp main.blood package.blood $(BLOOD)/
	cd $(BLOOD) && blood build native.main --release -o ../detect

test:
	clang++ $(FLAGS) sessions.cpp session_test.cpp -o $(LOCAL)/session_test
	$(LOCAL)/session_test
	clang++ $(FLAGS) detection.cpp detection_test.cpp $(LIBS) $(FRAMEWORKS) -o $(LOCAL)/detection_test
	$(LOCAL)/detection_test
	clang -O2 -I$(LOCAL)/engine/include detector.c detector_test.c -o $(LOCAL)/detector_test
	$(LOCAL)/detector_test
	clang++ $(FLAGS) http_server.cpp detection.cpp sessions.cpp http_server_test.cpp $(LIBS) $(FRAMEWORKS) -o $(LOCAL)/http_server_test
	$(LOCAL)/http_server_test
