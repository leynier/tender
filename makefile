SHELL := /usr/bin/bash
.DEFAULT_GOAL := help
-include .env
API = http://$(TENDER_BIND_IP):$(or $(TENDER_API_PORT),47790)
UNIT = /etc/systemd/system/tender.service
RENDERED = .tender.service.rendered

.PHONY: help status check build repair deploy install-unit install-cert-timer cert logs secrets test typecheck gen
help:
	@printf '%s\n' \
	  'make status        Docker and systemd status' \
	  'make check         Probe /healthz' \
	  'make build         Build the image with resource limits' \
	  'make deploy        build, then repair' \
	  'make repair        Restart through systemd (sudo) and check' \
	  'make install-unit  Render and install the systemd unit (sudo)' \
	  'make secrets       Create the API token if missing' \
	  'make cert          Get or renew the HTTPS certificate now' \
	  'make install-cert-timer  Renew the certificate daily (sudo)' \
	  'make logs          Follow the daemon log' \
	  'make test / typecheck / gen'

status:
	docker compose ps
	systemctl status --no-pager tender.service

check:
	curl --fail --silent --show-error --connect-timeout 3 --max-time 10 --noproxy '*' $(API)/healthz
	@printf '\n%s\n' '[OK] tender responds.'

build:
	TENDER_COMMIT=$$(git rev-parse --short HEAD) flock /tmp/tender-build.lock systemd-run --user --scope -q -p MemoryMax=8G -p MemorySwapMax=0 timeout 900 docker compose build tender

deploy: build repair

repair:
	@printf '%s\n' '[i] Restarting tender through systemd and checking...'
	sudo /usr/bin/systemctl restart tender.service
	/usr/bin/make -C "$(CURDIR)" check

install-unit:
	@test -n "$(TENDER_BIND_IP)" || { echo 'set TENDER_BIND_IP in .env' >&2; exit 1; }
	sed -e 's|@USER@|$(shell id -un)|g' -e 's|@DIR@|$(CURDIR)|g' -e 's|@BIND_IP@|$(TENDER_BIND_IP)|g' \
	    -e 's|@API_PORT@|$(or $(TENDER_API_PORT),47790)|g' \
	    -e 's|@AFTER@|$(shell systemctl list-unit-files netbird.service >/dev/null 2>&1 && echo netbird.service)|g' \
	    deploy/tender.service.in > $(RENDERED)
	sudo install -m 644 $(RENDERED) $(UNIT)
	sudo systemctl daemon-reload
	sudo systemctl enable tender.service

cert:
	bash deploy/renew-cert.sh

install-cert-timer:
	sed -e 's|@USER@|$(shell id -un)|g' -e 's|@DIR@|$(CURDIR)|g' deploy/tender-cert.service.in > $(RENDERED).cert
	sudo install -m 644 $(RENDERED).cert /etc/systemd/system/tender-cert.service
	sudo install -m 644 deploy/tender-cert.timer /etc/systemd/system/tender-cert.timer
	sudo systemctl daemon-reload
	sudo systemctl enable --now tender-cert.timer

secrets:
	@test -n "$(TENDER_SECRETS_HOST_DIR)" || { echo 'set TENDER_SECRETS_HOST_DIR in .env' >&2; exit 1; }
	@install -d -m 700 "$(TENDER_SECRETS_HOST_DIR)"
	@test -s "$(TENDER_SECRETS_HOST_DIR)/api-token" || { umask 077; openssl rand -base64 32 | tr -d '\n=' | tr '+/' '-_' > "$(TENDER_SECRETS_HOST_DIR)/api-token"; echo 'created api-token'; }
	@if [ ! -s "$(TENDER_SECRETS_HOST_DIR)/boat-api-key" ] && [ ! -s "$(TENDER_SECRETS_HOST_DIR)/instabox-api-key" ]; then echo 'missing boat-api-key or instabox-api-key'; fi
	@for f in netbird-setup-key ccs-token; do test -s "$(TENDER_SECRETS_HOST_DIR)/$$f" || echo "missing $$f"; done

logs:
	docker compose logs --follow --tail 100 tender

test:
	pnpm vitest run

typecheck:
	pnpm tsc --noEmit

gen:
	node scripts/gen-rpc.mjs
