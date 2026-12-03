.DEFAULT_GOAL := help
.NOTPARALLEL:
SHELL := /bin/bash

PNPM := pnpm

.PHONY: help  ## Show this help
help:
	@awk 'BEGIN {FS = "  ## "} \
	  /^##@/ { printf "\n%s\n", substr($$0, 5); next } \
	  /^\.PHONY: [a-zA-Z0-9_-]+  ## / { sub(/^\.PHONY: /, "", $$1); printf "  %-12s %s\n", $$1, $$2 }' $(MAKEFILE_LIST)

##@ Setup

.PHONY: install  ## Install the dependencies, updating pnpm-lock.yaml if package.json moved
install:
	$(PNPM) install

.PHONY: sync  ## Install exactly what pnpm-lock.yaml names, and fail if it disagrees with package.json
sync:
	$(PNPM) install --frozen-lockfile

##@ The gate

.PHONY: verify  ## Lint, type check, boundaries, knip, tests, build, and the pack test, fastest first
verify: lint typecheck boundaries knip test build pack-test

.PHONY: lint  ## Biome and oxlint, reporting only
lint:
	$(PNPM) run lint
	$(PNPM) run lint:oxlint

.PHONY: lint-fix  ## Apply every fix oxlint and Biome can make, in place
lint-fix:
	$(PNPM) run lint:fix

.PHONY: format  ## Apply every fix Biome can make, in place
format:
	$(PNPM) run format

.PHONY: typecheck  ## Type check the sources, the tests and the scripts
typecheck:
	$(PNPM) run typecheck

.PHONY: boundaries  ## Read the imports of src/ against .dependency-cruiser.mjs, and fail on each one a rule forbids
boundaries:
	$(PNPM) run boundaries

.PHONY: knip  ## Refuse unused files, exports and dependencies
knip:
	$(PNPM) run knip

.PHONY: test  ## Run the vitest suites once
test:
	$(PNPM) run test

##@ The package

.PHONY: build  ## Write dist/ from src/: JavaScript and declarations, ESM only
build:
	$(PNPM) run build

.PHONY: pack-test  ## Pack the built package, install the tarball with its peers into a temp folder, then import every export, type-check a consumer file, run service-kit --help and each command's --help, and run publint and Are The Types Wrong on it. Run build first
pack-test:
	$(PNPM) run pack:test

##@ Formal models

.PHONY: formal  ## Model-check formal/EventDelivery.tla, formal/Rebuild.tla and formal/ContractGates.tla with TLC, then show each invariant fail on a broken copy. Needs Java. The first run downloads tla2tools.jar and checks its SHA-256
formal:
	formal/check.sh
	formal/variants.sh

##@ Mutation testing

.PHONY: mutation  ## Mutation test the kit files stryker.config.json lists with StrykerJS, failing under a score of 90. Slow
mutation:
	$(PNPM) run mutate

##@ Housekeeping

.PHONY: clean  ## Remove the build and test output, keeping node_modules
clean:
	rm -rf dist coverage reports .stryker-tmp
