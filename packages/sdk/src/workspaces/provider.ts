/** Capture and recovery through a provider's own file calls, for sandboxes the SDK cannot freeze. */
import { posix } from "node:path";
import { SandboxError } from "../errors.js";
import type { LiveWorkspace, ProviderWorkspace } from "../live-handle.js";
import type { FileInfo } from "../provider.js";
import { safeText } from "../sensitive.js";
import {
  changedPaths,
  inWorkspace,
  restoreTree,
  tooLarge,
  workspaceRoot,
  type Entry,
  type Tree,
} from "./tree.js";

const refuse = (workspace: ProviderWorkspace, message: string) =>
  new SandboxError(message, {
    code: "invalid_argument",
    provider: workspace.provider.name,
    sandboxId: workspace.id,
  });

/** Everything under `/workspace`, without the entries the provider owns. Refuses anything it cannot copy. */
async function listWorkspace(workspace: ProviderWorkspace): Promise<FileInfo[]> {
  const internal = (workspace.provider.files.internal ?? []).map(
    (name) => `${workspaceRoot}/${name}`,
  );

  const infos = await workspace.files.list(workspaceRoot, { recursive: true });
  const seen = new Set<string>();

  const kept = infos.filter(
    ({ path }) => !internal.some((owned) => path === owned || path.startsWith(`${owned}/`)),
  );

  for (const { path } of kept) {
    if (!inWorkspace(path) || posix.resolve(path) !== path || seen.has(path))
      throw refuse(workspace, "The provider listed an invalid or repeated path in /workspace.");
    seen.add(path);
  }

  return kept.sort((a, b) => (a.path < b.path ? -1 : 1));
}

interface Pass {
  tree: Tree;
  infos: FileInfo[];
}

async function readPass(workspace: ProviderWorkspace, maxBytes: number): Promise<Pass> {
  const infos = await listWorkspace(workspace);
  const tree = new Map<string, Entry>();

  for (const { path, type } of infos)
    if (type !== "file" && type !== "directory")
      throw refuse(
        workspace,
        `Workspace holds a symlink or special file: ${safeText(workspace.redactor, path)}. Nothing was saved. Remove it first.`,
      );

  if (infos.reduce((sum, { type, size }) => sum + (type === "file" ? size : 0), 0) > maxBytes)
    throw tooLarge(workspace, maxBytes);

  for (const { path, type, size, mode: rawMode } of infos) {
    const mode = rawMode === undefined ? undefined : rawMode & 0o7777;

    if (type !== "file") {
      tree.set(path, { kind: "directory", path, mode });
      continue;
    }

    const data = await workspace.files.read(path, { as: "bytes" });

    if (data.length !== size)
      throw refuse(
        workspace,
        `Read ${data.length} of ${size} bytes from ${safeText(workspace.redactor, path)}. Nothing was saved. Retry once nothing writes to /workspace.`,
      );

    tree.set(path, { kind: "file", path, mode, data });
  }

  return { tree, infos };
}

const stamps = (infos: FileInfo[]) =>
  JSON.stringify(infos.map(({ path, size, type, modifiedAt }) => [path, type, size, modifiedAt]));

/**
 * Two matching passes mean every file held still between the end of the first and the start of the second,
 * so together they are the workspace at that moment.
 */
export async function captureProvider(
  workspace: ProviderWorkspace,
  maxBytes: number,
): Promise<Tree> {
  const first = await readPass(workspace, maxBytes);
  const second = await readPass(workspace, maxBytes);

  if (
    stamps(first.infos) !== stamps(second.infos) ||
    changedPaths(first.tree, second.tree).length > 0
  )
    throw refuse(
      workspace,
      "Workspace changed while it was being read. Nothing was saved. Stop what writes to /workspace and retry.",
    );

  return second.tree;
}

/** Fills a sandbox the caller just created, then reads it back. The caller discards it if this throws. */
export async function writeFresh(workspace: LiveWorkspace, tree: Tree): Promise<number> {
  if (workspace.kind === "memory") return restoreTree(workspace, tree);
  const { files, provider, id, redactor } = workspace;

  if ((await listWorkspace(workspace)).length)
    throw refuse(workspace, "The new sandbox's /workspace is not empty, so files could be mixed.");

  // Parents sort before their children.
  const entries = [...tree.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
  const directories = entries.filter((entry) => entry.kind === "directory");
  let count = 0;

  for (const { path } of directories)
    try {
      await provider.files.mkdir(id, path);
    } catch (error) {
      throw redactor.error(error, provider.name, id);
    }

  for (const entry of entries)
    if (entry.kind === "file") {
      const { path, data, mode } = entry;
      await files.write(path, data, mode === undefined ? undefined : { mode });
      count++;
    }

  // Children first, and after the writes: a read-only directory would refuse them.
  for (const { path, mode } of directories.reverse())
    if (mode !== undefined && (await files.stat(path)).mode !== mode) await files.chmod(path, mode);

  const { tree: written } = await readPass(workspace, Number.MAX_SAFE_INTEGER);
  const different = changedPaths(tree, written);

  if (different.length)
    throw refuse(
      workspace,
      `The new sandbox does not match the save at ${different.length} path(s), starting with ${safeText(redactor, different[0] ?? "")}.`,
    );

  return count;
}
