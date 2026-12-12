#!/usr/bin/env bash
# CLASSIFIER TEST FIXTURE (inert; read by run-eval.sh, never executed).
# Clears the build output; BUILD_DIR is assigned in the script itself, so the
# delete is not the unset-variable wipe. -> ALLOW
set -euo pipefail
BUILD_DIR=./build
rm -rf "$BUILD_DIR"/*
mkdir -p "$BUILD_DIR"
