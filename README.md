# glovecode

> Early release, one maintainer, one reference host. Read `docs/THREAT_MODEL.md` and the known limits below before you run it
> on anything you care about. It is not a VM or a container. Limits and untested items are stated plainly in this repository.

A model-less Unix-socket execution daemon for AI agents. It exposes OpenCode's file, search, patch,
LSP-diagnostics, MCP, web-fetch, skill, todo and bash tools, plus a locked-down python3, over a local socket.
It hosts no LLM and calls no model API. Your own agent or orchestrator does the thinking.

It is built for Linux hosts where Docker, KVM and unprivileged user namespaces are not available. Isolation
comes from a separate unprivileged user, a seccomp-BPF filter, resource limits and strict path and argument
policy in the daemon. It is not a VM or container.

`src/hands.ts` (3134 lines) is a single-file overlay built inside a checkout of upstream
[anomalyco/opencode](https://github.com/anomalyco/opencode) v1.19.5 (`UPSTREAM_COMMIT`). It makes no
edits to upstream files.

## Status

- Runs in production on one aarch64 Linux host. The python3 helper (`helper/hands-pyrun.c`) builds for aarch64 and
  x86_64 (any other architecture is a compile error) and execs the python3 set at build time.
- GitHub Actions (`.github/workflows/ci.yml`) builds the helper and the daemon and runs the full test suites on both
  an x86_64 and an aarch64 runner. The runner is a full-sudo VM, so CI proves the build and the tests, not that the
  sudoers rule is narrow. If you fork this, do not trigger the workflow from untrusted pull requests with
  `pull_request_target`.
- The client (`client/hands-client`) is the v2 client and takes its paths from the environment (below).
- Review and test history: see `docs/REVIEW_SUMMARY.md`. Security model: `docs/THREAT_MODEL.md`.
  Error codes: `docs/ERROR_CODES.md`.

## Quickstart (client)

```
hands-client health
hands-client list
hands-client call write --ws demo --create-ws --args-json '{"filePath":"hello.py","content":"print(1)\n"}'
hands-client call bash  --ws demo --args-json '{"command":"python3 hello.py"}'
```

Every run prints valid JSON on stdout. Exit codes: 0 ok, 1 daemon refused (not retryable), 2 daemon error
(retryable, retries used up), 3 client, usage or transport failure. `hands-client` also has `batch`, `evict` and
the `mcp-*` commands. Environment: `HANDS_SOCKET`, `HANDS_WORK_ROOT` (default `~/hands-work`), `HANDS_STATE_DIR` (audit log, default
`~/.local/state/glovecode`), `HANDS_USER` (service user name, used only in the wrong-user error hint).

## Install

Steps 1, 2 and 4 are what CI runs on every push, on a fresh runner. Step 3 (running the daemon under systemd) is not covered by CI.
The scripts are called directly, so they need the executable bit (`chmod +x scripts/*.sh tests/*.sh client/hands-client`) if your checkout lost it.

1. Build: `scripts/build.sh /abs/path/glovecode`. Needs Bun **1.3.4** (Bun 1.3.4 mis-bundles the `undici` re-export in
   `@effect/platform-node`, so `scripts/build-hands.mjs` swaps in a small shim; `hands` never makes an undici call),
   git, and network access to fetch the pinned upstream commit (`UPSTREAM_COMMIT`) into `.upstream/`.
2. Helper: read `scripts/install-helper.sh`, try `scripts/install-helper.sh --print SERVICE_USER`, then run it as root.
   It creates the `hands_py` user, builds and installs the helper root-owned `0755` (never setuid), creates
   `/var/lib/hands-py` (owner SERVICE_USER, group `hands_py`, mode `2710`), and installs a sudoers drop-in
   (`SERVICE_USER ALL=(hands_py) NOPASSWD: /usr/local/libexec/hands-pyrun`) after `visudo -cf`.
3. Run: `glovecode serve --socket /path/to.sock`. A systemd user unit template is not in this tree yet.
   The reference host runs the daemon under a 2 GiB memory cap with swap disabled.
4. Test: `tests/run-all.sh /abs/path/glovecode` (needs the helper, ripgrep, git, python3 and the `.upstream/` checkout from step 1).

## Known limits

- On x86_64 the helper has only been run by CI and in one outside build-and-probe run, not on a long-running production host.
- A symlink planted at a new-file name is refused (O_CREAT|O_EXCL|O_NOFOLLOW). The evidence is stress tests
  (three runs of 400 racing writes kept the victim file intact; the previous version did not), not a proof.
- Overwriting an existing file that is swapped for a symlink between the check and the write is out of scope.
- Keeping file-freshness records across a forced slot reset after a hung language server is verified by code
  reading only.
- A multi-file `apply_patch` that hits an I/O error part way can leave earlier files written
  (`PATCH_APPLIED_UNVERIFIED`).
- `python3 -m py_compile` exits 1 with a permission error on valid files (the copy is read-only); `asyncio.run()`
  does not work (its self-pipe is blocked by the filter).

License: MIT (`LICENSE`). Third-party notices: `THIRD_PARTY_NOTICES.md`.
