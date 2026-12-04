/**
 * API documentation contract (Assessment 13): every route mounted in Express must be
 * documented in docs/openapi.yaml, and every documented route must exist.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Router } from "express";
import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { app } from "./helpers";

type Layer = { route?: { path: string; methods: Record<string, boolean> }; name: string; handle: Router & { stack?: Layer[] }; regexp: RegExp };

function collect(stack: Layer[], prefix = ""): string[] {
  const out: string[] = [];
  for (const l of stack) {
    if (l.route) {
      for (const m of Object.keys(l.route.methods)) out.push(`${m.toUpperCase()} ${prefix}${l.route.path}`);
    } else if (l.name === "router" && l.handle.stack) {
      // Express 4 mount regexp looks like ^\/api\/v1\/?(?=\/|$)  →  /api/v1
      const src = l.regexp.source.replace(/^\^/, "").replace(/\\\/\?\(\?=\\\/\|\$\)$/, "").replace(/\\\//g, "/");
      out.push(...collect(l.handle.stack, prefix + src));
    }
  }
  return out;
}

describe("OpenAPI contract", () => {
  const spec = YAML.parse(readFileSync(path.join(__dirname, "..", "..", "..", "docs", "openapi.yaml"), "utf8"));
  const documented = new Set(Object.entries(spec.paths as Record<string, Record<string, unknown>>).flatMap(([p, ops]) => Object.keys(ops).map((m) => `${m.toUpperCase()} ${p}`)));
  const express = collect((app as unknown as { _router: { stack: Layer[] } })._router.stack)
    .filter((r) => r.includes("/api/v1/"))
    .map((r) => r.replace(" /api/v1", " ").replace(/:(\w+)/g, "{$1}").replace(/(.)\/$/, "$1"));

  it("finds the mounted routes", () => {
    expect(express.length).toBeGreaterThan(80);
  });

  it("documents every Express route", () => {
    const missing = express.map((r) => r.replace(/^(\w+) (.*)$/, "$1 $2")).filter((r) => !documented.has(r.replace(/^([A-Z]+) \/?/, "$1 /")));
    expect(missing).toEqual([]);
  });

  it("has no documented route that is not implemented", () => {
    const impl = new Set(express.map((r) => r.replace(/^([A-Z]+) \/?/, "$1 /")));
    expect([...documented].filter((d) => !impl.has(d))).toEqual([]);
  });
});
