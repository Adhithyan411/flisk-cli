// Copyright (c) 2026 Flisk Landscape contributors
// SPDX-License-Identifier: MIT
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { showDemoHelp } from "../help.js";

const template = fileURLToPath(new URL("../../../templates/demo-native/", import.meta.url));
const WORDS = ["zero", "one", "two", "three", "four", "five", "six"];

describe("flisk demo help", () => {
  it("names as many services as the no-Docker template starts (#1499)", () => {
    // A service is a folder with a script to run; data/ holds only the menu.
    const services = readdirSync(template, { withFileTypes: true }).filter(
      (entry) =>
        entry.isDirectory() &&
        readdirSync(join(template, entry.name)).some((file) => file.endsWith(".mjs")),
    );
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      showDemoHelp();
      const help = log.mock.calls.map((call) => String(call[0])).join("\n");
      expect(help).toContain(`${WORDS[services.length]}-service demo`);
    } finally {
      log.mockRestore();
    }
  });
});
