# syntax=docker/dockerfile:1.4
FROM node:24-alpine3.24@sha256:e67514e5d0f6c46656005e1b693b2ec9d52e80b641307de684d4a015ba7a4eaf AS prepared

WORKDIR /app
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

# Keep the runner's npm CLI, with the same patched tooling as the API toolbox.
COPY npm-toolchain/package.json npm-toolchain/package-lock.json /tmp/locked-npm/
RUN npm ci --prefix /tmp/locked-npm --ignore-scripts --no-audit --no-fund && \
    rm -rf /usr/local/lib/node_modules/npm && \
    cp -a /tmp/locked-npm/node_modules/npm /usr/local/lib/node_modules/npm && rm -rf /tmp/locked-npm && \
    mkdir -p /tmp/npm-patches && \
    for dependency in brace-expansion@5.0.12 undici@6.29.1 http-cache-semantics@4.3.0 \
      glob@11.1.0 tar@7.5.24 minimatch@10.2.4 ip-address@10.3.1 pacote@21.5.1 picomatch@4.0.4; do \
      package="${dependency%@*}"; version="${dependency##*@}"; \
      destination="/usr/local/lib/node_modules/npm/node_modules/$package"; \
      if [ "$package" = picomatch ]; then \
        destination=/usr/local/lib/node_modules/npm/node_modules/tinyglobby/node_modules/picomatch; \
      fi; \
      npm pack "$dependency" --pack-destination /tmp/npm-patches && \
      rm -rf "$destination" && mkdir -p "$destination" && \
      tar -xzf "/tmp/npm-patches/$package-$version.tgz" --strip-components=1 \
        -C "$destination" || exit 1; \
    done && rm -rf /tmp/npm-patches /root/.npm

COPY package.json package-lock.json ./
COPY playwright.config.ts ./
COPY global.setup.ts ./

# Use maintained native browsers/libraries instead of Debian's unfixed packages.
# Preserve both full Chromium and the headless shell, plus video recording.
# Security: pin libexpat 2.11.0-r0 — fixes HIGH CVE-2026-117610 / CVE-2026-118370
# and replaces removed 2.10.0-r0 pin in Alpine v3.24.
# chromium pins refreshed to 156.0.8078.79-r0: 155.0.8059.84-r0 left the v3.24
# repo, so any rebuild of this image (new E2E_VERSION) fails to resolve otherwise.
# zlib 1.4-r0 replaces the removed 1.3.2-r1 security fix in the v3.24 repository.
# musl 1.2.6-r5 replaces the removed 1.2.6-r3 pin in Alpine v3.24, which fixed
# HIGH CVE-2026-107891 in the pinned base's libc and utilities.
# Security: pin libxslt 1.1.43-r4 — fixes HIGH CVE-2026-87636 / CVE-2026-9947
# flagged by Trivy on 1.1.43-r3 (FixedVersion 1.1.43-r4 in Alpine v3.24).
# Security: pin libfontenc 1.1.10-r0 (CVE-2026-109908) and libxml2 2.13.9-r5
# (CVE-2026-11979, CVE-2026-86138, CVE-2026-86139, CVE-2026-86140, CVE-2026-86142,
# CVE-2026-86143, CVE-2026-86144) — fixes HIGH findings in Alpine v3.24.
# libcrypto3/libssl3 3.5.10-r0 and chromium/chromium-headless-shell 158.0.8127.107-r0
# replace removed 3.5.9-r0 / 156.0.8078.79-r0 / 158.0.8127.36-r0 pins in Alpine v3.24.
# 3.5.10-r0 fixes HIGH CVE-2026-107494 / CVE-2026-124709 and satisfies the
# busybox 1.37.0-r35 dependency below (built against patched OpenSSL).
# BusyBox 1.37.0-r35 fixes CVE-2026-124747 on Alpine 3.24. Keep all three packages in sync.
# Security: pin ffmpeg 8.1.4-r0 — fixes CRITICAL CVE-2026-135736 and HIGH
# CVE-2026-125202, -125204, -125213, -125229, -125233, -125250, -135723,
# -135739, -135743 (FixedVersion 8.1.4-r0 for all 10 ffmpeg CVEs; the
# libavcodec/libavdevice/libavfilter/libavformat/libavutil/libswresample/
# libswscale sub-packages resolve to the same 8.1.4-r0 in Alpine v3.24).
# Security: sqlite-libs 3.54.1-r2 replaces the removed 3.54.1-r1 pin, which fixed
# HIGH CVE-2026-119586 and includes
# the 3.54.1-r0 fixes for CVE-2026-119373, -119374 and -119379.
# Security: glib 2.88.4-r1 fixes CRITICAL CVE-2026-58016 in Alpine v3.24.
RUN npm ci --legacy-peer-deps --ignore-scripts && \
    apk add --no-cache musl=1.2.6-r5 musl-utils=1.2.6-r5 libcrypto3=3.5.10-r0 libssl3=3.5.10-r0 chromium=158.0.8127.107-r0 \
      chromium-headless-shell=158.0.8127.107-r0 ffmpeg=8.1.4-r0 libexpat=2.11.0-r0 zlib=1.4-r0 libxslt=1.1.43-r4 \
      libfontenc=1.1.10-r0 libxml2=2.13.9-r5 busybox=1.37.0-r35 busybox-binsh=1.37.0-r35 ssl_client=1.37.0-r35 \
      sqlite-libs=3.54.1-r2 glib=2.88.4-r1 && \
    node -e 'const fs=require("node:fs"),path=require("node:path"); const {registry}=require("playwright-core/lib/coreBundle").registry; for(const [name,binary] of [["chromium","/usr/bin/chromium"],["chromium-headless-shell","/usr/bin/chromium-headless-shell"],["ffmpeg","/usr/bin/ffmpeg"]]){const executable=registry.findExecutable(name).executablePath(); fs.mkdirSync(path.dirname(executable),{recursive:true}); fs.symlinkSync(binary,executable); console.log(name,executable,"->",binary);}' && \
    node --input-type=module -e 'import {chromium} from "playwright"; import assert from "node:assert/strict"; import {stat} from "node:fs/promises"; for(const channel of [undefined,"chromium"]){const browser=await chromium.launch({channel}); console.log("Qualified Chromium:",channel??"headless shell",browser.version()); const context=await browser.newContext({recordVideo:{dir:"/tmp/browser-probe"}}); const page=await context.newPage(); await page.setContent("<title>BR78 browser probe</title><main style=\"background:#246;color:white;padding:40px\">BR78 browser probe</main>"); assert.equal(await page.title(),"BR78 browser probe"); await page.waitForFunction(()=>performance.getEntriesByName("first-contentful-paint").length>0,undefined,{timeout:2000}); const png=await page.screenshot({path:"/tmp/browser-probe.png"}); assert.equal(png.subarray(0,8).toString("hex"),"89504e470d0a1a0a"); const video=page.video(); await context.close(); assert.ok((await stat(await video.path())).size>0); await browser.close();}' && \
    rm -rf /root/.npm /tmp/*

# Flatten the prepared filesystem so removed packages/download caches are absent
# from transported layers. Keep apk metadata for the existing container scanner.
FROM scratch AS base
COPY --from=prepared / /
ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
WORKDIR /app

CMD ["npm", "run", "test"]
