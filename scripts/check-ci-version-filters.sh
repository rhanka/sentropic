#!/usr/bin/env bash
# Assert that the computed CI lane selection covers every image content-hash
# input (Lot 3, owner decision 19/12, Track 01MA8VM2627DKA09YTE5T9TDR3).
#
# Two independent definitions of "the api/ui changed" coexist:
#   - Makefile  API_VERSION / UI_VERSION / E2E_VERSION -> the deployed image TAG
#   - the computed affected set (scripts/ci/ci-affected-set*.mjs) -> whether
#     publish-*-image RUNS
#
# A hash input that selects no publishing lane means: publish is SKIPPED while
# the hash MOVES, so deploy-preprod pins an image tag that was never built.
# The hand-written dorny filters were replaced by the computed selection; this
# guard now replays the computed selection over the same hash-input inventory
# (Makefile API_VERSION/E2E_VERSION lines, ui-image-version.sh --paths) and
# fails when an input selects neither its lane nor global.
#
# Runs in the `changes` job (always executed, already checked out).

set -euo pipefail

cd "$(dirname "$0")/.."

node scripts/ci/ci-affected-set-guards.mjs --check-version-filters
