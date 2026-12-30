.PHONY: install start stop status test smoke

install:
	$(MAKE) -C native build

start stop status:
	@sh native/service.sh $@

test:
	$(MAKE) -C native test
	node --test pi/test.mjs pi/neuralyzer.test.mjs

smoke:
	node --test tests/provider.mjs
	node pi/smoke.mjs
