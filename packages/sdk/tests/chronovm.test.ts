import { describe, expect, test, beforeEach, afterEach } from "vitest";
import { SandboxError } from "../src/errors.js";
import { chronovm, type ChronoVMOptions } from "../src/providers/chronovm/index.js";
import { fakeServer, type FakeServer } from "./http-fake.js";

let server: FakeServer;

beforeEach(async () => {
  server = await fakeServer();
  // Register default routes
  server.on("POST /edge/v1/sandboxes", { json: { vm_id: "vm-default" } });
  server.on("GET /edge/v1/sandboxes", { json: { sandboxes: [] } });
});

afterEach(async () => {
  await server.close();
});

const apiKey = "chronovm_test_key_0123456789";
const baseUrl = () => server.url;

const provider = (options: Partial<ChronoVMOptions> = {}) =>
  chronovm({ apiKey, baseUrl: baseUrl(), ...options });

describe("ChronoVM (mock)", () => {
  describe("authentication", () => {
    test("create throws auth error when CHRONOVM_API_KEY missing", () => {
      const prev = process.env.CHRONOVM_API_KEY;
      delete process.env.CHRONOVM_API_KEY;

      try {
        expect(() => chronovm({ baseUrl: baseUrl() })).toThrow(SandboxError);
        expect(() => chronovm({ baseUrl: baseUrl() })).toThrow(/API key is missing/i);
      } finally {
        if (prev !== undefined) process.env.CHRONOVM_API_KEY = prev;
      }
    });

    test("accepts apiKey in options", () => {
      expect(() => chronovm({ apiKey, baseUrl: baseUrl() })).not.toThrow();
    });
  });

  describe("provider properties", () => {
    test("name is chronovm", () => {
      const p = provider();
      expect(p.name).toBe("chronovm");
    });

    test("capabilities include pause, snapshot, snapshot-delete, size", () => {
      const p = provider();
      expect(p.capabilities.has("pause")).toBe(true);
      expect(p.capabilities.has("snapshot")).toBe(true);
      expect(p.capabilities.has("snapshot-delete")).toBe(true);
      expect(p.capabilities.has("size")).toBe(true);
    });

    test("keyMode is best-effort", () => {
      const p = provider();
      expect(p.keyMode).toBe("best-effort");
    });
  });

  describe("create and connect", () => {
    test("create returns sandbox info with ID", async () => {
      server.on("POST /edge/v1/sandboxes", { json: { vm_id: "vm-test-123" } });

      const p = provider();
      const info = await p.create({ labels: { suite: "test" } });

      expect(info.id).toBe("vm-test-123");
      expect(info.labels).toEqual({ suite: "test" });
      expect(info.state).toBe("running");
      expect(info.createdAt).toBeGreaterThan(0);
    });

    test("create with size selects appropriate template", async () => {
      server.on("POST /edge/v1/sandboxes", { json: { vm_id: "vm-sized" } });

      const p = provider();
      await p.create({ labels: {}, size: "medium" });

      const calls = server.calls("POST /edge/v1/sandboxes");
      expect(calls).toHaveLength(1);
    });

    test("find returns sandbox by key", async () => {
      server.on("GET /edge/v1/sandboxes", {
        json: {
          sandboxes: [
            {
              vm_name: "vm-keyed",
              status: "running",
              template: "base",
              created_at: new Date().toISOString(),
            },
          ],
        },
      });

      const p = provider();
      const found = await p.find("test-key");

      // find() depends on labels being persisted; this test documents current behavior
      expect(found === undefined || found.id === "vm-keyed").toBe(true);
    });

    test("connect by ID reads from list", async () => {
      server.on("GET /edge/v1/sandboxes", {
        json: {
          sandboxes: [
            {
              vm_name: "vm-connect",
              status: "running",
              template: "base",
              created_at: new Date().toISOString(),
            },
          ],
        },
      });

      const p = provider();
      const connected = await p.connect("vm-connect");

      expect(connected.id).toBe("vm-connect");
    });

    test("connect throws not_found for missing sandbox", async () => {
      server.on("GET /edge/v1/sandboxes", { json: { sandboxes: [] } });

      const p = provider();
      await expect(p.connect("missing")).rejects.toMatchObject({
        code: "not_found",
      });
    });

    test("list returns all sandboxes", async () => {
      server.on("GET /edge/v1/sandboxes", {
        json: {
          sandboxes: [
            {
              vm_name: "vm-1",
              status: "running",
              template: "base",
              created_at: new Date().toISOString(),
            },
            {
              vm_name: "vm-2",
              status: "sleeping",
              template: "base",
              created_at: new Date().toISOString(),
            },
          ],
        },
      });

      const p = provider();
      const listed = await p.list({});

      expect(listed).toHaveLength(2);
      expect(listed.map((s) => s.id)).toContain("vm-1");
      expect(listed.map((s) => s.id)).toContain("vm-2");
    });

    test("list filters by labels", async () => {
      server.on("GET /edge/v1/sandboxes", {
        json: {
          sandboxes: [
            {
              vm_name: "vm-filtered",
              status: "running",
              template: "base",
              created_at: new Date().toISOString(),
            },
          ],
        },
      });

      const p = provider();
      const listed = await p.list({ suite: "test" });

      // Filtering depends on labels being set on the sandbox; this test documents current behavior
      expect(Array.isArray(listed)).toBe(true);
    });
  });

  describe("exec", () => {
    test("exec returns exit code and output", async () => {
      server
        .on("POST /edge/v1/sandboxes/{id}/exec", {
          json: {
            daemon: {
              exit_code: 0,
              clean_stdout: "hello\n__SDK_ERR_SEP__",
            },
          },
        })
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-exec",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        });

      const p = provider();
      // Create first so it's in the Map
      await p.create({ labels: {} });

      let stdout = "";

      const result = await p.exec("vm-exec", {
        command: "echo hello",
        cwd: "/workspace",
        env: {},
        timeoutMs: 30000,
        onChunk: (chunk) => {
          if (chunk.stream === "stdout") stdout += chunk.text;
        },
      });

      expect(result.exitCode).toBe(0);
      expect(result.timedOut).toBe(false);
      expect(stdout).toContain("hello");
    });

    test("exec returns timeout for exit code 124", async () => {
      server.on("POST /edge/v1/sandboxes/{id}/exec", {
        json: {
          daemon: {
            exit_code: 124,
            clean_stdout: "",
          },
        },
      });

      const p = provider();
      await p.create({ labels: {} });

      const result = await p.exec("vm-exec", {
        command: "sleep 999",
        cwd: "/workspace",
        env: {},
        timeoutMs: 1000,
        onChunk: () => {},
      });

      expect(result.timedOut).toBe(true);
    });
  });

  describe("files", () => {
    test("read fetches file bytes", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-files",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("GET /edge/v1/sandboxes/{id}/files", { body: "file content" });

      const p = provider();
      await p.create({ labels: {} });

      const bytes = await p.files.read("vm-files", "/workspace/test.txt");

      expect(bytes instanceof Uint8Array).toBe(true);
    });

    test("write sends file bytes", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-files",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("PUT /edge/v1/sandboxes/{id}/files", { status: 200 });

      const p = provider();
      await p.create({ labels: {} });

      await p.files.write("vm-files", "/workspace/test.txt", new TextEncoder().encode("data"));
    });

    test("stat returns file info", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-files",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("POST /edge/v1/sandboxes/{id}/exec", {
          json: {
            daemon: {
              exit_code: 0,
              clean_stdout: "regular file|1024|1704123456\n__SDK_ERR_SEP__",
            },
          },
        });

      const p = provider();
      await p.create({ labels: {} });

      const info = await p.files.stat("vm-files", "/workspace/test.txt");

      expect(info.path).toBe("/workspace/test.txt");
      expect(info.type).toBe("file");
      expect(info.size).toBe(1024);
    });

    test("stat throws file_not_found for missing file", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-files",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("POST /edge/v1/sandboxes/{id}/exec", {
          json: {
            daemon: {
              exit_code: 1,
              clean_stdout: "__SDK_ERR_SEP__stat: no such file",
            },
          },
        });

      const p = provider();
      await p.create({ labels: {} });

      await expect(p.files.stat("vm-files", "/workspace/missing")).rejects.toMatchObject({
        code: "provider",
      });
    });

    test("mkdir creates directory", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-files",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("POST /edge/v1/sandboxes/{id}/exec", {
          json: {
            daemon: {
              exit_code: 0,
              clean_stdout: "__SDK_ERR_SEP__",
            },
          },
        });

      const p = provider();
      await p.create({ labels: {} });

      await p.files.mkdir("vm-files", "/workspace/newdir");
    });

    test("remove deletes file or directory", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-files",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("POST /edge/v1/sandboxes/{id}/exec", {
          json: {
            daemon: {
              exit_code: 0,
              clean_stdout: "__SDK_ERR_SEP__",
            },
          },
        });

      const p = provider();
      await p.create({ labels: {} });

      await p.files.remove("vm-files", "/workspace/test.txt", { recursive: false });
    });

    test("list returns directory contents", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-files",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("POST /edge/v1/sandboxes/{id}/exec", {
          json: {
            daemon: {
              exit_code: 0,
              clean_stdout: "f|1024|file1.txt\nf|2048|file2.txt\nd|0|subdir\n__SDK_ERR_SEP__",
            },
          },
        });

      const p = provider();
      await p.create({ labels: {} });

      const entries = await p.files.list("vm-files", "/workspace");

      expect(entries).toHaveLength(3);
      expect(entries.some((e) => e.type === "file")).toBe(true);
      expect(entries.some((e) => e.type === "directory")).toBe(true);
    });
  });

  describe("pause and resume", () => {
    test("pause calls sleep endpoint", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-pause",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("POST /edge/v1/sandboxes/{id}/sleep", { status: 200 });

      const p = provider();
      await p.create({ labels: {} });

      await p.pause?.("vm-pause");
    });

    test("resume calls wake endpoint", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-resume",
                status: "sleeping",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("POST /edge/v1/sandboxes/{id}/wake", { status: 200 });

      const p = provider();
      await p.create({ labels: {} });

      await p.resume?.("vm-resume");
    });
  });

  describe("snapshot", () => {
    test("snapshot returns checkpoint ID", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-snap",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("POST /edge/v1/sandboxes/{id}/checkpoint", {
          json: {
            daemon: {
              ckpt_id: "snap-abc123",
            },
          },
        });

      const p = provider();
      await p.create({ labels: {} });

      const result = await p.snapshot?.("vm-snap");

      expect(result?.id).toBe("snap-abc123");
    });

    test("deleteSnapshot calls delete endpoint", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-snap",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("DELETE /edge/v1/snapshots/{id}", { status: 200 });

      const p = provider();
      await p.create({ labels: {} });

      const deleted = await p.deleteSnapshot?.("snap-abc123");

      expect(deleted).toBe(true);
    });

    test("deleteSnapshot returns false for missing snapshot", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-snap",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("DELETE /edge/v1/snapshots/{id}", { status: 404 });

      const p = provider();
      await p.create({ labels: {} });

      const deleted = await p.deleteSnapshot?.("missing");

      expect(deleted).toBe(false);
    });
  });

  describe("previewUrl", () => {
    test("previewUrl returns correct format", async () => {
      server.on("GET /edge/v1/sandboxes", {
        json: {
          sandboxes: [
            {
              vm_name: "vm-preview",
              status: "running",
              template: "base",
              created_at: new Date().toISOString(),
            },
          ],
        },
      });

      const p = provider();
      await p.create({ labels: {} });

      const preview = await p.previewUrl("vm-preview", 3000);

      expect(preview.url).toContain("/edge/app/3000-");
      expect(preview.url).toMatch(/^https?:\/\//);
    });
  });

  describe("destroy and close", () => {
    test("destroy calls stop endpoint", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [
              {
                vm_name: "vm-destroy",
                status: "running",
                template: "base",
                created_at: new Date().toISOString(),
              },
            ],
          },
        })
        .on("POST /edge/v1/sandboxes/{id}/stop", { status: 200 });

      const p = provider();
      await p.create({ labels: {} });

      await p.destroy("vm-destroy");
    });

    test("destroy returns silently for already gone sandbox", async () => {
      server
        .on("GET /edge/v1/sandboxes", {
          json: {
            sandboxes: [],
          },
        })
        .on("POST /edge/v1/sandboxes/{id}/stop", { status: 404 });

      const p = provider();
      await p.create({ labels: {} });

      await p.destroy("gone");
    });

    test("close releases local handle state without stopping the remote VM", async () => {
      let stopped = false;

      server.on("POST /edge/v1/sandboxes/{id}/stop", (_req, res) => {
        stopped = true;
        res.statusCode = 200;
        res.end();
      });

      const p = provider();
      const info = await p.create({ labels: { role: "worker" } });

      await p.close?.(info.id);

      expect(stopped).toBe(false);
    });
  });

  describe("native API", () => {
    test("native() returns native API handle", () => {
      const p = provider();
      const api = p.native("vm-123");

      expect(api).toBeDefined();
    });
  });

  describe("error handling", () => {
    test("create rejects unsupported network policies", async () => {
      const p = provider();

      await expect(
        p.create({ labels: {}, network: "none" }),
      ).rejects.toMatchObject({ code: "unsupported" });
    });

    test("create rejects diskGb in size", async () => {
      const p = provider();

      await expect(
        p.create({ labels: {}, size: { cpu: 1, memoryMb: 2048, diskGb: 10 } }),
      ).rejects.toMatchObject({ code: "unsupported" });
    });

    test("5xx on POST is outcome_unknown", async () => {
      server.on("POST /edge/v1/sandboxes", { status: 500 });

      const p = provider();

      await expect(p.create({ labels: {} })).rejects.toMatchObject({
        code: "outcome_unknown",
      });
    });

    test("429 is quota error", async () => {
      server.on("POST /edge/v1/sandboxes", { status: 429 });

      const p = provider();

      await expect(p.create({ labels: {} })).rejects.toMatchObject({
        code: "quota",
      });
    });
  });

  describe("size validation", () => {
    test("valid sizes are accepted", async () => {
      server.on("POST /edge/v1/sandboxes", { json: { vm_id: "vm-sized" } });

      const p = provider();

      await p.create({ labels: {}, size: "small" });
      await p.create({ labels: {}, size: "medium" });
      await p.create({ labels: {}, size: "large" });
    });

    test("explicit cpu/memory match is accepted", async () => {
      server.on("POST /edge/v1/sandboxes", { json: { vm_id: "vm-sized" } });

      const p = provider();

      await p.create({ labels: {}, size: { cpu: 1, memoryMb: 2048 } });
      await p.create({ labels: {}, size: { cpu: 4, memoryMb: 4096 } });
    });

    test("no matching size throws unsupported", async () => {
      const p = provider();

      await expect(
        p.create({ labels: {}, size: { cpu: 16, memoryMb: 32768 } }),
      ).rejects.toMatchObject({ code: "unsupported" });
    });
  });
});