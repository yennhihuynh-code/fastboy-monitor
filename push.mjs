#!/usr/bin/env node
// Push local edits of a Newzensite project and create a build (same as the MCP tool push_files).
//
//   node newzensite-mcp/push.mjs <project_id> <local_root> [--dry] [file ...]
//
// - No file list: every text file under <local_root> is compared with the server copy and
//   only the ones that differ are sent (package.json / lockfiles are skipped).
// - More than 20 files are sent in chunks; each chunk waits for its build.
// - --dry: only print what would be sent.
// Token: saved by login.mjs (or NEWZEN_TOKEN); asks for a new one if expired.

import { diffLocal, pushChanges } from "./lib.mjs";

const args = process.argv.slice(2);
const dry = args.includes("--dry");
const [projectId, root, ...files] = args.filter((a) => a !== "--dry");
if (!projectId || !root) {
  console.error("Usage: node push.mjs <project_id> <local_root> [--dry] [file ...]");
  process.exit(1);
}

const changed = await diffLocal(projectId, root, files);
console.log(`${changed.length} changed file(s):`);
for (const c of changed) console.log(`  ${c.action}\t${c.path}`);
if (!changed.length || dry) process.exit(0);

const results = await pushChanges(projectId, changed, { log: (s) => console.log(s) });
const failed = results.find((r) => typeof r.build === "object" && !r.build.ok);
if (failed) {
  if (failed.log_tail) console.log(failed.log_tail);
  process.exit(1);
}
process.exit(0);
