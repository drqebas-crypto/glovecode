# Threat model (draft for owner review)

Every statement here was checked against `src/hands.ts` (sha256 b6e3bfd3...0e2d) or `helper/hands-pyrun.c`
(sha256 98fc6817...f49c) unless marked TODO-VERIFY.

## What it is for

A fail-closed seam between an AI driver and a Linux host. The driver is trusted to be the user's agent but not
to be correct: it may be confused, prompt-injected or buggy. Glovecode limits what its tool calls can reach.
It is not a VM, not a container and not an LLM host.

## Kernel-enforced (python3 path)

- python3 runs as a separate unprivileged user through the root-owned helper (never setuid, never root).
- `PR_SET_NO_NEW_PRIVS`, then a seccomp-BPF filter installed on all threads. Any non-aarch64 syscall table is killed.
  Network syscalls (socket, connect, bind, listen, accept, accept4, sendto, sendmsg, sendmmsg, socketcall),
  io_uring, ptrace, process_vm_readv/writev, kcmp, bpf, perf_event_open, userfaultfd, keyctl family, the mount
  family, chroot, pivot_root, unshare, setns, reboot, kexec_load, module loading and swapon/swapoff return EPERM.
  socketpair stays allowed.
- rlimits: CPU 30 s, address space 1 GiB, file size 10 MiB, no core, 128 open files, 64 processes. Cleared
  environment, stdin from /dev/null, fds above 2 closed, umask 077.
- Wall-clock watchdog: SIGTERM, 2 s grace, SIGKILL. Default 15 s, maximum 60 s. Closing the helper's stdin also stops it.
  The whole process group is killed on exit and leftovers are reported (`SHELL_LEFTOVER_KILLED`).
- python3 runs on a throwaway copy of the workspace (at most 2000 files and 20 MiB; dot-directories,
  `node_modules` and `__pycache__` are skipped). Nothing it writes is kept. Stale run directories older than 5 minutes
  are removed at start-up.
- The daemon socket is created mode 0600.

## Daemon policy

- Paths are resolved and must stay inside the workspace (`OUTSIDE_WORKSPACE`).
- Editing an existing file needs a prior read in the same workspace slot and an unchanged on-disk state
  (`EDIT_REQUIRES_READ`, `FILE_MODIFIED_EXTERNALLY`).
- New files are created with O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW on the resolved parent plus the unresolved name,
  so a symlink at that name is refused. Directories are never created (`PARENT_NOT_FOUND`).
- `apply_patch` refuses delete, move, add-on-existing and duplicate paths. Size limits: write 2 MiB, patch 1 MiB,
  grep output 50 KiB.
- `bash` has no shell: one command is parsed into argv and run without `/bin/sh`. Pipes, redirects, `;`, `&&`, `||`,
  `$()`, backticks, globs, env assignments and newlines are rejected. The command must be one of: ls, cat, head, tail,
  wc, sort, uniq, cut, diff, stat, find (no -exec, -delete, -fprint), rg, or read-only git (status, diff, log, show,
  branch, rev-parse, ls-files). python3 is allowed in two forms only: `python3 script.py [args]` and
  `python3 -m unittest|py_compile ...`.
- `webfetch`: GET only; https only (http for loopback); no credentials in the URL; the host is resolved once and
  the connection is pinned to that address; private, loopback, link-local, CGNAT (100.64.0.0/10), metadata,
  multicast, documentation and other non-global ranges are refused, as are non-global IPv6 ranges; at most 5
  redirects, each re-checked; 5 MiB limit, also on decompressed size.
- Not supported by design: task, question, plan, execute, websearch.
- Service runs under a 2 GiB memory cap with swap disabled (systemd unit; TODO-VERIFY after templating).

## Out of scope

- Isolation of the allowlisted read-only binaries from the host: they run as the service user without a mount namespace.
- Overwrite-of-existing-file races (symlink swap between check and write).
- Atomic rollback of a multi-file patch after a mid-apply I/O error.
- Installing packages, hosting a model, and protecting against a malicious service-user account.

## Residual risks

- The new-file race fix is supported by stress testing, which is probabilistic.
- A symlink inside one helper run directory that points to another run directory is accepted by the helper
  (TODO-VERIFY the exact condition before keeping this line; it comes from a review, not from a test).
