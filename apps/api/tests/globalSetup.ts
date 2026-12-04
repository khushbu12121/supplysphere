import { ChildProcess, spawn } from "node:child_process";
import path from "node:path";
import { migrate } from "../scripts/migrate";

let planning: ChildProcess | null = null;

async function waitFor(url: string, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timed out waiting for ${url}`);
}

export async function setup() {
  const db = process.env.TEST_DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5432/supplysphere_test";
  await migrate(db, { reset: true, quiet: true });
  // Real FastAPI planning service for Express↔Python integration tests (unless one is provided).
  if (!process.env.TEST_PLANNING_URL) {
    planning = spawn(process.env.PYTHON ?? "python3", ["-m", "uvicorn", "app.main:app", "--port", "8765", "--log-level", "warning"], {
      cwd: path.join(__dirname, "..", "..", "..", "services", "planning"),
      stdio: "ignore",
    });
    await waitFor("http://127.0.0.1:8765/health");
  }
}

export async function teardown() {
  planning?.kill("SIGTERM");
}
