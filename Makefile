.PHONY: install start test smoke

install:
	$(MAKE) -C native build

start:
	@NEURALYZER_SERVE=1 .local/detect .local/privacy-filter-nemotron-q8.gguf

test:
	$(MAKE) -C native test
	node --test pi/test.mjs pi/neuralyzer.test.mjs

smoke:
	node --test tests/provider.mjs
	node pi/smoke.mjs
