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

## Known limits

The race result is probabilistic; each stress run also produced about 40 to 48 TOOL_ERROR and 7 to 12
WRITE_APPLIED_UNVERIFIED results that were not broken down. Overwrite-of-existing races are out of scope.
Keeping freshness records across a forced slot reset is verified by code reading only. The python3 helper is
aarch64-only.
