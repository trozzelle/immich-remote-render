.PHONY: install typecheck build test test-unit test-contract test-integration docker-build verify-docker clean

IMMICH_VERSION ?= v4.0.1
IMAGE_TAG ?= immich-remote-renderer:$(IMMICH_VERSION)

install:
	npm install

typecheck:
	npm run typecheck

build:
	npm run build

test:
	npm test

test-unit:
	npm run test:unit

test-contract:
	npm run test:contract

test-integration:
	npm run test:integration

docker-build: build
	docker build -f docker/Dockerfile.renderer --build-arg IMMICH_VERSION=$(IMMICH_VERSION) -t $(IMAGE_TAG) .

verify-docker: docker-build
	node scripts/verify-docker-parity.mjs --image $(IMAGE_TAG) --immich-version $(IMMICH_VERSION)

clean:
	npm run clean
