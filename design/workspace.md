# Workspace

Durable file storage for Agents. A virtual filesystem backed by Durable Object SQLite with optional R2 spillover for large files. Includes symlinks, glob, diff, and streaming I/O.

**Status:** deprecated (`@cloudflare/shell`). The source was removed from this repo; the last released source is at the git tag `@cloudflare/shell@0.5.0`. Agent workspaces are now a `Workspace` from [`@cloudflare/computer`](https://github.com/cloudflare/computer); Think and Agent Skills accept only that. This record describes the Shell design for anyone migrating data out of it. See [Migrating to `@cloudflare/computer`](../docs/shell/migrating-to-computer.md).

## Problem

Agents that do code generation, document editing, or file management need a persistent filesystem. Durable Objects provide SQLite, but SQLite has a 2 MB row size limit and no filesystem abstraction. R2 can store large files but has per-request latency. Neither alone is a good fit for a general-purpose agent workspace.

We need a filesystem API that:

- Stores small files with zero network overhead (inline in SQLite)
- Handles large files without hitting DO storage limits (spill to R2)
- Provides POSIX-like operations (read, write, delete, mkdir, cp, mv, symlink, glob)
- Can be used as a backend for `@cloudflare/codemode` (via `stateTools`) to run stateful code against the virtual filesystem
- Works within a single Durable Object with no external coordination

## Key decisions

### Why hybrid SQLite + R2, not pure R2?

Latency. Most agent files are small — config files, prompts, code snippets, tool outputs. Inline SQLite avoids a network round-trip for reads and writes. R2 is only used when a file exceeds the inline threshold, which is rare in practice. The threshold defaults to 1.5 MB, safely below the ~2 MB DO SQLite row limit.

### Why a flat table with path + parent_path, not a tree?

Simplicity. A single table with `path` as primary key and an index on `parent_path` covers all access patterns:

- **readDir:** `WHERE parent_path = ?`
- **glob:** `WHERE path LIKE ? ESCAPE '\'` with a prefix filter, then regex match in JS
- **recursive rm/cp:** `WHERE path LIKE ?%` to find all descendants
- **stat/read/write:** `WHERE path = ?`

No joins, no recursive CTEs, no adjacency list traversal. The tradeoff is that `mv` on a directory with many descendants requires `cp + rm` (re-inserting all rows), but single-file `mv` is a cheap `UPDATE`.

### Why no built-in process execution?

Workers have no process spawning capability. For code execution against a workspace, use `@cloudflare/codemode` with `stateTools(workspace)` from `@cloudflare/shell/workers`. This keeps `Workspace` as a pure durable filesystem with no mandatory runtime dependency on the execution layer.

### Why experimental?

The API surface is large: files, directories, symlinks, glob, diff, streaming, change events, observability. We want real usage feedback before committing to stability guarantees. Known areas that may change:

- Streaming write optimization (currently collects all chunks before deciding storage)
- Multi-workspace transactions
- File locking / conflict resolution

### Why per-instance Workspace instead of a mixin on Agent?

Agents may need multiple workspaces with different configurations — different namespaces, different R2 buckets, different execution settings. Composition (`new Workspace({ sql, ...opts })`) is more flexible than inheritance. The `SqlBackend` interface is minimal (`query` + `run`), and the constructor auto-detects `SqlStorage` (DO) and `D1Database` directly, so Workspace works with any SQL source — not just Agents.

### Why symlinks?

AI coding agents commonly create symlinks. Omitting them would create a class of "works locally but not in workspace" bugs. The implementation is straightforward — a `type = 'symlink'` row with a `target` column and chain resolution.

### Why namespace rather than separate DOs?

Multiple workspaces in one DO share the same SQLite database and alarm lifecycle. Separate DOs would require cross-DO coordination for operations that span workspaces. The namespace approach keeps everything in-process while providing table-level isolation.

## Tradeoffs

**No streaming writes to R2 in parallel.** `writeFileStream()` collects all chunks before deciding inline vs R2. This means the full file content must fit in memory. A size hint parameter could allow streaming directly to R2 for known-large files.

**State sessions don't survive hibernation.** `StateSession` holds cwd and env in memory. If the Durable Object hibernates, session state is lost. Serializing cwd/env to SQLite on each exec and restoring on wake is a potential future enhancement.

**`r2Prefix` collision risk.** Two agents sharing the same R2 bucket with the same (or empty default) prefix will collide on R2 keys. This is a configuration responsibility — not enforced by the runtime. Documenting the risk prominently would help.

**No file locking.** Concurrent writes to the same path from multiple connections are last-write-wins via SQLite's serialized writes. Acceptable for single-agent usage but problematic if multiple agents or connections write to the same workspace simultaneously.

**Glob is SQL prefix + JS regex.** The glob implementation extracts a literal prefix from the pattern for SQL `LIKE` filtering, then applies a full regex match in JS. This covers common patterns (`*.ts`, `src/**/*.js`) but may diverge from POSIX glob semantics on edge cases.

**Directory mv is O(n).** Moving a directory with many descendants falls back to `cp + rm` (re-inserting all rows and their R2 objects). Single-file and symlink `mv` is O(1) via SQL `UPDATE`. This is acceptable for typical agent workloads where directories are small, but could be expensive for large trees.
