// Copyright (c) 2026 Flisk Landscape contributors
// SPDX-License-Identifier: MIT
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createTempDir } from "../../test-support/index.js";
import {
  latestNativeRunId,
  maxNativeLogSeq,
  NATIVE_LOG_KEEP_RUNS,
  NATIVE_LOG_MAX_BYTES,
  NativeLogWriter,
  readLogTail,
  readNativeRunLog,
} from "../native-log.js";

import { nativeLogPath, readNativeLogLines } from "../native-runtime.js";

/** Counts filesystem calls and bytes read for native logging tests (#867, #894). */
const fsCalls = vi.hoisted(() => ({
  appendFileSync: 0,
  chmodSync: 0,
  createWriteStream: 0,
  readBytes: 0,
  /** Runs before each openSync, so a test can rotate a log between two reads. */
  beforeOpen: null as ((path: string) => void) | null,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: new Proxy(actual.readFileSync, {
      apply(target, thisArg, args) {
        const result = Reflect.apply(target, thisArg, args);

        fsCalls.readBytes += typeof result === "string" ? Buffer.byteLength(result) : result.length;

        return result;
      },
    }),

    openSync: ((...args: Parameters<typeof actual.openSync>) => {
      fsCalls.beforeOpen?.(String(args[0]));
      return actual.openSync(...args);
    }) as typeof actual.openSync,

    readSync: new Proxy(actual.readSync, {
      apply(target, thisArg, args) {
        const bytesRead = Reflect.apply(target, thisArg, args);

        fsCalls.readBytes += bytesRead;

        return bytesRead;
      },
    }),
    appendFileSync: ((...args: Parameters<typeof actual.appendFileSync>) => {
      fsCalls.appendFileSync += 1;
      return actual.appendFileSync(...args);
    }) as typeof actual.appendFileSync,
    chmodSync: ((...args: Parameters<typeof actual.chmodSync>) => {
      fsCalls.chmodSync += 1;
      return actual.chmodSync(...args);
    }) as typeof actual.chmodSync,
    createWriteStream: ((...args: Parameters<typeof actual.createWriteStream>) => {
      fsCalls.createWriteStream += 1;
      return actual.createWriteStream(...args);
    }) as typeof actual.createWriteStream,
  };
});

const stamp = (index: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, 0, index)).toISOString();

/** A log of `count` timestamped lines, `line <i>`, the format the supervisor writes. */
function writeLog(path: string, count: number, eol = "\n", trailing = true): void {
  const lines = Array.from({ length: count }, (_, i) => `${stamp(i)} line ${i}`);
  writeFileSync(path, lines.join(eol) + (trailing ? eol : ""));
}

describe("readLogTail (#3720)", () => {
  it("returns the last N lines of a multi-megabyte log, oldest first", () => {
    const path = join(createTempDir("flisk-log-"), "api.log");
    writeLog(path, 200_000); // about 7 MB, many 64 KB blocks
    expect(statSync(path).size).toBeGreaterThan(5_000_000);

    expect(readLogTail(path, 3)).toEqual([
      `${stamp(199_997)} line 199997`,
      `${stamp(199_998)} line 199998`,
      `${stamp(199_999)} line 199999`,
    ]);
  });

  it("returns every line when the file has fewer than N", () => {
    const path = join(createTempDir("flisk-log-"), "api.log");
    writeLog(path, 4);
    expect(readLogTail(path, 10)).toHaveLength(4);
  });

  it("reads a last line with no trailing newline, and strips CRLF", () => {
    const dir = createTempDir("flisk-log-");
    const bare = join(dir, "bare.log");
    writeLog(bare, 5, "\n", false);
    expect(readLogTail(bare, 2)).toEqual([`${stamp(3)} line 3`, `${stamp(4)} line 4`]);

    const crlf = join(dir, "crlf.log");
    writeLog(crlf, 5, "\r\n");
    expect(readLogTail(crlf, 2)).toEqual([`${stamp(3)} line 3`, `${stamp(4)} line 4`]);
  });

  it("keeps a multi-byte character that straddles a block boundary intact", () => {
    const path = join(createTempDir("flisk-log-"), "utf8.log");
    const text = "é".repeat(70_000); // 140 KB of two-byte characters on one line
    writeFileSync(path, `${stamp(0)} ${text}\n${stamp(1)} after\n`);
    expect(readLogTail(path, 2)).toEqual([`${stamp(0)} ${text}`, `${stamp(1)} after`]);
  });

  it("stops at the first line older than the cutoff", () => {
    const path = join(createTempDir("flisk-log-"), "api.log");
    writeLog(path, 100);
    const lines = readLogTail(path, 1000, Date.parse(stamp(95)));
    expect(lines).toHaveLength(5);
    expect(lines[0]).toBe(`${stamp(95)} line 95`);
  });

  it("returns nothing for an empty file", () => {
    const path = join(createTempDir("flisk-log-"), "empty.log");
    writeFileSync(path, "");
    expect(readLogTail(path, 5)).toEqual([]);
  });
});

describe("readNativeLogLines (#3720)", () => {
  it.each([
    { rotated: "no rotated file", rotatedRun: null },
    { rotated: "a rotated file that ends in an older run", rotatedRun: 1 },
  ])(
    "reads a bounded number of bytes just after a restart, with $rotated (#894)",
    ({ rotatedRun }) => {
      const root = createTempDir("flisk-native-");
      const path = nativeLogPath(root, "api");
      mkdirSync(join(root, ".flisk", "native", "logs"), { recursive: true });
      const run1 = `${stamp(0)} [flisk] run 1 started (pid 100)\n`;
      if (rotatedRun !== null) {
        writeLog(`${path}.1`, 100_000);
        writeFileSync(`${path}.1`, `${run1}${stamp(1)} before rotation\n`, { flag: "a" });
      }
      writeLog(path, 100_000);
      const recent = Array.from({ length: 50 }, (_, i) => `${stamp(100_001 + i)} new ${i}`);
      writeFileSync(
        path,
        `${[`${stamp(100_000)} [flisk] run 2 started (pid 200)`, ...recent].join("\n")}\n`,
        { flag: "a" },
      );
      fsCalls.readBytes = 0;

      const lines = readNativeLogLines(root, ["api"], { tail: 200, run: "current" });

      expect(lines.map((line) => line.text)).toEqual(recent.map((_, i) => `new ${i}`));
      expect(lines.every((line) => line.run === "2")).toBe(true);
      expect(fsCalls.readBytes).toBeGreaterThan(0);
      expect(fsCalls.readBytes).toBeLessThanOrEqual(256 * 1024);
    },
  );
  it("returns a whole run that spans both files when it is shorter than the tail (#894)", () => {
    const root = createTempDir("flisk-native-");
    const path = nativeLogPath(root, "api");
    mkdirSync(join(root, ".flisk", "native", "logs"), { recursive: true });
    const run2 = `${stamp(100_000)} [flisk] run 2 started (pid 200)\n`;
    writeLog(`${path}.1`, 100_000);
    writeFileSync(`${path}.1`, `${run2}${stamp(100_001)} first\n`, { flag: "a" });
    writeFileSync(path, `${run2}${stamp(100_002)} second\n`);
    fsCalls.readBytes = 0;

    const lines = readNativeLogLines(root, ["api"], { tail: 200, run: "current" });

    expect(lines.map((line) => line.text)).toEqual(["first", "second"]);
    expect(fsCalls.readBytes).toBeLessThanOrEqual(256 * 1024);
  });
  it("still finds a run whose output lies before a newer run in the rotated file (#894)", () => {
    const root = createTempDir("flisk-native-");
    const path = nativeLogPath(root, "api");
    mkdirSync(join(root, ".flisk", "native", "logs"), { recursive: true });
    const run1 = `${stamp(0)} [flisk] run 1 started (pid 100)\n`;
    const run2 = `${stamp(2)} [flisk] run 2 started (pid 200)\n`;
    writeFileSync(`${path}.1`, `${run1}${stamp(1)} from run 1\n${run2}${stamp(3)} from run 2\n`);
    writeFileSync(path, `${run1}${run2}${stamp(4)} more from run 2\n`);

    for (const run of ["previous", "1"]) {
      const lines = readNativeLogLines(root, ["api"], { tail: 200, run });
      expect(lines.map((line) => line.text)).toEqual(["from run 1"]);
    }
  });
  it.each([
    { kind: "with run markers", marker: `${stamp(0)} [flisk] run 1 started (pid 100)\n`, opens: 1 },
    // The marker scan opens the rotated file once before the tail read does.
    { kind: "without run markers", marker: "", opens: 2 },
  ])(
    "does not return lines twice when a log $kind rotates between the two reads (#894)",
    ({ marker, opens }) => {
      const root = createTempDir("flisk-native-");
      const path = nativeLogPath(root, "api");
      mkdirSync(join(root, ".flisk", "native", "logs"), { recursive: true });
      writeFileSync(`${path}.1`, `${marker}${stamp(1)} replaced\n`);
      writeFileSync(path, `${marker}${stamp(2)} first\n${stamp(3)} second\n`);
      let seen = 0;
      fsCalls.beforeOpen = (opened) => {
        if (opened !== `${path}.1` || ++seen !== opens) return;
        renameSync(path, `${path}.1`);
        writeFileSync(path, `${marker}${stamp(4)} third\n`);
      };

      try {
        const lines = readNativeLogLines(root, ["api"], { tail: 200, run: "current" });
        expect(seen).toBeGreaterThanOrEqual(opens);
        expect(lines.map((line) => line.text)).toEqual(["first", "second", "third"]);
      } finally {
        fsCalls.beforeOpen = null;
      }
    },
  );
  it("returns legacy output across rotated logs (#894)", () => {
    const root = createTempDir("flisk-native-");
    const path = nativeLogPath(root, "api");

    mkdirSync(join(root, ".flisk", "native", "logs"), {
      recursive: true,
    });

    writeFileSync(`${path}.1`, `${stamp(0)} first\n${stamp(1)} second\n`);

    writeFileSync(path, `${stamp(2)} third\n${stamp(3)} fourth\n`);

    const lines = readNativeLogLines(root, ["api"], {
      tail: 3,
      run: "current",
      runStartedAt: Date.parse(stamp(100)),
    });

    expect(lines.map((line) => [line.text, line.run])).toEqual([
      ["second", null],
      ["third", null],
      ["fourth", null],
    ]);

    expect(
      readNativeLogLines(root, ["api"], {
        tail: 3,
        run: "previous",
      }),
    ).toEqual([]);

    expect(
      readNativeLogLines(root, ["api"], {
        tail: 3,
        run: "1",
      }),
    ).toEqual([]);
  });
  it("detects a run marker split across read blocks (#894)", () => {
    const root = createTempDir("flisk-native-");
    const path = nativeLogPath(root, "api");

    mkdirSync(join(root, ".flisk", "native", "logs"), {
      recursive: true,
    });

    const marker = `${stamp(0)} [flisk] run 7 started (pid 700)\n`;
    const boundary = marker.indexOf("[flisk] run ") + 5;

    const prefix = `${stamp(1)} `;
    const last = `${stamp(2)} final output\n`;

    const padding = 64 * 1024 - Buffer.byteLength(`${marker.slice(boundary)}${prefix}\n${last}`);

    writeFileSync(path, `${marker}${prefix}${"x".repeat(padding)}\n${last}`);

    for (const run of [undefined, "current"]) {
      const lines = readNativeLogLines(root, ["api"], {
        tail: 1,
        ...(run === undefined ? {} : { run }),
      });

      expect(lines.map((line) => [line.text, line.run])).toEqual([["final output", "7"]]);
    }
  });
  it("preserves run attribution from a rotated log (#894)", () => {
    const root = createTempDir("flisk-native-");
    const path = nativeLogPath(root, "api");

    mkdirSync(join(root, ".flisk", "native", "logs"), {
      recursive: true,
    });

    writeFileSync(
      `${path}.1`,
      `${stamp(0)} [flisk] run 4 started (pid 400)\n${stamp(1)} old output\n`,
    );

    writeFileSync(path, `${stamp(2)} new output\n`);

    const lines = readNativeLogLines(root, ["api"], {
      tail: 2,
      run: "current",
    });

    expect(lines.map((line) => [line.text, line.run])).toEqual([
      ["old output", "4"],
      ["new output", "4"],
    ]);
  });
  it("avoids repeated full reads of legacy logs (#894)", () => {
    const root = createTempDir("flisk-native-");
    const path = nativeLogPath(root, "api");

    mkdirSync(join(root, ".flisk", "native", "logs"), {
      recursive: true,
    });

    writeLog(path, 100_000);

    const size = statSync(path).size;

    fsCalls.readBytes = 0;

    const lines = readNativeLogLines(root, ["api"], {
      tail: 200,
      run: "current",
    });

    expect(lines).toHaveLength(200);
    expect(lines[0]?.text).toBe("line 99800");
    expect(lines.at(-1)?.text).toBe("line 99999");
    expect(lines.every((line) => line.run === null)).toBe(true);

    // One marker-discovery scan plus bounded tail reads.
    expect(fsCalls.readBytes).toBeGreaterThan(0);
    expect(fsCalls.readBytes).toBeLessThanOrEqual(size + 128 * 1024);
  });
  it("reads a bounded number of bytes across rotated logs (#894)", () => {
    const root = createTempDir("flisk-native-");
    const path = nativeLogPath(root, "api");

    mkdirSync(join(root, ".flisk", "native", "logs"), {
      recursive: true,
    });

    // Large historical output.
    writeLog(`${path}.1`, 100_000);

    const marker = `${stamp(100_000)} [flisk] run 2 started (pid 200)`;

    const recentLines = [
      marker,
      ...Array.from({ length: 1000 }, (_, i) => `${stamp(100_001 + i)} line ${i}`),
    ];

    // The selected run started shortly before rotation.
    writeFileSync(`${path}.1`, `${recentLines.join("\n")}\n`, { flag: "a" });

    // The current file has the preserved marker and two new lines.
    writeFileSync(
      path,
      `${[marker, `${stamp(101_001)} line 1000`, `${stamp(101_002)} line 1001`].join("\n")}\n`,
    );

    expect(statSync(`${path}.1`).size).toBeGreaterThan(3_000_000);

    fsCalls.readBytes = 0;

    const lines = readNativeLogLines(root, ["api"], {
      tail: 200,
      run: "current",
    });

    expect(lines).toHaveLength(200);
    expect(lines[0]?.text).toBe("line 802");
    expect(lines.at(-1)?.text).toBe("line 1001");

    expect(lines.every((line) => line.run === "2")).toBe(true);

    expect(fsCalls.readBytes).toBeGreaterThan(0);
    expect(fsCalls.readBytes).toBeLessThanOrEqual(256 * 1024);
  });
  it("returns current run output across rotated logs (#894)", () => {
    const root = createTempDir("flisk-native-");
    const path = nativeLogPath(root, "api");

    mkdirSync(join(root, ".flisk", "native", "logs"), {
      recursive: true,
    });

    const marker = `${stamp(0)} [flisk] run 2 started (pid 200)`;

    writeFileSync(
      `${path}.1`,
      `${[marker, `${stamp(1)} first`, `${stamp(2)} second`].join("\n")}\n`,
    );

    writeFileSync(path, `${[marker, `${stamp(3)} third`, `${stamp(4)} fourth`].join("\n")}\n`);

    const lines = readNativeLogLines(root, ["api"], {
      tail: 3,
      run: "current",
    });

    expect(lines.map((line) => [line.text, line.run])).toEqual([
      ["second", "2"],
      ["third", "2"],
      ["fourth", "2"],
    ]);
  });
  it("does not treat copied rotation markers as new runs (#894)", () => {
    const root = createTempDir("flisk-native-");
    const path = nativeLogPath(root, "api");

    mkdirSync(join(root, ".flisk", "native", "logs"), {
      recursive: true,
    });

    const run1 = `${stamp(0)} [flisk] run 1 started (pid 100)`;
    const run2 = `${stamp(2)} [flisk] run 2 started (pid 200)`;

    writeFileSync(
      `${path}.1`,
      `${[run1, `${stamp(1)} first run`, run2, `${stamp(3)} second run`].join("\n")}\n`,
    );

    writeFileSync(
      path,
      `${[
        run1,
        run2,
        `${stamp(4)} second run continued`,
        `${stamp(5)} [flisk] run 3 started (pid 300)`,
        `${stamp(6)} third run`,
      ].join("\n")}\n`,
    );

    const previous = readNativeLogLines(root, ["api"], {
      tail: 10,
      run: "previous",
    });

    expect(previous.map((line) => [line.text, line.run])).toEqual([
      ["second run", "2"],
      ["second run continued", "2"],
    ]);

    const current = readNativeLogLines(root, ["api"], {
      tail: 1,
      run: "current",
    });

    expect(current.map((line) => [line.text, line.run])).toEqual([["third run", "3"]]);
  });
  it("returns no output when the current run has only a start marker (#894)", () => {
    const root = createTempDir("flisk-native-");
    const path = nativeLogPath(root, "api");

    mkdirSync(join(root, ".flisk", "native", "logs"), {
      recursive: true,
    });

    writeFileSync(
      path,
      `${[
        `${stamp(0)} [flisk] run 1 started (pid 100)`,
        `${stamp(1)} old output`,
        `${stamp(2)} [flisk] run 1 exited (code 0)`,
        `${stamp(3)} [flisk] run 2 started (pid 200)`,
      ].join("\n")}\n`,
    );

    expect(
      readNativeLogLines(root, ["api"], {
        tail: 1,
        run: "current",
      }),
    ).toEqual([]);

    const previous = readNativeLogLines(root, ["api"], {
      tail: 1,
      run: "previous",
    });

    expect(previous.map((line) => [line.text, line.run])).toEqual([["old output", "1"]]);
  });
  it("preserves previous and explicit run tail selection (#894)", () => {
    const root = createTempDir("flisk-native-");
    const path = nativeLogPath(root, "api");

    mkdirSync(join(root, ".flisk", "native", "logs"), {
      recursive: true,
    });

    writeFileSync(
      path,
      `${[
        `${stamp(0)} [flisk] run 1 started (pid 100)`,
        `${stamp(1)} first output`,
        `${stamp(2)} [flisk] run 2 started (pid 200)`,
        `${stamp(3)} second output`,
        `${stamp(4)} another second output`,
        `${stamp(5)} [flisk] run 3 started (pid 300)`,
        `${stamp(6)} third output`,
      ].join("\n")}\n`,
    );

    const previous = readNativeLogLines(root, ["api"], {
      tail: 1,
      run: "previous",
    });

    expect(previous.map((line) => [line.text, line.run])).toEqual([["another second output", "2"]]);

    const explicit = readNativeLogLines(root, ["api"], {
      tail: 1,
      run: "1",
    });

    expect(explicit.map((line) => [line.text, line.run])).toEqual([["first output", "1"]]);

    expect(
      readNativeLogLines(root, ["api"], {
        tail: 1,
        run: "99",
      }),
    ).toEqual([]);
  });
  it("reads a bounded number of bytes for a current run tail (#894)", () => {
    const root = createTempDir("flisk-native-");
    const path = nativeLogPath(root, "api");

    mkdirSync(join(root, ".flisk", "native", "logs"), {
      recursive: true,
    });

    // Create a large rotated log.
    writeLog(`${path}.1`, 100_000);

    const previousRunMarker = `${stamp(100_000)} [flisk] run 1 started (pid 100)`;

    writeFileSync(`${path}.1`, `${previousRunMarker}\n${stamp(100_001)} previous output\n`, {
      flag: "a",
    });

    // The current log begins with a preserved rotation marker.
    const history = [
      previousRunMarker,
      ...Array.from({ length: 100_000 }, (_, i) => `${stamp(100_002 + i)} old output ${i}`),
    ];

    // A newer run starts near the end of the current file.
    const currentRun = [
      `${stamp(200_002)} [flisk] run 2 started (pid 200)`,
      ...Array.from({ length: 1000 }, (_, i) => `${stamp(200_003 + i)} current line ${i}`),
    ];

    writeFileSync(path, `${[...history, ...currentRun].join("\n")}\n`);

    expect(statSync(path).size).toBeGreaterThan(3_000_000);
    expect(statSync(`${path}.1`).size).toBeGreaterThan(3_000_000);

    fsCalls.readBytes = 0;

    const lines = readNativeLogLines(root, ["api"], {
      tail: 200,
      run: "current",
    });

    expect(lines).toHaveLength(200);
    expect(lines[0]?.text).toBe("current line 800");
    expect(lines.at(-1)?.text).toBe("current line 999");

    expect(lines.every((line) => line.run === "2")).toBe(true);

    expect(fsCalls.readBytes).toBeGreaterThan(0);
    expect(fsCalls.readBytes).toBeLessThanOrEqual(256 * 1024);
  });
  it("preserves run attribution when the start marker is far from the tail (#894)", () => {
    const root = createTempDir("flisk-native-");
    const path = nativeLogPath(root, "api");

    mkdirSync(join(root, ".flisk", "native", "logs"), {
      recursive: true,
    });

    const history = Array.from({ length: 10_000 }, (_, i) => `${stamp(i + 1)} line ${i}`);

    writeFileSync(
      path,
      `${[`${stamp(0)} [flisk] run 7 started (pid 700)`, ...history].join("\n")}\n`,
    );

    const lines = readNativeLogLines(root, ["api"], {
      tail: 3,
    });

    expect(lines.map((line) => [line.text, line.run])).toEqual([
      ["line 9997", "7"],
      ["line 9998", "7"],
      ["line 9999", "7"],
    ]);
  });
  it("does not count hidden run markers toward the requested tail (#894)", () => {
    const root = createTempDir("flisk-native-");
    const path = nativeLogPath(root, "api");

    mkdirSync(join(root, ".flisk", "native", "logs"), {
      recursive: true,
    });

    writeFileSync(
      path,
      `${[
        `${stamp(0)} [flisk] run 1 started (pid 100)`,
        `${stamp(1)} first`,
        `${stamp(2)} second`,
        `${stamp(3)} [flisk] run 1 exited (code 0)`,
        `${stamp(4)} [flisk] run 2 started (pid 200)`,
        `${stamp(5)} third`,
        `${stamp(6)} [flisk] run 2 exited (code 0)`,
      ].join("\n")}\n`,
    );

    const lines = readNativeLogLines(root, ["api"], {
      tail: 3,
    });

    expect(lines.map((line) => [line.text, line.run])).toEqual([
      ["first", "1"],
      ["second", "1"],
      ["third", "2"],
    ]);
  });
  it("does not stop at an older timestamp when filtering a log tail (#894)", () => {
    const root = createTempDir("flisk-native-");
    const path = nativeLogPath(root, "api");

    mkdirSync(join(root, ".flisk", "native", "logs"), {
      recursive: true,
    });

    writeFileSync(
      path,
      `${[
        `${stamp(0)} [flisk] run 1 started (pid 100)`,
        `${stamp(5000)} newer first`,
        `${stamp(1000)} older middle`,
        `${stamp(6000)} newer last`,
      ].join("\n")}\n`,
    );

    const lines = readNativeLogLines(root, ["api"], {
      tail: 2,
      now: Date.parse(stamp(7000)),
      sinceMs: 3000,
    });

    expect(lines.map((line) => line.text)).toEqual(["newer first", "newer last"]);
  });
  it("reads a bounded number of bytes for a small log tail (#894)", () => {
    const root = createTempDir("flisk-native-");
    const logPath = nativeLogPath(root, "api");

    mkdirSync(join(root, ".flisk", "native", "logs"), {
      recursive: true,
    });

    // Create a large history.
    writeLog(logPath, 100_000);

    // Add a recent run marker and 1000 output lines.
    const recentLines = [
      `${stamp(100_000)} [flisk] run 2 started (pid 200)`,
      ...Array.from({ length: 1000 }, (_, i) => `${stamp(100_000 + i)} line ${100_000 + i}`),
    ];

    writeFileSync(logPath, `${recentLines.join("\n")}\n`, { flag: "a" });

    expect(statSync(logPath).size).toBeGreaterThan(3_000_000);

    // Measure only the operation under test.
    fsCalls.readBytes = 0;

    const lines = readNativeLogLines(root, ["api"], {
      tail: 200,
    });

    // Preserve the existing output behavior.
    expect(lines).toHaveLength(200);
    expect(lines[0]?.text).toBe("line 100800");
    expect(lines.at(-1)?.text).toBe("line 100999");

    expect(lines.every((line) => line.run === "2")).toBe(true);

    // A small tail should not require reading the whole file.
    expect(fsCalls.readBytes).toBeGreaterThan(0);
    expect(fsCalls.readBytes).toBeLessThanOrEqual(128 * 1024);
  });
  it("returns the last N lines of a large log and never reads the rotated file", () => {
    const root = createTempDir("flisk-native-");
    const logPath = nativeLogPath(root, "api");
    mkdirSync(join(root, ".flisk", "native", "logs"), { recursive: true });
    writeLog(logPath, 100_000);
    writeFileSync(`${logPath}.1`, `${stamp(500_000)} from the rotated file\n`);

    const lines = readNativeLogLines(root, ["api"], { tail: 2 });

    expect(lines.map((line) => line.text)).toEqual(["line 99998", "line 99999"]);
  });

  it("reads the sequence number the supervisor wrote into each line", () => {
    const root = createTempDir("flisk-native-");
    const logPath = nativeLogPath(root, "api");
    mkdirSync(join(root, ".flisk", "native", "logs"), { recursive: true });
    writeFileSync(
      logPath,
      `${stamp(0)} #11 first\n${stamp(1)} #12 second\n${stamp(2)} old format\n`,
    );

    const lines = readNativeLogLines(root, ["api"], { tail: 10 });

    expect(lines.map((line) => line.seq)).toEqual([11, 12, undefined]);
    expect(lines.map((line) => line.text)).toEqual(["first", "second", "old format"]);
  });
});

describe("maxNativeLogSeq", () => {
  it("finds the highest number in current and rotated logs, including after a restart", () => {
    const dir = createTempDir("flisk-log-");
    const current = join(dir, "api.log");
    const rotated = join(dir, "web.log.1");
    writeFileSync(current, `${stamp(0)} #3 hello\n${stamp(1)} #8 world\n${stamp(2)} #2 x\n`);
    writeFileSync(rotated, `${stamp(3)} #12 older\n`);

    expect(maxNativeLogSeq([current, rotated])).toBe(12);
  });

  it("does not mistake a number in the message for a sequence number", () => {
    const path = join(createTempDir("flisk-log-"), "api.log");
    writeFileSync(path, `${stamp(0)} look at #999 in the message\n`);
    expect(maxNativeLogSeq([path])).toBe(0);
  });

  it("returns zero for missing logs", () => {
    expect(maxNativeLogSeq([join(createTempDir("flisk-log-"), "missing.log")])).toBe(0);
  });
});

describe("NativeLogWriter rotation (#3720)", () => {
  it("defaults the cap to 10 MB per service", () => {
    expect(NATIVE_LOG_MAX_BYTES).toBe(10 * 1024 * 1024);
  });

  it("rotates to <service>.log.1 once the log reaches the cap, keeping one old file", async () => {
    const path = join(createTempDir("flisk-log-"), "api.log");
    const writer = new NativeLogWriter(path, 30);
    for (let i = 0; i < 10; i += 1) writer.write(`line ${i}\n`);
    await writer.flush();

    // Each line is 7 bytes, so every 5 lines (35 bytes) pass the 30-byte cap and rotate. The second rotation replaces
    // the first .1, so only the newest old file is kept.
    expect(readFileSync(`${path}.1`, "utf-8")).toBe("line 5\nline 6\nline 7\nline 8\nline 9\n");
    expect(existsSync(`${path}.2`)).toBe(false);
    // The fresh log is already open again, empty until the next line.
    expect(readFileSync(path, "utf-8")).toBe("");
    writer.write("next\n");
    await writer.close();
    expect(readFileSync(path, "utf-8")).toBe("next\n");
  });

  it("does not rotate below the cap", async () => {
    const path = join(createTempDir("flisk-log-"), "api.log");
    const writer = new NativeLogWriter(path, 1000);
    for (let i = 0; i < 3; i += 1) writer.write(`line ${i}\n`);
    await writer.close();
    expect(readFileSync(path, "utf-8")).toBe("line 0\nline 1\nline 2\n");
    expect(existsSync(`${path}.1`)).toBe(false);
  });

  it("rotates a log a previous run left above the cap before the first new line", async () => {
    const path = join(createTempDir("flisk-log-"), "api.log");
    writeFileSync(path, "x".repeat(100));
    const writer = new NativeLogWriter(path, 50);
    writer.write("fresh\n");
    await writer.close();
    expect(readFileSync(path, "utf-8")).toBe("fresh\n");
    expect(readFileSync(`${path}.1`, "utf-8")).toBe("x".repeat(100));
  });
});

describe("native run markers (#4693)", () => {
  it("writes a start and exit marker for a spawn and hides both from log entries", async () => {
    const path = join(createTempDir("flisk-run-"), "api.log");
    const writer = new NativeLogWriter(path);
    writer.writeRunStart("7", 4321);
    writer.write(`${stamp(1)} listening\n`);
    writer.writeRunExit("7", 1);
    await writer.close();

    const raw = readFileSync(path, "utf-8");
    expect(raw).toContain(" [flisk] run 7 started (pid 4321)\n");
    expect(raw).toContain(" [flisk] run 7 exited (code 1)\n");
    expect(latestNativeRunId(path)).toBe("7");
    expect(readNativeRunLog(path).map((entry) => ({ text: entry.text, run: entry.run }))).toEqual([
      { text: "listening", run: "7" },
    ]);
  });

  it("keeps the current run's start marker with its lines when rotation happens mid-run", async () => {
    const path = join(createTempDir("flisk-run-"), "api.log");
    const writer = new NativeLogWriter(path, 120);
    writer.writeRunStart("1", 10);
    for (let i = 0; i < 8; i += 1) {
      writer.write(`${stamp(i)} line ${i}\n`);
    }
    await writer.close();

    expect(existsSync(`${path}.1`)).toBe(true);
    // Several rotations may have happened; each fresh file still opens with the current run's marker.
    expect(readFileSync(path, "utf-8")).toContain("[flisk] run 1 started (pid 10)");
    const entries = readNativeRunLog(path);
    expect(entries.map((entry) => entry.text)).toEqual(["line 6", "line 7"]);
    expect(entries.every((entry) => entry.run === "1")).toBe(true);
  });

  it(`keeps the start markers of the last ${NATIVE_LOG_KEEP_RUNS} runs across rotations`, async () => {
    const path = join(createTempDir("flisk-run-"), "api.log");
    const writer = new NativeLogWriter(path, 100);
    for (let run = 1; run <= 7; run += 1) {
      writer.writeRunStart(String(run), run);
      writer.write(`${stamp(run)} output ${run}\n`);
      writer.writeRunExit(String(run), 0);
    }
    await writer.close();

    const current = readFileSync(path, "utf-8");
    for (const run of [3, 4, 5, 6, 7]) {
      expect(current).toContain(`[flisk] run ${run} started (pid ${run})`);
    }
    expect(current).not.toContain("[flisk] run 1 started");
    expect(latestNativeRunId(path)).toBe("7");
  });
});

describe("NativeLogWriter held-open stream (#867)", () => {
  it("writes 1000 lines through one stream, with no per-line append or chmod", async () => {
    const path = join(createTempDir("flisk-log-"), "api.log");
    writeFileSync(path, "earlier run\n");
    chmodSync(path, 0o644);
    fsCalls.appendFileSync = 0;
    fsCalls.chmodSync = 0;
    fsCalls.createWriteStream = 0;

    const writer = new NativeLogWriter(path);
    for (let i = 0; i < 1000; i += 1) writer.write(`line ${i}\n`);
    await writer.close();

    expect(fsCalls.createWriteStream).toBe(1);
    expect(fsCalls.appendFileSync).toBe(0);
    // The mode is set once, when the stream opens, even for a file an earlier run left readable.
    expect(fsCalls.chmodSync).toBe(1);
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
    const lines = readFileSync(path, "utf-8").split("\n");
    expect(lines[0]).toBe("earlier run");
    expect(lines[1]).toBe("line 0");
    expect(lines[1000]).toBe("line 999");
  });

  it("flushes queued lines in order, and a write after close reopens the log", async () => {
    const path = join(createTempDir("flisk-log-"), "api.log");
    const writer = new NativeLogWriter(path);
    writer.writeRunStart("3", 4242);
    for (let i = 0; i < 100; i += 1) writer.write(`${stamp(i)} line ${i}\n`);
    await writer.flush();
    expect(readNativeRunLog(path).map((entry) => entry.text)).toEqual(
      Array.from({ length: 100 }, (_, i) => `line ${i}`),
    );

    await writer.close();
    // A late exit marker after stop() still lands, after the lines it closes.
    writer.writeRunExit("3", 0);
    await writer.close();
    const raw = readFileSync(path, "utf-8");
    expect(raw.indexOf("line 99")).toBeLessThan(raw.indexOf("[flisk] run 3 exited (code 0)"));
  });

  it("rotates through the stream, keeping the current run marker and later lines", async () => {
    const path = join(createTempDir("flisk-log-"), "api.log");
    const writer = new NativeLogWriter(path, 120);
    writer.writeRunStart("1", 10);
    for (let i = 0; i < 8; i += 1) writer.write(`${stamp(i)} line ${i}\n`);
    await writer.close();

    expect(existsSync(`${path}.1`)).toBe(true);
    expect(readFileSync(path, "utf-8")).toContain("[flisk] run 1 started (pid 10)");
    const entries = readNativeRunLog(path);
    expect(entries.map((entry) => entry.text)).toEqual(["line 6", "line 7"]);
    expect(entries.every((entry) => entry.run === "1")).toBe(true);
  });
});
