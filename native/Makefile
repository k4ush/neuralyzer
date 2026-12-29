ROOT := $(abspath ..)
LOCAL := $(ROOT)/.local

.PHONY: build
build:
	@xcrun -find metal >/dev/null || { echo 'Metal compiler not found in the selected developer tools' >&2; exit 1; }
	@mkdir -p $(LOCAL)/swift-cache $(LOCAL)/swift-config $(LOCAL)/swift-security
	swift build --package-path . --scratch-path $(LOCAL)/swift-build --cache-path $(LOCAL)/swift-cache --config-path $(LOCAL)/swift-config --security-path $(LOCAL)/swift-security -c release -j 3 --product Detect
	cp $(LOCAL)/swift-build/release/Detect $(LOCAL)/detect
