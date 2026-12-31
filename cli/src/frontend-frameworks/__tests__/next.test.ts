// Copyright (c) 2026 Flisk Landscape contributors
// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import { nextFrontendProvider } from "../next.js";
import { getFrontendFramework } from "../registry.js";

describe("next frontend provider", () => {
  it("is registered under the id 'next'", () => {
    expect(getFrontendFramework("next")?.id).toBe("next");
  });

  it("has the App Router label", () => {
    expect(nextFrontendProvider.label).toBe("Next.js (App Router)");
  });

  it("declares React 19 dependencies", () => {
    expect(nextFrontendProvider.dependencies).toMatchObject({
      react: "^19.0.0",
      "react-dom": "^19.0.0",
    });
  });

  it("exposes dev, build, and start scripts", () => {
    expect(nextFrontendProvider.scripts).toMatchObject({
      dev: "next dev",
      build: "next build",
      start: "next start",
    });
  });

  it("enables the Next.js TypeScript plugin", () => {
    expect(nextFrontendProvider.tsconfig?.compilerOptions?.plugins).toEqual([{ name: "next" }]);
  });

  it("generates the App Router files", () => {
    const files = nextFrontendProvider.createFiles("demo", {});
    const names = files.map((f) => f.filename);
    expect(names).toEqual(
      expect.arrayContaining([
        "next.config.mjs",
        "src/app/layout.tsx",
        "src/app/page.tsx",
        "src/app/health/route.ts",
      ]),
    );
  });

  it("uses the project name in the layout metadata", () => {
    const layout = nextFrontendProvider
      .createFiles("demo", {})
      .find((f) => f.filename === "src/app/layout.tsx");
    expect(layout?.content).toContain("demo");
  });

  it("adds health-card.tsx only when a backend is set", () => {
    const without = nextFrontendProvider.createFiles("demo", {}).map((f) => f.filename);
    const withBackend = nextFrontendProvider
      .createFiles("demo", { backendName: "api" })
      .map((f) => f.filename);
    expect(without).not.toContain("src/app/health-card.tsx");
    expect(withBackend).toContain("src/app/health-card.tsx");
  });

  it("ignores only the health route in Next.js incoming request logs (#1540)", async () => {
    const configFile = nextFrontendProvider
      .createFiles("demo", {})
      .find((f) => f.filename === "next.config.mjs");
    expect(configFile).toBeDefined();
    const content = String(configFile?.content);
    const load = async (basePath?: string) => {
      const previous = process.env.FLISK_BASE_PATH;
      if (basePath === undefined) delete process.env.FLISK_BASE_PATH;
      else process.env.FLISK_BASE_PATH = basePath;
      try {
        const encoded = Buffer.from(content, "utf8").toString("base64");
        const mod = (await import(
          `data:text/javascript;base64,${encoded}#${basePath ?? "host"}`
        )) as {
          default: {
            logging?: { incomingRequests?: { ignore?: RegExp[] } };
          };
        };
        return mod.default.logging?.incomingRequests?.ignore ?? [];
      } finally {
        if (previous === undefined) delete process.env.FLISK_BASE_PATH;
        else process.env.FLISK_BASE_PATH = previous;
      }
    };

    const hostIgnore = await load(undefined);
    expect(hostIgnore.some((re) => re.test("/health"))).toBe(true);
    expect(hostIgnore.some((re) => re.test("/health/"))).toBe(true);
    expect(hostIgnore.some((re) => re.test("/"))).toBe(false);
    expect(hostIgnore.some((re) => re.test("/dashboard/health"))).toBe(false);
    expect(hostIgnore.some((re) => re.test("/api/health"))).toBe(false);

    const prefixedIgnore = await load("/site");
    expect(prefixedIgnore.some((re) => re.test("/health/"))).toBe(true);
    expect(prefixedIgnore.some((re) => re.test("/site/health"))).toBe(true);
    expect(prefixedIgnore.some((re) => re.test("/site/health/"))).toBe(true);
    expect(prefixedIgnore.some((re) => re.test("/site/"))).toBe(false);
    expect(prefixedIgnore.some((re) => re.test("/site/dashboard/health"))).toBe(false);
  });
});
