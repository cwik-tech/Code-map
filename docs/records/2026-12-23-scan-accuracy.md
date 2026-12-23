# Static scan accuracy on 2026-12-23

## Reference snapshot

The comparison uses the same committed tree for both scans.
The source count rose from 822 to 838 after script discovery.
Of 204 paths under `scripts`, 48 were source files (16 JavaScript and 32 shell).
The test inventory included 153 tests or helpers (96 Bats, 49 JavaScript and eight Bash files).
The remaining three were Markdown, JSON and tabular data.
The scanner found 4,425 definitions in 986 test files, up from 4,420.
The five additions were three conditional tables and two active fixture tests.
These counts measure discovery. They give no evidence of execution.

| Static finding | Before | After |
| --- | ---: | ---: |
| Missing assertions | 681 | 5 |
| Unrecognized test files | 2 | 0 |
| Unresolved local imports | 15 | 0 |
| Undeclared packages | 4 | 0 |
| Fixed waits | 13 | 7 |
| Unused template keys | 15 | 0 |
| Undeclared environment reads | 238 | 248 |
| Unreached functions with failure exits | 118 | 139 |

Of 1,078 Bats cases, 673 had an unknown case body.
Of these, 665 also had visible checks and eight had none.
The other 286 unknown bodies came from JavaScript or TypeScript callbacks.
Five non-Bats cases still lacked visible assertions.
Of the undeclared environment leads, 210 came from test files.

Thirteen apparent dependencies were arguments to Node on standard input.
Two other files imported an absent client under a declared output directory.
A nested npm inventory contained 1,122 packages and supplied type provider evidence for four import sites.
The scanner could establish neither generation nor compiler resolution.

The native Terraform sample had 51 files across 13 directories, 267 supported declarations and 18 local module links.
No supported check found an issue. JSON coverage came from constructed fixtures.
See [support limits](../retrieval.md#terraform-configuration).

## Independent review

Antigravity requested changes on the initial implementation. The review preceded the corrections below.
The reviewer did not repeat the review after the corrections.

### Critical

A package manifest beside a Terraform JSON file let package discovery read the file again, outside the bounded reader.
The collector now excludes Terraform from both metadata paths. The index also excludes Terraform from its generic lockfile reader.
Regression fixtures use a package folder, an oversized file, and symbolic links to harmless targets.

### Important

| Review area | Disposition |
| --- | --- |
| Template quoting | A stack separates quoted arguments from surrounding templates. Complex interpolations still require manual inspection. |
| Completeness | Terraform has a separate row for scanned and skipped configuration. |
| Comparisons | An incomplete module cannot establish that an unmatched finding is new or resolved. An ignored directory cannot establish a missing module. |
| Scripts | Automatic script coverage leaves comparison roots unchanged. Script functions still contribute static test and export leads. |
| Vitest | Mixed property and call modifiers retain the condition and expected failure flag. |
| Playwright | Imported fixture aliases must resolve through a bounded chain of registrations. |
| Bats | Added wrapper, helper, callback, CommonJS, evaluation argument and polling cases. Delegated calls can remain unknown. |
| Nested packages | A broken sibling no longer hides a readable inventory. Version 1 limits apply in subfolders. Hoisted workspace types remain unconfirmed. |
| Environment and loaders | Type names alone cannot trigger missing-key findings. Schema aliases and extensions contribute reads. A required load through a local loader remains eligible for findings. |

### Less important

The JSON reader skips comment properties. The remaining limits include iterator shadowing, indented delimiters in plain heredocs,
comment markers in Prisma literals, discovery order of type provider entries and the root-only lockfile field in run manifests.
