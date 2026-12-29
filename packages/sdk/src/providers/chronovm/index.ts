/**
 * ChronoVM (https://chronovm.com) KVM microVM sandboxes through its Edge REST API, with the native
 * `fetch` and no other package. Written against the public adapter boundary only: every import is a
 * Node builtin, a file in its own directory, or `/provider`, so the adapter can move to a package
 * its maintainers own, exactly like the E2B adapter.
 *
 * Wire format, checked against the live API and the computesdk ChronoVM provider:
 * `https://chronovm.com`, `Authorization: Bearer <CHRONOVM_API_KEY>`, `/edge/v1/sandboxes` with
 * `/exec`, `/files`, `/sleep`, `/wake`, `/stop` and `/checkpoint` under each sandbox, and
 * `/edge/v1/snapshots` for snapshots. A create answers `{ vm_id }`; a list answers
 * `{ sandboxes: [...] }` whose entries carry `vm_name`/`sandbox_id`, `status` (`running` or
 * `sleeping`), `template`, `vcpus`, `mem_mib` and `created_at`; an exec answers `{ daemon: {
 * exit_code, clean_stdout } }`; a checkpoint answers `{ daemon: { ckpt_id } }`.
 *
 * ChronoVM has one plane (`api`), so `box.native` and `provider.api` are the same surface with the
 * sandbox's ID filled into `{id}` placeholders. There is no official SDK package, so `sdk()` is not
 * bound and rejects with `unsupported`, naming `native.request` instead.
 */
import { randomUUID } from "node:crypto";
import {
  createHttpClient,
  createNativeApi,
  type CreateInput,
  type ExecInput,
  type ExecResult,
  type Fetch,
  type FileInfo,
  type JsonValue,
  type Labels,
  type NativeApi,
  type Preview,
  type Provider,
  type SandboxInfo,
} from "../../provider.js";
import { isJsonObject } from "../../shared/json.js";
import { quote } from "../../shared/shell.js";
import { chronovmError, fail, mapChronoVMError, provider } from "./errors.js";
import {
  isArray,
  isNonEmptyString,
  isObject,
  isString,
  isWholeNumber,
} from "./narrow.js";

export type ChronoVMPlane = "api";

export type ChronoVMCapability = "pause" | "snapshot" | "snapshot-delete" | "size";

export interface ChronoVMOptions {
  /** Defaults to CHRONOVM_API_KEY. */
  apiKey?: string;
  /** Default: CHRONOVM_BASE_URL, else https://chronovm.com */
  baseUrl?: string;
  /** The template new sandboxes start from. Default: chosen from the requested size. */
  template?: string;
  /** Deadline for each control-plane request in ms. Default: 60 seconds. */
  requestTimeoutMs?: number;
  /** For tests. */
  fetch?: Fetch;
}

/** `box.native`: ChronoVM's Edge API with this adapter's key, `{id}` bound to the sandbox. */
export type ChronoVMNative = NativeApi<ChronoVMPlane>;

export type ChronoVMProvider = Provider<ChronoVMNative, ChronoVMCapability> & {
  /** Account-level calls, such as `api.request("GET", "/edge/v1/snapshots")`. */
  readonly api: NativeApi<ChronoVMPlane>;
};

/**
 * ChronoVM's sizes, from the computesdk provider's metadata: the template fixes the hardware, and a
 * size request picks the template that can carry it.
 */
const sizes = {
  base: { cpu: 1, memoryMb: 2048 },
  "smp-4vcpu": { cpu: 4, memoryMb: 4096 },
  "smp-8vcpu": { cpu: 8, memoryMb: 8192 },
} as const;

type ChronoVMSize = keyof typeof sizes;

const presets: Record<"small" | "medium" | "large", ChronoVMSize> = {
  small: "base",
  medium: "smp-4vcpu",
  large: "smp-8vcpu",
};

/** The size names, in declaration order, for error messages that list what ChronoVM offers. */
const sizeNames: readonly ChronoVMSize[] = [
  "base",
  "smp-4vcpu",
  "smp-8vcpu",
] as const satisfies readonly ChronoVMSize[];

function offerList(): string {
  return sizeNames
    .map((name) => `${name} (${sizes[name].cpu} vCPU / ${sizes[name].memoryMb} MiB)`)
    .join(", ");
}

/** The size a `CreateInput.size` asks for, as one of ChronoVM's size names. Fails closed on a miss. */
function sizeOf(size: NonNullable<CreateInput["size"]>): ChronoVMSize {
  if (isString(size)) return presets[size];

  if (size.diskGb !== undefined)
    throw fail(
      "the disk size comes with the machine size; omit diskGb and resize it later",
      "unsupported",
    );

  const match = sizeNames.find(
    (name) => sizes[name].cpu === size.cpu && sizes[name].memoryMb === size.memoryMb,
  );

  if (!match)
    throw fail(
      `No size has ${size.cpu} vCPU / ${size.memoryMb} MiB. ChronoVM offers ${offerList()}`,
      "unsupported",
    );

  return match;
}

/** Template selection based on resource requests, mirroring the computesdk provider. */
function templateOf(template: string | undefined, size: ChronoVMSize): string {
  if (template) return template;

  const spec = sizes[size];

  if (spec.cpu >= 6 || spec.memoryMb > 8192) return "smp-8vcpu";

  if (spec.cpu >= 2 || spec.memoryMb > 2048) return "smp-4vcpu";

  return "base";
}

/** The label that carries the SDK's sandbox key, as every other adapter names it. */
const keyLabel = "sandbox-sdk-key";

/** A sandbox this adapter created or found, enough to reach it and report it. */
interface ChronoVMSandbox {
  id: string;
  template: string;
  createdAt: number;
  labels: Labels;
  key: string | undefined;
  state: SandboxInfo["state"];
}

/** Resolved auth credentials and config, read once per provider instance. */
interface ChronoVMAuth {
  baseUrl: string;
  apiKey: string;
}

/** Resolves the ChronoVM configuration from options and environment. Throws `auth` when the key is missing. */
function resolveAuth(options: ChronoVMOptions): ChronoVMAuth {
  const baseUrl = (
    options.baseUrl ??
    process.env.CHRONOVM_BASE_URL ??
    "https://chronovm.com"
  ).replace(/\/+$/, "");

  const apiKey = (options.apiKey ?? process.env.CHRONOVM_API_KEY)?.trim();

  if (!apiKey)
    throw fail(
      "the API key is missing. Authentication is required. Set CHRONOVM_API_KEY or pass apiKey",
      "auth",
    );

  return { baseUrl, apiKey };
}

/** The `daemon` object of an exec or checkpoint answer, narrowed to the fields the adapter reads. */
interface DaemonAnswer {
  exitCode: number | undefined;
  cleanStdout: string | undefined;
  ckptId: string | undefined;
}

/** Reads the `daemon` member of a ChronoVM answer, guarding every field it touches. */
function daemonOf(raw: JsonValue | undefined): DaemonAnswer | undefined {
  if (!isJsonObject(raw)) return undefined;

  const daemon = raw.daemon;

  if (!isObject(daemon)) return undefined;

  const exitCode = "exit_code" in daemon ? daemon.exit_code : undefined;
  const cleanStdout = "clean_stdout" in daemon ? daemon.clean_stdout : undefined;
  const ckptId = "ckpt_id" in daemon ? daemon.ckpt_id : undefined;

  return {
    exitCode: isWholeNumber(exitCode) ? exitCode : undefined,
    cleanStdout: isString(cleanStdout) ? cleanStdout : undefined,
    ckptId: isNonEmptyString(ckptId) ? ckptId : undefined,
  };
}

/** One entry of `GET /edge/v1/sandboxes`, narrowed to the fields the adapter reads. */
interface SandboxEntry {
  id: string;
  template: string;
  createdAt: number;
  state: SandboxInfo["state"];
}

/** ChronoVM's sandbox states, as the computesdk provider reads them. */
const liveStates = new Set(["running", "sleeping"]);

/** Reads one sandbox-list entry. `vm_name` is the ID the create answered; `sandbox_id` is its fallback. */
function entryOf(raw: JsonValue | undefined): SandboxEntry | undefined {
  if (!isJsonObject(raw)) return undefined;

  const name = raw.vm_name;
  const fallback = raw.sandbox_id;
  const id = isNonEmptyString(name) ? name : isNonEmptyString(fallback) ? fallback : undefined;

  if (id === undefined) return undefined;

  const status = raw.status;
  const template = raw.template;
  const created = raw.created_at;
  const createdAt = isString(created) ? Date.parse(created) : Number.NaN;

  return {
    id,
    template: isNonEmptyString(template) ? template : "base",
    createdAt: Number.isFinite(createdAt) ? createdAt : 0,
    state: isString(status) && status === "sleeping" ? "paused" : "running",
  };
}

/** The SDK's view of a sandbox: the key moves out of the labels. */
function toInfo(sandbox: ChronoVMSandbox): SandboxInfo {
  const { key, labels, state, createdAt } = sandbox;

  return key === undefined
    ? { id: sandbox.id, labels, state, createdAt }
    : { id: sandbox.id, key, labels, state, createdAt };
}

/** Marks a command's exit as a timeout, the way `timeout(1)` does: 124 on TERM, 137 on KILL. */
const timeoutExitCodes = new Set([124, 137]);

/** The body of `POST /edge/v1/sandboxes`, as the computesdk provider sends it. */
interface CreateBody {
  template: string;
  vcpus: number;
  mem_mib: number;
  env?: Record<string, string>;
}

/**
 * ChronoVM's Edge API. One plane, `api`, for every call; the sandbox's ID is filled into `{id}`
 * placeholders by {@link createNativeApi}. No official SDK package exists, so `sdk()` is unbound.
 */
export function chronovm(options: ChronoVMOptions = {}): ChronoVMProvider {
  const auth = resolveAuth(options);
  const requestTimeoutMs = options.requestTimeoutMs ?? 60_000;
  const sandboxes = new Map<string, ChronoVMSandbox>();
  const natives = new Map<string, ChronoVMNative>();

  const http = createHttpClient<ChronoVMPlane>({
    provider,
    label: "ChronoVM",
    defaultPlane: "api",
    fetch: options.fetch,
    timeoutMs: requestTimeoutMs,
    mapError: mapChronoVMError,
    authHint: "Check CHRONOVM_API_KEY and CHRONOVM_BASE_URL.",
    secrets: () => [options.apiKey, process.env.CHRONOVM_API_KEY],
    planes: {
      api: {
        baseUrl: () => auth.baseUrl,
        auth: () => ({ Authorization: `Bearer ${auth.apiKey}` }),
      },
    },
  });

  const sandboxPath = (id: string, route = "") => ({
    path: `/edge/v1/sandboxes/{id}${route}`,
    params: { id },
    sandboxId: id,
  });

  /**
   * One command over `POST /edge/v1/sandboxes/{id}/exec`. ChronoVM buffers the whole run and answers
   * once, so stdout and stderr arrive together in `clean_stdout`; the adapter splits them at the
   * marker the computesdk provider's wrapper writes, then reports each stream.
   */
  async function exec(id: string, input: ExecInput): Promise<ExecResult> {
    if (input.signal?.aborted) return { exitCode: null, timedOut: true };

    // ChronoVM takes whole seconds and caps a command at 600; the adapter's own deadline backs it up.
    const timeoutSecs = Math.max(1, Math.min(600, Math.ceil(input.timeoutMs / 1000)));

    const env = Object.entries(input.env);

    let inner = input.command;

    if (input.cwd) inner = `cd ${quote(input.cwd)} && ${inner}`;

    if (env.length > 0) {
      const prefix = env
        .map(([key, value]) => {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
            throw fail(`invalid environment variable name: ${key}`, "invalid_argument", {
              sandboxId: id,
            });

          return `export ${key}=${quote(value)}`;
        })
        .join("; ");

      inner = `${prefix}; ${inner}`;
    }

    if (input.stdin !== undefined) inner = `printf '%s' ${quote(input.stdin)} | ${inner}`;

    // The computesdk wrapper: run the command with stderr to a temp file, then print the separator
    // and the captured stderr, so one round-trip carries both streams.
    const separator = "__SDK_ERR_SEP__";

    const wrapped =
      `__ef=/tmp/.sdk_err_$$; (${inner}) 2>"$__ef"; __rc=$?; ` +
      `printf '${separator}'; cat "$__ef" 2>/dev/null; rm -f "$__ef"; exit $__rc`;

    const raw = await http.json({
      method: "POST",
      ...sandboxPath(id, "/exec"),
      body: { cmd: wrapped, timeout_secs: timeoutSecs },
      timeoutMs: Math.max(input.timeoutMs + 30_000, requestTimeoutMs),
    });

    const daemon = daemonOf(raw);
    const exitCode = daemon?.exitCode ?? 1;
    const timedOut = timeoutExitCodes.has(exitCode);

    if (daemon?.cleanStdout !== undefined) {
      const text = daemon.cleanStdout;
      const split = text.lastIndexOf(separator);

      if (split >= 0) {
        const stdout = text.slice(0, split);
        const stderr = text.slice(split + separator.length);

        if (stdout) input.onChunk({ stream: "stdout", text: stdout });

        if (stderr) input.onChunk({ stream: "stderr", text: stderr });
      } else if (text) input.onChunk({ stream: "stdout", text });
    }

    return { exitCode, timedOut };
  }

  /** A short guest command for the adapter itself: its stdout, or a failure on a non-zero exit. */
  async function guest(id: string, command: string, timeoutMs = 30_000): Promise<string> {
    let stdout = "";

    const result = await exec(id, {
      command,
      cwd: "/workspace",
      env: {},
      timeoutMs,
      onChunk: (chunk) => {
        if (chunk.stream === "stdout") stdout += chunk.text;
      },
    });

    if (result.timedOut) throw fail("a guest command timed out", "timeout", { sandboxId: id });

    if (result.exitCode !== 0)
      throw fail(`a guest command failed (exit ${result.exitCode})`, "provider", { sandboxId: id });

    return stdout;
  }

  /** Reads a sandbox by ID from the list endpoint, or throws `not_found`. */
  async function readSandbox(id: string): Promise<ChronoVMSandbox> {
    const raw = await http.json({ method: "GET", path: "/edge/v1/sandboxes" });

    const list = isJsonObject(raw) ? raw.sandboxes : undefined;

    if (!isArray(list)) throw fail("the sandbox list is not an array", "provider");

    for (const entry of list) {
      const parsed = entryOf(entry);

      if (parsed?.id === id) {
        // Preserve labels and key from the Map if we already know this sandbox.
        const known = sandboxes.get(parsed.id);

        return {
          id: parsed.id,
          template: parsed.template,
          createdAt: parsed.createdAt || Date.now(),
          labels: known?.labels ?? {},
          key: known?.key,
          state: parsed.state,
        };
      }
    }

    throw fail(`sandbox ${id} not found`, "not_found", { sandboxId: id });
  }

  /** The sandbox this adapter knows about, or a fresh read of it. */
  async function ensureSandbox(id: string): Promise<ChronoVMSandbox> {
    const known = sandboxes.get(id);

    if (known) return known;

    const found = await readSandbox(id);

    sandboxes.set(id, found);

    return found;
  }

  function forget(id: string) {
    sandboxes.delete(id);
    natives.delete(id);
  }

  /** `false` when the sandbox was already gone. */
  async function kill(id: string): Promise<boolean> {
    try {
      await http.request({
        method: "POST",
        ...sandboxPath(id, "/stop"),
        body: {},
      });
      forget(id);

      return true;
    } catch (cause) {
      if (cause instanceof Error && "code" in cause && cause.code === "not_found") return false;
      throw cause;
    }
  }

  /** Every live sandbox ChronoVM lists, as SDK views. */
  async function listSandboxes(): Promise<ChronoVMSandbox[]> {
    const raw = await http.json({ method: "GET", path: "/edge/v1/sandboxes" });
    const list = isJsonObject(raw) ? raw.sandboxes : undefined;

    if (!isArray(list)) return [];

    const found: ChronoVMSandbox[] = [];

    for (const entry of list) {
      const parsed = entryOf(entry);

      if (!parsed) continue;

      const state = parsed.state === "paused" ? "sleeping" : "running";

      if (!liveStates.has(state)) continue;

      // Preserve labels and key from the Map if we already know this sandbox.
      const known = sandboxes.get(parsed.id);

      const sandbox: ChronoVMSandbox = {
        id: parsed.id,
        template: parsed.template,
        createdAt: parsed.createdAt || Date.now(),
        labels: known?.labels ?? {},
        key: known?.key,
        state: parsed.state,
      };

      sandboxes.set(parsed.id, sandbox);
      found.push(sandbox);
    }

    return found;
  }

  const api = createNativeApi<ChronoVMPlane>({ http, placeholder: "id" });

  const files: Provider["files"] = {
    writeCreatesParents: true,

    async read(id, path) {
      await ensureSandbox(id);

      const response = await http.request({
        method: "GET",
        ...sandboxPath(id, "/files"),
        query: { path },
        headers: { accept: "application/octet-stream" },
        timeoutMs: 300_000,
        maxBytes: 2 ** 32,
      });

      return response.body;
    },

    async write(id, path, data) {
      await ensureSandbox(id);

      await http.request({
        method: "PUT",
        ...sandboxPath(id, "/files"),
        query: { path },
        // A copy owns a plain ArrayBuffer, which fetch's BodyInit requires.
        body: new Uint8Array(data),
        headers: { "content-type": "application/octet-stream" },
        timeoutMs: 300_000,
      });
    },

    async list(id, path) {
      await ensureSandbox(id);

      const stdout = await guest(
        id,
        `for f in ${quote(path)}/* ${quote(path)}/.*; do [ -e "$f" ] || continue; ` +
          `n="$(basename "$f")"; { [ "$n" = "." ] || [ "$n" = ".." ]; } && continue; ` +
          `if [ -d "$f" ]; then t=d; else t=f; fi; sz=$(wc -c < "$f" 2>/dev/null || echo 0); ` +
          `printf '%s|%s|%s\\n' "$t" "$sz" "$n"; done`,
      );

      const entries: FileInfo[] = [];

      for (const line of stdout.split("\n")) {
        if (!line) continue;

        const cut = line.lastIndexOf("|");

        if (cut < 0) continue;

        const name = line.slice(cut + 1);
        const head = line.slice(0, cut);
        const bar = head.lastIndexOf("|");

        if (bar < 0) continue;

        const kind = head.slice(0, bar);
        const sizeText = head.slice(bar + 1);
        const size = Number.parseInt(sizeText, 10);

        entries.push({
          path: `${path.replace(/\/+$/, "")}/${name}`,
          type: kind === "d" ? "directory" : "file",
          size: Number.isFinite(size) ? size : 0,
          modifiedAt: 0,
        });
      }

      return entries;
    },

    async stat(id, path) {
      await ensureSandbox(id);

      const stdout = await guest(id, `stat --format='%F|%s|%Y' -- ${quote(path)}`, 10_000);
      const parts = stdout.trim().split("|");

      if (parts.length < 3)
        throw fail(`no such file: ${path}`, "file_not_found", { sandboxId: id });

      const [kind, sizeText, timeText] = parts;
      const size = Number.parseInt(sizeText ?? "0", 10);
      const seconds = Number.parseInt(timeText ?? "0", 10);

      return {
        path,
        type: (kind ?? "").toLowerCase().includes("directory") ? "directory" : "file",
        size: Number.isFinite(size) ? size : 0,
        modifiedAt: Number.isFinite(seconds) ? seconds * 1000 : 0,
      };
    },

    async remove(id, path, removeOptions) {
      await ensureSandbox(id);

      await guest(id, `rm -${removeOptions.recursive ? "rf" : "f"} -- ${quote(path)}`, 10_000);
    },

    async mkdir(id, path) {
      await ensureSandbox(id);

      await guest(id, `mkdir -p -- ${quote(path)}`, 10_000);
    },
  };

  const providerObject: ChronoVMProvider = {
    name: provider,
    keyMode: "best-effort",
    capabilities: new Set<ChronoVMCapability>([
      "pause",
      "snapshot",
      "snapshot-delete",
      "size",
    ]),

    api,

    async create(input) {
      if (input.network !== undefined && input.network !== "all")
        throw fail("network policies are not supported", "unsupported");

      const requested = input.size === undefined ? undefined : sizeOf(input.size);
      const template = templateOf(input.from ?? options.template, requested ?? "base");
      const spec = sizes[requested ?? "base"];

      const body: CreateBody = {
        template,
        vcpus: spec.cpu,
        mem_mib: spec.memoryMb,
      };

      if (input.env !== undefined && Object.keys(input.env).length > 0) body.env = input.env;

      const raw = await http.json({
        method: "POST",
        path: "/edge/v1/sandboxes",
        body,
      });

      const vmId = isJsonObject(raw) ? raw.vm_id : undefined;

      if (!isNonEmptyString(vmId)) throw fail("the create answer carries no vm_id", "provider");

      const sandbox: ChronoVMSandbox = {
        id: vmId,
        template,
        createdAt: Date.now(),
        labels: { ...input.labels },
        key: input.key,
        state: "running",
      };

      sandboxes.set(vmId, sandbox);

      return toInfo(sandbox);
    },

    async find(key) {
      const listed = await listSandboxes();
      const match = listed.find((sandbox) => sandbox.labels[keyLabel] === key);

      return match ? toInfo(match) : undefined;
    },

    async connect(id) {
      const found = await readSandbox(id);
      const known = sandboxes.get(id);

      // Keep the labels and key this adapter recorded, if it has them.
      const merged: ChronoVMSandbox = known
        ? { ...found, labels: known.labels, key: known.key }
        : found;

      sandboxes.set(id, merged);

      return toInfo(merged);
    },

    async list(labels) {
      const listed = await listSandboxes();

      return listed
        .filter((sandbox) =>
          Object.entries(labels).every(([key, value]) => sandbox.labels[key] === value),
        )
        .map(toInfo);
    },

    async destroy(id) {
      await kill(id);
    },

    exec: (id, input) => exec(id, input),

    files,

    async previewUrl(id, port) {
      const sandbox = await ensureSandbox(id);
      const host = auth.baseUrl.replace(/^https?:\/\//, "");

      const preview: Preview = {
        url: `https://${host}/edge/app/${port}-${encodeURIComponent(sandbox.id)}/`,
      };

      return preview;
    },

    native(id) {
      let value = natives.get(id);

      if (!value) {
        value = createNativeApi<ChronoVMPlane>({ http, placeholder: "id", sandboxId: id });
        natives.set(id, value);
      }

      return value;
    },

    async pause(id) {
      await ensureSandbox(id);
      await http.request({
        method: "POST",
        ...sandboxPath(id, "/sleep"),
        body: {},
      });

      const known = sandboxes.get(id);

      if (known) sandboxes.set(id, { ...known, state: "paused" });
    },

    async resume(id) {
      await ensureSandbox(id);
      await http.request({
        method: "POST",
        ...sandboxPath(id, "/wake"),
        body: {},
      });

      const known = sandboxes.get(id);

      if (known) sandboxes.set(id, { ...known, state: "running" });
    },

    async snapshot(id) {
      await ensureSandbox(id);

      const ckptId = `snap-${randomUUID().slice(0, 13).replace(/-/g, "")}`;

      const raw = await http.json({
        method: "POST",
        ...sandboxPath(id, "/checkpoint"),
        body: { ckpt_id: ckptId },
        timeoutMs: 600_000,
      });

      const daemon = daemonOf(raw);
      const snapshotId = daemon?.ckptId ?? ckptId;

      return { id: snapshotId };
    },

    async deleteSnapshot(snapshotId) {
      try {
        await http.request({
          method: "DELETE",
          path: `/edge/v1/snapshots/{id}`,
          params: { id: snapshotId },
        });

        return true;
      } catch (cause) {
        if (cause instanceof Error && "code" in cause && cause.code === "not_found") return false;
        throw cause;
      }
    },

    async close(id) {
      await kill(id);
      forget(id);
    },
  };

  return providerObject;
}

/** Re-exported so the live test can build a provider from the type alone. */
export type { ChronoVMSandbox };

/** Wraps a ChronoVM failure, re-exported for the live test's error assertions. */
export { chronovmError };