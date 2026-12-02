import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";

const execute = promisify(execFile);

test("imports and verifies an offline legacy snapshot against the local Worker", async ({ context, baseURL }) => {
  const directory = await mkdtemp(join(tmpdir(), "subboost-legacy-e2e-"));
  const session = join(directory, "access.secret");
  const bundle = join(directory, "bundle.json");
  const receipt = join(directory, "receipt.secret.json");
  const origin = new URL(baseURL!).origin;
  const tools = resolve("local/scripts/information-migration");
  const run = (...args: string[]) => execute("python3", args, { cwd: tools, timeout: 30_000 });

  try {
    const access = (await context.cookies(origin)).find((cookie) => cookie.name === "CF_Authorization");
    expect(access).toBeDefined();
    await writeFile(session, access!.value, { mode: 0o600 });
    await run("-c", [
      "import sys",
      "from pathlib import Path",
      "from migrate import save_json",
      "from test_migrate import fixture",
      "manifest, snapshots = fixture()",
      "root = Path(sys.argv[1])",
      "save_json(root / 'manifest.json', manifest)",
      "for node, sample in snapshots.items(): save_json(root / (node + '.json'), sample)",
    ].join("\n"), directory);
    await run("migrate.py", "export", "--manifest", join(directory, "manifest.json"),
      "--kv-directory", directory, "--output", bundle);
    await run("migrate.py", "import", "--bundle", bundle, "--dry-run");
    for (let attempt = 0; attempt < 2; attempt++) {
      await run("migrate.py", "import", "--bundle", bundle, "--origin", origin,
        "--access-session", session, "--receipt", receipt, "--apply");
    }
    const verification = await run("migrate.py", "verify", "--bundle", bundle, "--receipt", receipt, "--access-session", session);
    expect(JSON.parse(verification.stdout)).toMatchObject({ bundle: "verified", sources: ["huanayun", "azure"], subscription: "verified" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
