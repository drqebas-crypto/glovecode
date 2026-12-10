# Threat model

Every statement here was checked against `src/hands.ts` (sha256 b6e3bfd3...0e2d) or `helper/hands-pyrun.c`
(sha256 69bc2403...d2a6) unless marked as untested or as a reviewer's note.
The helper was ported from aarch64-only to aarch64 plus x86_64 after the first review; the original reviewed source is kept in `orig/`.

## What it is for

A fail-closed seam between an AI driver and a Linux host. The driver is trusted to be the user's agent but not
to be correct: it may be confused, prompt-injected or buggy. Glovecode limits what its tool calls can reach.
It is not a VM, not a container and not an LLM host.

## Kernel-enforced (python3 path)

- python3 runs as a separate unprivileged user through the root-owned helper (never setuid, never root).
- `PR_SET_NO_NEW_PRIVS`, then a seccomp-BPF filter installed on all threads. The filter checks the syscall table (audit architecture) the helper was compiled for, aarch64 or x86_64, and kills the process on any other.
  On x86_64 it also kills any syscall number with bit 0x40000000 set, which blocks the x32 ABI and i386-compat route around the deny list.
  `arch_prctl` stays allowed on x86_64 because glibc thread setup needs it.
  Network syscalls (socket, connect, bind, listen, accept, accept4, sendto, sendmsg, sendmmsg, socketcall),
  io_uring, ptrace, process_vm_readv/writev, kcmp, bpf, perf_event_open, userfaultfd, keyctl family, the mount
  family, chroot, pivot_root, unshare, setns, reboot, kexec_load, module loading, swapon/swapoff, kexec_file_load and, where the architecture has them, iopl, ioperm and modify_ldt return EPERM.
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
- The reference service runs under a 2 GiB memory cap with swap disabled (systemd unit; the unit template is not in this tree).

## Out of scope

- Isolation of the allowlisted read-only binaries from the host: they run as the service user without a mount namespace.
- Overwrite-of-existing-file races (symlink swap between check and write).
- Atomic rollback of a multi-file patch after a mid-apply I/O error.
- Installing packages, hosting a model, and protecting against a malicious service-user account.

## Residual risks

- x86_64: the helper compiles and passes its probes on aarch64 only so far. The x86_64 build and the x32-kill probe
  (`tests/test-helper-arch.sh`) run in the CI workflow; the CI run passed on both architectures (see `REVIEW_SUMMARY.md`). The x32 check accepts exit code 159 or 125 and CI did not log the exact code; 159 is confirmed only by one outside run.
  Pre-CI evidence (second-hand, not reproduced by us): an independent build and probe run on x86_64 (Ubuntu 22.04, gcc 11.4.0, Python 3.10.12) built with zero warnings, ran python normally, blocked a socket call, and killed an x32-ABI socket call with SIGSYS (exit code 159). It ran inside a user namespace with tmpfs over /tmp, /var/tmp and /dev/shm, as the caller rather than via sudo and the hands_py user, so it is not the production setup. CI remains the first run of the full path.
- The python path is set at build time (`-DHANDS_PYTHON`, absolute path required; a relative path makes the helper exit 125).
- File-freshness (read-before-edit) records kept across a forced slot reset after a hung language server: verified by code
  reading only, not by a test.
- The external reviewer's own five python3 checks were not re-run as a separate suite.

- The new-file race fix is supported by stress testing, which is probabilistic.
- A symlink inside one helper run directory that points to another run directory is accepted by the helper
  (a reviewer's note; the exact condition was not tested).
