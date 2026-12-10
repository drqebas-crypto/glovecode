# Review and test summary (draft for owner review)

A summary of findings, limits and dates. It does not include the reviewers' raw messages or operational logs.

## Method

Each phase was built in the single overlay file, typechecked, run against regression and stress scripts on
the target host, and reviewed by an external LLM reviewer (a Gemini model) and a second independent reviewer
before installation. The owner ordered the installs of 2H and 2I.

## 9 December 2026

- Version 2H was reviewed and installed. In the review of 2H, the stress test (400 racing writes) showed that a
  symlink planted at a new-file name could redirect the write to an existing in-workspace file that had never been
  read. Writes outside the workspace were refused.
- Version 2I fixes it: new-file creation is keyed by the requested path, the parent is resolved and checked,
  and the file is opened with O_CREAT|O_EXCL|O_NOFOLLOW on the unresolved name. Three runs of the same stress
  on 2I kept the victim file intact (the exclusive-create check fired 59, 49 and 50 times); on 2H the same
  script changed it. Both reviewers approved 2I. It was installed the same day and the installed binary's hash
  was checked against the reviewed one.
- After install: 2E2 suite 109 pass and 2 expected failures (two spec reversals); the live stress run kept the
  victim file intact.

## 10 December 2026

- The python3 helper was ported to x86_64 (compile-time architecture select, x32 kill, `-DHANDS_PYTHON`).
  The external LLM reviewer approved the plan with three conditions: guard each architecture-specific syscall with
  `#ifdef`, require an absolute python path and fail closed otherwise, and add an x86_64 probe test. All three are in.
- Tested: the port compiles clean under `-Wall -Wextra -Werror` on aarch64 and passes the probe there. Not yet tested:
  the x86_64 build and the x32 probe (the reference host is aarch64). A CI workflow runs both on an x86_64 runner.
  Pre-CI evidence (second-hand, not reproduced by us): an independent build and probe run on x86_64 (Ubuntu 22.04, gcc 11.4.0, Python 3.10.12) built with zero warnings, ran python normally, blocked a socket call, and killed an x32-ABI socket call with SIGSYS (exit code 159). It ran inside a user namespace with tmpfs over /tmp, /var/tmp and /dev/shm, as the caller rather than via sudo and the hands_py user, so it is not the production setup. CI remains the first run of the full path.
- The test scripts were parameterized (no host paths). Against the installed 2I binary they reproduce the earlier
  result on aarch64: 2E2 shell policy with the two out-of-date expectations updated, 2F, 2G, 2H and 2I suites run through.

## Known limits

The race result is probabilistic; each stress run also produced about 40 to 48 TOOL_ERROR and 7 to 12
WRITE_APPLIED_UNVERIFIED results that were not broken down. Overwrite-of-existing races are out of scope.
Keeping freshness records across a forced slot reset is verified by code reading only. The python3 helper is built for
aarch64 and x86_64; only aarch64 has been run so far (see above).
