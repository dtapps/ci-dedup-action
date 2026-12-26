# ci-dedup (GitHub Action)

[![GitHub Visits](https://visitor-badge.laobi.icu/badge?page_id=github/dtapps/ci-dedup-action)](https://github.com/dtapps/ci-dedup-action) [![GitHub Latest Release](https://img.shields.io/github/v/release/dtapps/ci-dedup-action?style=flat)](https://github.com/dtapps/ci-dedup-action/releases) [![GitHub Time Since Last Release](https://img.shields.io/github/release-date/dtapps/ci-dedup-action)](https://github.com/dtapps/ci-dedup-action) [![GitHub Release Downloads](https://img.shields.io/github/downloads/dtapps/ci-dedup-action/total?logo=github&color=blue)](https://github.com/dtapps/ci-dedup-action) [![GitHub Repository Age](https://img.shields.io/github/created-at/dtapps/ci-dedup-action)](https://github.com/dtapps/ci-dedup-action) [![License](https://img.shields.io/github/license/dtapps/ci-dedup-action?style=flat)](LICENSE)

Skip CI jobs that have already succeeded for the same commit and matrix configuration. A typical use case is eliminating the duplicate build caused by a single PR triggering both `push` and `pull_request` workflows: the run that finishes first leaves a success record, and the later run skips the entire build job.

## Features

- Matches historical runs by commit, branch, workflow file, and expanded matrix job name.
- Cross-event deduplication: `push` and `pull_request` share one dedup key and can see each other's records.
- Job name normalization: the event name in a job name (a trailing `(push)` or `, push` inside parentheses) is ignored automatically.
- Reusable workflow support: under `workflow_call`, GitHub prefixes job names with `<caller job name> / `; pass the callee job name as `job_name` and it will still match.
- Double validation: the historical run must be successful overall **and** the matching matrix job must have succeeded.
- Optional skip-on-failure: set `skip_on_failure: true` to also treat historical `failure` jobs as already executed; by default only `success` matches.
- Safe fallback: when an API query fails, `skip=false` is emitted so CI continues; no job is ever skipped by mistake.
- Traceable: emits `matched_run_id` so you can locate the historical run that matched.

## Quick Start

### Prerequisites

- The token needs `actions: read` permission (the default `${{ github.token }}` already has it; declare it explicitly or use a PAT if permissions are restricted).
- Workflow-level `concurrency` queuing is recommended; otherwise two runs starting at the same time cannot see each other (see "Handling the Race" below).

### Recommended: lightweight ci_dedup_check job + whole build job skip

Put the dedup check in a separate lightweight job that outputs `skip`, and gate the build job with `needs`. No need to add `if` to every step — on a match the entire build job shows as skipped.

```yaml
name: PushRequest

on:
  push:
    branches: ['**']
  pull_request:

# Key point: push and pull_request for the same commit enter the same group;
# the later run waits in queue until the earlier one finishes.
concurrency:
  group: ci-${{ github.event.pull_request.head.sha || github.sha }}
  # Must be false: queue the later run instead of cancelling the earlier one
  # (cancelling leaves no successful record to look up).
  queue: max
  cancel-in-progress: false

permissions:
  contents: read
  actions: read

jobs:
  # Lightweight check job: only runs this action, no checkout or build.
  ci_dedup_check:
    name: Check deduplication
    runs-on: ubuntu-latest
    outputs:
      skip: ${{ steps.dedup.outputs.skip }}
      matched_run_id: ${{ steps.dedup.outputs.matched_run_id }}
    steps:
      - name: Check CI Deduplication
        id: dedup
        uses: dtapps/ci-dedup-action@main
        with:
          workflow_file: push.yml
          # Same as the build job name below (event name is normalized away)
          job_name: build (Linux, X64, ${{ github.event_name }})

  # Build job: skipped as a whole on a match; no `if` on individual steps.
  build:
    name: build (Linux, X64, ${{ github.event_name }})
    needs: ci_dedup_check
    if: needs.ci_dedup_check.outputs.skip != 'true'
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v7

      - name: Build
        run: echo "build"
```

Notes:

- The `group` must be `github.event.pull_request.head.sha || github.sha`: `github.sha` is the temporary merge commit on PR events, so the two events would produce different keys. The PR head commit is the value they share.
- `queue: max` allows up to 100 queued runs in the group (the default `queue: single` keeps only one pending run and cancels older ones), so every triggered run goes through the dedup flow in FIFO order.
- `cancel-in-progress` must be `false` so the later run queues up. If set to `true`, the earlier run is cancelled and there is no success record to match against. Note `queue: max` cannot be combined with `cancel-in-progress: true`.
- `job_name` must match the name of the job being checked (`build` here). Do not strip the event name manually; the action normalizes it.
- Job-level `if` supports `needs` but **not** `steps` or `matrix`. A matrix job cannot be gated per matrix entry at the job level; see "Matrix jobs" below.

### Matrix jobs

Job-level `if` has no `matrix` context, and `needs.<ci_dedup_check>.outputs` cannot distinguish matrix entries, so a matrix job cannot be skipped per entry via a lightweight ci_dedup_check job. Two options:

1. **Step-level skip**: add `if: steps.dedup.outputs.skip != 'true'` inside the matrix job, only on the expensive steps.
2. **Split into separate jobs**: write one non-matrix job per OS/arch, each with its own lightweight ci_dedup_check job gated by `needs`.

## Parameters

| Parameter         | Type   | Required | Default               | Description                                                                                                                 |
|-------------------|--------|----------|-----------------------|-----------------------------------------------------------------------------------------------------------------------------|
| `token`           | string | No       | `${{ github.token }}` | Token with `actions: read` permission; pass a PAT if permissions are restricted                                             |
| `workflow_file`   | string | Yes      | —                     | Workflow file name, for example `push.yml`                                                                                  |
| `job_name`        | string | Yes      | —                     | Expanded matrix job name; event name is normalized before comparison                                                        |
| `os`              | string | No       | —                     | Optional check: when passed, `job_name` must contain this literal; otherwise matched by `job_name`                          |
| `arch`            | string | No       | —                     | Optional check: when passed, `job_name` must contain this literal; otherwise matched by `job_name`                          |
| `branch`          | string | No       | Auto-detected         | Branch name; defaults to the PR head branch or `github.ref` with the `refs/heads/` prefix removed                           |
| `skip_on_failure` | string | No       | `'false'`             | When `'true'`, historical `failure` jobs also count as already executed; `cancelled` / `timed_out` / `skipped` still do not |

## Outputs

| Output           | Type   | Description                                                                      |
|------------------|--------|----------------------------------------------------------------------------------|
| `skip`           | string | `"true"` means already succeeded and should be skipped; `"false"` means continue |
| `matched_run_id` | string | ID of the historical successful run that matched; empty if none                  |

## How It Works

1. The dedup key is normalized to `pull_request.head.sha || context.sha`: on PR events `github.sha` is a temporary merge commit, while the Runs API records the PR head commit as `head_sha`. They must be unified for cross-event matching.
2. The branch defaults to `pull_request.head.ref` or `github.ref` with the `refs/heads/` prefix removed, so push and PR events agree on the same branch.
3. Historical runs are queried by `workflow_id` + `head_sha` + `branch`, **without** an event filter, so push and PR records are mutually visible.
4. The current run is excluded; only `completed` runs are considered, with a `success` conclusion by default (relaxed to `success` or `failure` when `skip_on_failure: true`).
5. For each candidate run, jobs are fetched (latest attempt per name). The event name is removed from the job name before comparing with `job_name` (exact match, or a normalized ` / <job_name>` suffix for reusable workflows), and the job's conclusion must be in the allowed set.
6. On a match, `skip=true` and `matched_run_id` are emitted. Otherwise, or if an API call fails, `skip=false` is emitted.

## Handling the Race

A single push to a PR branch triggers both `push` and `pull_request` runs. If they start at nearly the same time, neither can see the other's finished record when querying history, so both decide "not succeeded yet" and run again.

The recommended fix is workflow-level `concurrency` queuing:

- Use the unified PR head commit as `group` so both events enter the same group.
- `queue: max` allows up to 100 queued runs; `cancel-in-progress: false` makes the later run wait for the earlier one, so the action can find a success record and skip the duplicate build.
- Setting `true` cancels the earlier run, leaving no success record and breaking deduplication.

Other options:

- **Avoid duplicates at the source**: restrict `push` to `branches: [main]` and let other branches rely on PRs only. The downside is losing immediate push feedback on feature branches.
- **Polling inside the action**: wait and retry when a run with the same key is `in_progress`. Not implemented; it holds a runner idle and increases API calls, so queuing is cleaner.

## Limitations

- By default the historical run must be successful **overall**; if any other job in that run failed, a successful target job will not match. This is intentionally conservative; `skip_on_failure: true` relaxes it to `success` / `failure`, while `cancelled` / `timed_out` / `skipped` still do not match.
- Only the latest attempt of each job name is examined; an earlier success is ignored if the latest attempt failed.
- `job_name` is required and should be unique; `os` / `arch` are optional checks enforced only when supplied.
- Branch detection may not match for tag pushes (`github.ref` looks like `refs/tags/xxx`); pass `branch` explicitly in that case.

## FAQ

### Q: Why did both checks still run?

Check whether `concurrency` is missing, whether `cancel-in-progress: true` was set, or whether the normalized job name differs from `job_name`. The action log prints the repository, workflow, branch, commit, event, OS, architecture, and job name for comparison.

### Q: It says "job_name must contain both OS and architecture".

You passed `os` / `arch` but `job_name` lacks the matching literal. Either put the values in the job name (for example `build (ubuntu-latest, X64, push)`), or omit `os` / `arch` (they are optional).

### Q: It reports an API query failure.

The token lacks `actions: read` permission. The action logs a warning and lets CI continue, but no deduplication happens for this run.

### Q: How do I avoid adding `if` to every step?

Use the recommended setup above: put the check in a lightweight `ci_dedup_check` job and gate the build job with `needs.ci_dedup_check.outputs.skip != 'true'`. GitHub Actions has no mechanism to end a job early and skip the remaining steps, so step-level checks need `if` on each step; job-level gating skips the whole job.

### Q: Can a matrix job be skipped as a whole via a lightweight ci_dedup_check job?

Not per matrix entry. Job-level `if` supports only `github`, `needs`, `vars`, and `inputs` — not `matrix` — and `needs.*.outputs` cannot distinguish matrix entries. Use step-level `if` for matrix jobs, or split each OS/arch into a separate job.

## License

MIT License
