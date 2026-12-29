.PHONY: install start test
export TIKTOKEN_CACHE_DIR := $(CURDIR)/.local/tokenizer
export HF_HUB_DISABLE_TELEMETRY := 1
export HF_HUB_DISABLE_IMPLICIT_TOKEN := 1
export HF_HOME := $(CURDIR)/.local/huggingface

install:
	uv sync --locked --python 3.13
	.venv/bin/python -m neuralyzer.install

start:
	HF_HUB_OFFLINE=1 .venv/bin/python -m neuralyzer.server

test:
	.venv/bin/python -m unittest discover -s tests
	node --test pi/test.mjs
