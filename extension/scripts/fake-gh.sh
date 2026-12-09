#!/bin/sh
# Smoke-test only: a fake GitHub CLI, signed in as smoke-user.
case "$1" in
  --version) echo "gh version 9.9.9 (smoke)";;
  auth) echo "github.com"; echo "  ✓ Logged in to github.com account smoke-user (keyring)";;
  repo) echo smoke/repo;;
esac
