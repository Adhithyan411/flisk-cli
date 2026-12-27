# How `flisk logs` works inside

Read this before you change how Flisk writes or reads the logs of local processes. It takes about ten minutes.

It covers services that run as plain processes on your computer. Services that run through Tilt use [`tilt-logs.ts`](../../cli/src/utils/tilt-logs.ts) instead.

## The short version

```mermaid
flowchart LR
  A[Your service<br/>stdout and stderr] --> B[NativeLogWriter]
  B --> C[(api.log)]
  C -->|at 10 MB| D[(api.log.1)]
  C --> E[readNativeLogLines]
  D -->|when a run is selected| E
  E --> F[flisk logs]
```

One process writes and another reads. They share only the files in `.flisk/native/logs/`, so the file format is the contract between them.

## Where the code lives

| Part | File |
|---|---|
| The command and its options | [`cli/src/commands/logs.ts`](../../cli/src/commands/logs.ts) |
| `readNativeLogLines`: picks, merges and cuts lines | [`cli/src/utils/native-runtime/state.ts`](../../cli/src/utils/native-runtime/state.ts) |
| Writing, rotation, parsing, `readLogTail` | [`cli/src/utils/native-log.ts`](../../cli/src/utils/native-log.ts) |

## What is in a log file

```text
2026-01-01T00:00:01.000Z [flisk] run 1 started (pid 111)
2026-01-01T00:00:02.000Z #41 listening on 3000
2026-01-01T00:00:03.000Z #42 GET /health 200
2026-01-01T00:00:04.000Z [flisk] run 1 exited (code 1)
2026-01-01T00:00:05.000Z [flisk] run 2 started (pid 222)
2026-01-01T00:00:06.000Z #43 listening on 3000
```

- **Time**, then an optional **sequence number** (`#41`), then the text. Logs from older versions have no number.
- **Run markers** (`[flisk] run ...`) show where each start and exit happened. Users never see them.
- **An output line does not store its run.** The reader works it out from the last `started` marker above the line.

When a file reaches 10 MB it becomes `api.log.1`, replacing the older one. The start markers of the last five runs are copied into the new file, so its lines can still be matched to a run.

## What happens when you run `flisk logs`

1. The command checks the options. `--tail` is 200 by default and 10,000 at most.
2. It asks for one line more than `--tail`, to learn whether older lines were left out. `--source`, `--grep` and `--after` ask for the full 10,000, because they pick lines before `--tail` counts them.
3. For each service, `readNativeLogLines` finds the wanted run, parses the log, filters it and keeps the last lines.
4. It merges all services by time and cuts to the limit again.

The default run is `current`. This matters for performance, because the two ways to call the reader do different work:

| Call | What it reads |
|---|---|
| `readNativeLogLines(root, ["api"], { tail: 200 })` | `api.log`, from the end |
| The same call with `run: "current"`, as `flisk logs` makes it | `api.log` from the end, then `api.log.1` from the end if the run has fewer lines than `--tail` |

## How `--tail` stays cheap (#894)

Reading goes backwards in 64 KB blocks and stops once the lines and their run are known. So the cost follows the size of the answer and the distance to the run's `started` marker, not the size of the log.

| Function | When it is used |
|---|---|
| `tryReadLegacyLogTail` | The log has no run markers |
| `tryReadNativeRunTail` | A run is selected |
| `readNativeLogEntriesTail` | No run is selected |

The two `try` functions return `undefined` when they can't be sure of the answer. Then `readNativeLogLines` parses both files in full, as it did before. Keep that fallback: a slow right answer is better than a fast wrong one.

### Seven traps

A backward reader gets these wrong easily. Check each of them when you change this code:

1. **The run can be lost.** The `started` marker may be far above the last 200 lines. Without it, a line has no run.
2. **Markers use up the count.** `readLogTail` counts marker lines, and they are hidden later. Asking for 200 can give you fewer.
3. **Copied markers are not new runs.** After a rotation, a file can begin with up to five old `started` markers.
4. **Old logs may have no markers.** `--run current` must still return their lines.
5. **`--since` checks every line.** Lines can be out of order, so do not stop at the first older one, as `readLogTail` does.
6. **A missing file is normal.** A service that has written nothing has no log. The answer is no lines, not an error.
7. **The log can rotate between two reads.** Then `api.log.1` is the file you just read, and its lines would come twice.

### Test a change

Limit the bytes read, not the milliseconds: a byte limit gives the same result on every machine. The `node:fs` mock in [`native-log.test.ts`](../../cli/src/utils/__tests__/native-log.test.ts) counts them, and its `writeLog()` helper makes large logs.

These tests protect the current behaviour and should pass without edits:

| Test file | What it protects |
|---|---|
| [`native-log.test.ts`](../../cli/src/utils/__tests__/native-log.test.ts) | Tail reads, rotation, markers |
| [`state.test.ts`](../../cli/src/utils/native-runtime/__tests__/state.test.ts) | Merging services by time, `tail`, `sinceMs` |
| [`run-markers.test.ts`](../../cli/src/utils/__tests__/native-runtime/run-markers.test.ts) | `current`, `previous` and numbered runs, logs with no markers |

## Before you open the pull request

```bash
bun run test -- native-log native-runtime
bun run typecheck && bun run lint
npm --prefix cli run check:dist
```

- Commit the rebuilt `cli/dist` files with your change.
- Add a file to [`docs/changelog.d/`](../changelog.d/README.md). Do not edit `CHANGELOG.md`, even where an older issue asks for it.
- Sign off each commit with `git commit -s`.
- Put your before and after numbers in the description.

Next: [write CLI unit tests](08-write-cli-unit-tests.md) · [open a pull request](03-open-a-pr.md) · [ask on Discord](https://discord.gg/qMu5Xn8Kaq)
