#!/bin/sh
# Run from native/. Keep all downloads and extracted dependencies project-local.
set -eu
[ "$(uname -sm)" = "Darwin arm64" ] || { echo "Requires Apple Silicon macOS" >&2; exit 1; }
blood -V | grep -q '^blood 0\.0\.25 ' || { echo "Install Blood 0.0.25 first" >&2; exit 1; }
mkdir -p ../.local/include
cd ../.local

fetch() {
    if [ ! -f "$1" ]; then
        curl -qfLsS --proto '=https' --retry 2 "$3" -o "$1.part"
        echo "$2  $1.part" | shasum -a 256 -c -
        mv "$1.part" "$1"
    else
        echo "$2  $1" | shasum -a 256 -c -
    fi
}

extract() {
    if [ ! -f "$2/.ready" ]; then
        mkdir -p "$2"
        tar -xzf "$1" --strip-components=1 -C "$2"
        touch "$2/.ready"
    fi
}

fetch cmake.tar.gz 330b9514f5112e5ed4fb08b8b05803b776fd9b539a6ae12927d14dcc0ee2ba8d \
    https://github.com/Kitware/CMake/releases/download/v3.31.6/cmake-3.31.6-macos-universal.tar.gz
extract cmake.tar.gz cmake
fetch engine.tar.gz 9a3aafcadd91ae7d685a285a2ffd7a68ad16bd287be1d38b366a0c1e69e27976 \
    https://codeload.github.com/localai-org/privacy-filter.cpp/tar.gz/3b87bf8793f440a20fe8b2dcd00f6f27e3bfd69d
extract engine.tar.gz engine
fetch ggml.tar.gz 8fa6c36abf1456e412906c72ef82267d749e6741e39554932ffac5a6f901ad4f \
    https://codeload.github.com/ggml-org/ggml/tar.gz/3af5f5760e19a96427f5f7a93b79cbdf3d4b265b
extract ggml.tar.gz engine/ggml
fetch include/httplib.h 9e5cafaa227dad5c10e837990a736cecaff03258f50d37067cedeee1dba5d344 \
    https://raw.githubusercontent.com/yhirose/cpp-httplib/v0.28.0/httplib.h
fetch include/json.hpp aaf127c04cb31c406e5b04a63f1ae89369fccde6d8fa7cdda1ed4f32dfc5de63 \
    https://raw.githubusercontent.com/nlohmann/json/v3.12.0/single_include/nlohmann/json.hpp
fetch privacy-filter-nemotron-q8.gguf 2ec11c154e572a2686f4d77e861b7f74e6917e09638fe9bd27156d48bd99e21a \
    https://huggingface.co/LocalAI-io/privacy-filter-nemotron-GGUF/resolve/e634116ac4f395b071e380b083c807895cb3f39f/privacy-filter-nemotron-q8.gguf
