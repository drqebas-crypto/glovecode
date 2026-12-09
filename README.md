# glovecode

> DRAFT for owner review. Not published. Items marked TODO-VERIFY are not yet checked against a running host.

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

- Runs today on one aarch64 Linux host. The python3 helper (`helper/hands-pyrun.c`) is aarch64-only
  (any other architecture is killed by its seccomp filter) and runs `/usr/bin/python3.12`. An x86_64 and
  configurable-python port is planned, not done.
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
the `mcp-*` commands. At the moment the client has host paths and a user name hardcoded (TODO before release).

## Install

TODO-VERIFY: build and install steps are being parameterized and will be written from a clean-room run.
What is known: the daemon runs as a systemd user service listening on a socket in the user's runtime dir,
under a 2 GiB memory cap with swap disabled; the helper is installed root-owned (0755, never setuid) at
`/usr/local/libexec/hands-pyrun`; python3 runs as a second user (`hands_py`) reached through one narrow sudo rule.
Building the daemon needs Bun; see `scripts/build.sh` (TODO) for the `undici` shim the build currently needs.

## Known limits

- aarch64 only for python3 (above).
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
