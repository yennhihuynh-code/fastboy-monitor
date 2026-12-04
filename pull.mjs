#!/usr/bin/env node
// Download the text source files of a Newzensite project into a local folder.
//
//   node newzensite-mcp/pull.mjs <project_id> <local_root>
//
// Same as the MCP tool pull_project. Pair with push.mjs / push_files.
// Token: saved by login.mjs (or NEWZEN_TOKEN); asks for a new one if expired.

import { pullProject } from "./lib.mjs";

const [projectId, root] = process.argv.slice(2);
if (!projectId || !root) {
  console.error("Usage: node pull.mjs <project_id> <local_root>");
  process.exit(1);
}
const r = await pullProject(projectId, root);
for (const f of r.failed) console.error(`skip ${f}`);
console.log(`Pulled ${r.ok}/${r.total} files into ${root}`);
