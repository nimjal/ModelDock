/**
 * The container sandbox, tested without a container.
 *
 * CI has no Podman and no Docker, and the properties worth proving do not need
 * one. What a container may do is decided entirely by the argument list, which
 * is a pure function — so the flags are asserted directly. What may be mounted
 * is a question about paths. And the parts that do start a process are run
 * against a fake runtime: a small Node script that records how it was called
 * and runs the mounted script on the host, which is enough to prove output
 * capture, the cap, the deadline, and that a run is stopped *by name*.
 *
 * The test that matters most is the one about falling back. With the sandbox
 * switched on and no runtime to be found, a coding turn must fail — and the
 * spawn layer is spied on to show that nothing at all was started, least of
 * all the host shell.
 *
 * One block runs a real container. It is skipped unless
 * `MODELDOCK_TEST_CONTAINER=1`, and needs the default image pulled already.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

/** Every command the spawn layer was asked to start, in order. */
const spawned = vi.hoisted(() => [] as string[]);

vi.mock("../src/server/code/spawn.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/server/code/spawn.js")>();
  return {
    ...actual,
    spawnCommand: (...args: Parameters<typeof actual.spawnCommand>) => {
      spawned.push(args[0]);
      return actual.spawnCommand(...args);
    },
  };
});

const FINISH = {
  type: "finish" as const,
  finishReason: { unified: "stop" as const, raw: "stop" },
  usage: {
    inputTokens: { total: 5, noCache: 5, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: 5, text: 5, reasoning: undefined },
  },
};

/** Scripted model replies, as in `builtin.test.ts`: a tool call is two round trips. */
const scripted: LanguageModelV4StreamPart[][] = [];

vi.mock("../src/server/providers/registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/server/providers/registry.js")>();
  return {
    ...actual,
    resolveModel: () =>
      new MockLanguageModelV4({
        doStream: async () => {
          const parts: LanguageModelV4StreamPart[] = scripted.shift() ?? [
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "0" },
            { type: "text-delta", id: "0", delta: "Done." },
            { type: "text-end", id: "0" },
            FINISH,
          ];
          return {
            stream: new ReadableStream<LanguageModelV4StreamPart>({
              start(controller) {
                for (const part of parts) controller.enqueue(part);
                controller.close();
              },
            }),
          };
        },
      }),
  };
});

const { createApp } = await import("./helpers.js");
const { db } = await import("../src/server/db/index.js");
const { codingAgents, connections, projects, threads } = await import("../src/server/db/schema.js");
const { put } = await import("../src/server/db/write.js");
const { modeldockHome } = await import("../src/server/config.js");
const { checkMountPath, containerArgs } = await import("../src/server/sandbox/args.js");
const { DEFAULT_IMAGE, sandboxMode, sandboxStatus } = await import(
  "../src/server/sandbox/registry.js"
);
const { runInSandbox } = await import("../src/server/sandbox/run.js");
const { detectRuntime, forgetProbes, runtimeCall } = await import(
  "../src/server/sandbox/runtime.js"
);
const { codeTools } = await import("../src/server/sandbox/tools.js");
const { checkProjectMount, cleanupSandbox, removeScratch, scratchDir, scratchRoot } = await import(
  "../src/server/sandbox/workspace.js"
);

type Args = Parameters<typeof containerArgs>[0];
type Sandbox = Args["sandbox"] & { command: string; network: boolean };

const app = createApp({ port: 8765 });
const BASE = "http://127.0.0.1:8765";
const HEADERS = { "content-type": "application/json", host: "127.0.0.1:8765" };

const WINDOWS = process.platform === "win32";
const REAL_PATH = process.env.PATH ?? "";

/** The fake runs `/bin/sh`, so everything that starts it is POSIX-only. */
const posix = describe.skipIf(WINDOWS);

const temp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

// ---------------------------------------------------------------------------
// The fake runtime
// ---------------------------------------------------------------------------

/**
 * A stand-in for `podman`.
 *
 * It appends one JSON line per call to `calls.log` beside itself — the argv,
 * and for `run` the files it was handed and the names in its environment. `run`
 * executes the mounted `run.sh` on the host in the mounted workspace, in its
 * own process group so that `kill <name>` can end it the way a real runtime
 * ends a container: from outside, by name.
 */
const FAKE = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const cp = require("node:child_process");

const here = __dirname;
const argv = process.argv.slice(2);
const at = (name) => path.join(here, name);
const log = (extra) => fs.appendFileSync(at("calls.log"), JSON.stringify({ argv, ...extra }) + "\\n");
const verb = argv[0];

if (verb === "run") {
  const mounts = {};
  argv.forEach((arg, i) => {
    if (arg !== "-v") return;
    const [source, target] = argv[i + 1].split(":");
    mounts[target] = source;
  });
  const name = argv[argv.indexOf("--name") + 1];
  const scripts = mounts["/run/modeldock"];
  const files = {};
  for (const file of fs.readdirSync(scripts)) files[file] = fs.readFileSync(path.join(scripts, file), "utf8");
  log({ files, env: Object.keys(process.env) });

  const child = cp.spawn("/bin/sh", [path.join(scripts, "run.sh")], {
    cwd: mounts["/workspace"],
    stdio: "inherit",
    detached: true,
  });
  fs.writeFileSync(at("pid-" + name), String(child.pid));
  process.on("SIGTERM", () => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {}
    process.exit(143);
  });
  child.on("close", (code) => process.exit(code ?? 137));
} else {
  log({});
  if (verb === "info") process.stdout.write("9.9.9|true\\n");
  if (verb === "ps") process.stdout.write("abc123def456\\n");
  if (verb === "image") process.exitCode = fs.existsSync(at("image-present")) ? 0 : 1;
  if (verb === "pull") {
    if (fs.existsSync(at("pull-fails"))) {
      process.stderr.write("Trying to pull...\\nError: manifest unknown\\n");
      process.exitCode = 125;
    } else fs.writeFileSync(at("image-present"), "");
  }
  if (verb === "kill" || verb === "rm") {
    try {
      process.kill(-Number(fs.readFileSync(at("pid-" + argv.at(-1)), "utf8")), "SIGKILL");
    } catch {}
  }
}
`;

interface Call {
  argv: string[];
  files?: Record<string, string>;
  env?: string[];
}

/** A directory holding an executable called `podman`, and a reader for what it logged. */
function fakeRuntime() {
  const dir = temp("modeldock-fake-");
  const command = join(dir, "podman");
  writeFileSync(command, FAKE);
  chmodSync(command, 0o755);

  const calls = (): Call[] =>
    existsSync(join(dir, "calls.log"))
      ? readFileSync(join(dir, "calls.log"), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Call)
      : [];

  return {
    dir,
    command,
    calls,
    verbs: () => calls().map((call) => call.argv[0]),
    sandbox: { runtime: "podman", command, image: DEFAULT_IMAGE, network: false } as Sandbox,
  };
}

/** Make `detectRuntime` see exactly these directories, and forget what it knew. */
function usePath(...dirs: string[]) {
  process.env.PATH = dirs.join(delimiter);
  forgetProbes();
}

const setWorkspace = async (body: Record<string, unknown>) => {
  const response = await app.request(`${BASE}/api/workspace`, {
    method: "PATCH",
    headers: HEADERS,
    body: JSON.stringify(body),
  });
  return (await response.json()) as { sandbox: { state: string; problem: string | null } };
};

afterEach(async () => {
  usePath(REAL_PATH);
  await setWorkspace({ sandboxEnabled: false, sandboxNetwork: false, sandboxImage: null });
});

// ---------------------------------------------------------------------------
// The argument list
// ---------------------------------------------------------------------------

const LINUX = { platform: "linux" as const, uid: 1000, gid: 1000 };
const NAME = "modeldock-01JABCDEFGHJKMNPQRSTVWXYZ0";

const argsFor = (over: Partial<Args> = {}) =>
  containerArgs({
    sandbox: { runtime: "podman", image: DEFAULT_IMAGE },
    name: NAME,
    mounted: { kind: "scratch", path: "/home/me/.modeldock/sandbox/T1" },
    scriptDir: "/tmp/modeldock-box-abc",
    timeoutMs: 60_000,
    host: LINUX,
    ...over,
  });

/** True when `flag value` appears as two consecutive arguments. */
const hasPair = (argv: string[], flag: string, value: string) =>
  argv.some((arg, i) => arg === flag && argv[i + 1] === value);

const project = (network: boolean) => ({ kind: "project" as const, path: "/code/app", network });

describe("the argument list", () => {
  it("is offline for chat, and for coding unless network was asked for", () => {
    expect(hasPair(argsFor(), "--network", "none")).toBe(true);
    expect(hasPair(argsFor({ mounted: project(false) }), "--network", "none")).toBe(true);
  });

  it("drops `--network none` only for a coding run that asked for network", () => {
    const online = argsFor({ mounted: project(true) });
    expect(online).not.toContain("--network");

    // Not a typed call — the type forbids it — but an untyped value must not
    // open the network either.
    const smuggled = argsFor({
      mounted: { kind: "scratch", path: "/x/y", network: true } as unknown as Args["mounted"],
    });
    expect(hasPair(smuggled, "--network", "none")).toBe(true);

    const truthy = argsFor({
      mounted: { kind: "project", path: "/x/y", network: "yes" } as unknown as Args["mounted"],
    });
    expect(hasPair(truthy, "--network", "none")).toBe(true);
  });

  it("always confines, limits and discards the container", () => {
    for (const mounted of [undefined, project(false), project(true)]) {
      const argv = argsFor(mounted ? { mounted } : {});

      expect(argv[0]).toBe("run");
      expect(argv).toContain("--rm");
      expect(argv).toContain("--pull=never");
      expect(argv).toContain("--read-only");
      expect(hasPair(argv, "--cap-drop", "ALL")).toBe(true);
      expect(hasPair(argv, "--security-opt", "no-new-privileges")).toBe(true);
      expect(hasPair(argv, "--pids-limit", "256")).toBe(true);
      expect(hasPair(argv, "--memory", "1g")).toBe(true);
      expect(hasPair(argv, "--memory-swap", "1g")).toBe(true);
      expect(hasPair(argv, "--cpus", "2")).toBe(true);
      expect(hasPair(argv, "--log-driver", "none")).toBe(true);
      expect(hasPair(argv, "--tmpfs", "/tmp:rw,nosuid,nodev,size=64m")).toBe(true);
      expect(hasPair(argv, "--label", "modeldock=1")).toBe(true);
      expect(hasPair(argv, "--name", NAME)).toBe(true);
      expect(hasPair(argv, "--workdir", "/workspace")).toBe(true);

      expect(argv).not.toContain("--privileged");
      expect(argv.join(" ")).not.toMatch(
        /--privileged|docker\.sock|podman\.sock|--pid[= ]|--ipc|--device/,
      );
    }
  });

  it("ends with the image and a fixed script path, and nothing after", () => {
    expect(argsFor().slice(-3)).toEqual([DEFAULT_IMAGE, "/bin/sh", "/run/modeldock/run.sh"]);
  });

  it("mounts exactly two things: the workspace, and the scripts read-only", () => {
    const argv = argsFor({ mounted: project(false) });
    const mounts = argv.filter((_, i) => argv[i - 1] === "-v");

    expect(mounts).toEqual(["/code/app:/workspace:rw", "/tmp/modeldock-box-abc:/run/modeldock:ro"]);
    expect(argv).not.toContain("--mount");
    expect(argv).not.toContain("--volumes-from");
  });

  it("passes no host environment — two fixed variables and nothing else", () => {
    process.env.MODELDOCK_SANDBOX_CANARY = "sk-do-not-leak";
    const argv = argsFor();
    delete process.env.MODELDOCK_SANDBOX_CANARY;

    expect(argv.filter((_, i) => argv[i - 1] === "--env")).toEqual(["HOME=/tmp", "MODELDOCK=1"]);
    expect(argv.join(" ")).not.toMatch(/sk-do-not-leak|--env-host|--env-file|(^| )-e /);
    // Podman would otherwise copy the host's proxy variables in.
    expect(argv).toContain("--http-proxy=false");
  });

  it("chooses the user flags from the platform and the runtime", () => {
    const podman = argsFor();
    expect(hasPair(podman, "--userns", "keep-id")).toBe(true);
    expect(hasPair(podman, "--user", "1000:1000")).toBe(true);
    expect(hasPair(podman, "--security-opt", "label=disable")).toBe(true);

    const docker = argsFor({ sandbox: { runtime: "docker", image: DEFAULT_IMAGE } });
    expect(hasPair(docker, "--user", "1000:1000")).toBe(true);
    expect(docker).not.toContain("--userns");
    expect(docker).not.toContain("label=disable");
    // Flags only Podman has.
    expect(docker).not.toContain("--http-proxy=false");
    expect(docker).not.toContain("--timeout");

    for (const platform of ["darwin", "win32"] as const) {
      const path = platform === "win32" ? "C:\\code\\app" : "/code/app";
      const argv = argsFor({
        host: { platform },
        mounted: { kind: "project", path, network: false },
        scriptDir: platform === "win32" ? "C:\\Temp\\box" : "/tmp/box",
      });
      expect(argv).not.toContain("--user");
      expect(argv).not.toContain("--userns");
    }
  });

  it("gives Podman its own deadline, a little past the app's", () => {
    expect(hasPair(argsFor({ timeoutMs: 60_000 }), "--timeout", "75")).toBe(true);
  });

  it("refuses an image name that could be read as a flag or a second argument", () => {
    for (const image of ["--privileged", "python; rm -rf /", "a b", "", "-v=/:/host"]) {
      expect(() => argsFor({ sandbox: { runtime: "podman", image } }), image).toThrow(/image name/);
    }
  });

  it("refuses a container name it did not generate", () => {
    expect(() => argsFor({ name: "--privileged" })).toThrow();
    expect(() => argsFor({ name: "modeldock-a b" })).toThrow();
  });
});

describe("a path on the left of -v", () => {
  it("is refused if it could change what the mount means", () => {
    for (const path of [
      "/code/app:/etc:rw",
      "/code/a:b",
      "relative/dir",
      "named-volume",
      "/a\nb",
    ]) {
      expect(() => checkMountPath(path, "linux"), path).toThrow(/cannot be mounted/);
    }
    expect(() => argsFor({ mounted: project(false), scriptDir: "/tmp/x:/y" })).toThrow();
    expect(() =>
      argsFor({ mounted: { kind: "project", path: "/code:/host", network: false } }),
    ).toThrow();
  });

  it("allows an ordinary path, spaces and commas included", () => {
    expect(checkMountPath("/home/me/My Project, v2", "linux")).toBe("/home/me/My Project, v2");
  });

  it("allows a Windows drive letter and no other colon", () => {
    expect(checkMountPath("C:\\Users\\me\\app", "win32")).toBe("C:\\Users\\me\\app");
    expect(() => checkMountPath("C:\\Users\\me\\a:b", "win32")).toThrow();
    expect(() => checkMountPath("app", "win32")).toThrow();
  });
});

// ---------------------------------------------------------------------------
// What may be mounted
// ---------------------------------------------------------------------------

describe("the ModelDock home is never mounted", () => {
  it("refuses the home, anything inside it, and anything containing it", async () => {
    const home = modeldockHome();
    mkdirSync(join(home, "inner"), { recursive: true });

    await expect(checkProjectMount(home)).rejects.toThrow(/will not mount/);
    await expect(checkProjectMount(join(home, "inner"))).rejects.toThrow(/will not mount/);
    await expect(checkProjectMount(dirname(home))).rejects.toThrow(/will not mount/);
    // A scratch directory is not a project either.
    await expect(checkProjectMount(await scratchDir("T0PR0JECT"))).rejects.toThrow(
      /will not mount/,
    );
  });

  it.skipIf(WINDOWS)("sees through a symlink", async () => {
    const link = join(temp("modeldock-link-"), "innocent");
    symlinkSync(modeldockHome(), link);

    await expect(checkProjectMount(link)).rejects.toThrow(/will not mount/);
  });

  it("accepts an unrelated directory, as its real path", async () => {
    const dir = temp("modeldock-proj-");
    const checked = await checkProjectMount(dir);

    expect(statSync(checked).isDirectory()).toBe(true);
  });

  posix("and a refused mount starts nothing", () => {
    it("neither for the home nor for a path with a colon in it", async () => {
      const fake = fakeRuntime();
      const colon = join(temp("modeldock-colon-"), "a:b");
      mkdirSync(colon);

      for (const root of [modeldockHome(), colon]) {
        await expect(
          runInSandbox({
            sandbox: fake.sandbox,
            workspace: { kind: "project", root, network: false },
            script: "echo should-not-run",
            timeoutMs: 5000,
          }),
        ).rejects.toThrow(/mount/);
      }

      expect(fake.calls()).toEqual([]);
    });
  });
});

describe("a thread's scratch directory", () => {
  it("is created private, under the ModelDock home", async () => {
    const dir = await scratchDir("01JSCRATCH0000000000000001");

    expect(dirname(dir)).toBe(await scratchDir("01JSCRATCH0000000000000001").then(dirname));
    expect(dir.endsWith(join("sandbox", "01JSCRATCH0000000000000001"))).toBe(true);
    expect(scratchRoot()).toBe(join(modeldockHome(), "sandbox"));
    if (!WINDOWS) {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(scratchRoot()).mode & 0o777).toBe(0o700);
    }
  });

  it("refuses anything that is not shaped like a thread id", async () => {
    for (const id of ["", ".", "..", "../keys", "a/b", "a\\b", "a.b", "a b", "x".repeat(65)]) {
      await expect(scratchDir(id), JSON.stringify(id)).rejects.toThrow(/thread id/);
      await expect(removeScratch(id), JSON.stringify(id)).rejects.toThrow(/thread id/);
    }
  });

  it("is removed when its thread is deleted", async () => {
    const thread = put(db(), threads, { title: "Sums" });
    const dir = await scratchDir(thread.id);
    writeFileSync(join(dir, "data.csv"), "1,2\n");

    const response = await app.request(`${BASE}/api/threads/${thread.id}`, {
      method: "DELETE",
      headers: HEADERS,
    });

    expect(response.status).toBe(200);
    expect(existsSync(dir)).toBe(false);
  });

  it("is removed at startup if its thread is gone, and kept if it is not", async () => {
    usePath(temp("modeldock-empty-"));
    const kept = await scratchDir("01JKEPT0000000000000000001");
    const orphan = await scratchDir("01JGONE0000000000000000001");
    // Not a scratch directory, so not this module's to delete.
    mkdirSync(join(scratchRoot(), "not.an.id"));

    await cleanupSandbox(["01JKEPT0000000000000000001"]);

    expect(existsSync(kept)).toBe(true);
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(join(scratchRoot(), "not.an.id"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Running, against the fake
// ---------------------------------------------------------------------------

posix("running in the sandbox", () => {
  it("captures output and the exit code", async () => {
    const fake = fakeRuntime();
    const result = await runInSandbox({
      sandbox: fake.sandbox,
      workspace: { kind: "scratch", threadId: "01JRUN00000000000000000001" },
      script: "echo hello; echo oops >&2; exit 3",
      timeoutMs: 10_000,
    });

    expect(result).toMatchObject({
      exitCode: 3,
      stdout: "hello\n",
      stderr: "oops\n",
      truncated: false,
      timedOut: false,
    });
    // Finished on its own, so nothing needed stopping.
    expect(fake.verbs()).toEqual(["run"]);
  });

  it("never puts the code on the command line, nor the host's environment", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-live";
    const fake = fakeRuntime();
    const code = "echo UNIQUE-MARKER-7f3a";

    await runInSandbox({
      sandbox: fake.sandbox,
      workspace: { kind: "scratch", threadId: "01JRUN00000000000000000002" },
      script: code,
      timeoutMs: 10_000,
    });

    const [call] = fake.calls();
    for (const arg of call!.argv) expect(arg).not.toContain("UNIQUE-MARKER");
    expect(call!.files).toEqual({ "run.sh": code });
    expect(hasPair(call!.argv, "--network", "none")).toBe(true);
    // The runtime's own client runs without the model keys, too.
    expect(call!.env).not.toContain("ANTHROPIC_API_KEY");
  });

  it("runs Python through a wrapper it wrote, with the code in its own file", async () => {
    const fake = fakeRuntime();
    await runInSandbox({
      sandbox: fake.sandbox,
      workspace: { kind: "scratch", threadId: "01JRUN00000000000000000003" },
      script: "print(6 * 7)",
      interpreter: "python",
      timeoutMs: 10_000,
    });

    expect(fake.calls()[0]!.files).toEqual({
      "run.sh": "exec python3 /run/modeldock/main.py\n",
      "main.py": "print(6 * 7)",
    });
  });

  it("runs in the thread's scratch directory, which persists between calls", async () => {
    const fake = fakeRuntime();
    const workspace = { kind: "scratch" as const, threadId: "01JRUN00000000000000000004" };

    await runInSandbox({
      sandbox: fake.sandbox,
      workspace,
      script: "echo 41 > n",
      timeoutMs: 9000,
    });
    const second = await runInSandbox({
      sandbox: fake.sandbox,
      workspace,
      script: "cat n",
      timeoutMs: 9000,
    });

    expect(second.stdout).toBe("41\n");
  });

  it("caps the output and says that it did", async () => {
    const fake = fakeRuntime();
    const result = await runInSandbox({
      sandbox: fake.sandbox,
      workspace: { kind: "scratch", threadId: "01JRUN00000000000000000005" },
      script:
        "i=0; while [ $i -lt 3000 ]; do echo 0123456789012345678901234567890123456789; i=$((i+1)); done",
      timeoutMs: 10_000,
    });

    expect(result.stdout.length).toBe(32 * 1024);
    expect(result.truncated).toBe(true);
    expect(result.exitCode).toBe(0);
  });

  it("stops a run that outlives its deadline — by name, then removes it", async () => {
    const fake = fakeRuntime();
    const started = Date.now();
    const result = await runInSandbox({
      sandbox: fake.sandbox,
      workspace: { kind: "scratch", threadId: "01JRUN00000000000000000006" },
      script: "echo before; sleep 600",
      // Long enough for the fake to have started on a slow runner.
      timeoutMs: 2500,
    });

    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBeNull();
    expect(result.stdout).toBe("before\n");
    expect(Date.now() - started).toBeLessThan(10_000);

    const calls = fake.calls();
    const name = calls[0]!.argv[calls[0]!.argv.indexOf("--name") + 1]!;
    expect(name).toMatch(/^modeldock-[0-9A-Z]{26}$/);
    expect(calls.map((call) => call.argv)).toEqual(
      expect.arrayContaining([
        ["kill", name],
        ["rm", "-f", name],
      ]),
    );
    // Killed before removed: `rm -f` is the fallback, not the method.
    const verbs = fake.verbs();
    expect(verbs.indexOf("kill")).toBeLessThan(verbs.indexOf("rm"));
  });

  it("stops a run whose turn was cancelled, the same way", async () => {
    const fake = fakeRuntime();
    const controller = new AbortController();
    // Once the "container" exists, rather than after a guessed delay: a slow
    // runner would otherwise abort before there was anything to stop.
    const poll = setInterval(() => {
      if (!fake.verbs().includes("run")) return;
      clearInterval(poll);
      setTimeout(() => controller.abort(), 200);
    }, 50);

    const result = await runInSandbox({
      sandbox: fake.sandbox,
      workspace: { kind: "scratch", threadId: "01JRUN00000000000000000007" },
      script: "sleep 600",
      timeoutMs: 60_000,
      signal: controller.signal,
    });

    expect(result.timedOut).toBe(false);
    expect(result.exitCode).not.toBe(0);
    expect(fake.verbs()).toEqual(expect.arrayContaining(["kill", "rm"]));
  });

  it("gives `run_code` the same result shape as `run_command`, and never network", async () => {
    const fake = fakeRuntime();
    // The coding-thread setting is on; a chat tool must not care.
    const tools = codeTools({
      sandbox: { ...fake.sandbox, network: true },
      threadId: "01JRUN00000000000000000008",
    });
    const execute = tools.run_code.execute as unknown as (
      input: unknown,
      options: unknown,
    ) => Promise<Record<string, unknown>>;

    const result = await execute({ language: "shell", code: "echo hi", timeout_ms: 5000 }, {});

    expect(result).toMatchObject({ language: "shell", exitCode: 0, stdout: "hi\n", stderr: "" });
    expect(result).toHaveProperty("truncated", false);
    expect(result).toHaveProperty("durationMs");
    expect(hasPair(fake.calls()[0]!.argv, "--network", "none")).toBe(true);
    expect(tools.run_code.description).toMatch(/offline/);
    expect(tools.run_code.description).toMatch(/standard library/);

    const slow = await execute({ language: "shell", code: "sleep 600", timeout_ms: 2500 }, {});
    expect(String(slow.error)).toMatch(/timed out/i);
    expect(slow.exitCode).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Off, ready, unavailable
// ---------------------------------------------------------------------------

describe("whether there is a sandbox", () => {
  it("is off until asked for, and probes nothing while off", async () => {
    spawned.length = 0;

    expect(await sandboxMode(db())).toEqual({ state: "off" });
    expect(spawned).toEqual([]);
  });

  it("is unavailable, with the reason, when no runtime is installed", async () => {
    usePath(temp("modeldock-empty-"));
    const view = await setWorkspace({ sandboxEnabled: true });

    expect(view.sandbox.state).toBe("unavailable");
    expect(view.sandbox.problem).toMatch(/Neither Podman nor Docker/);
    expect(await sandboxMode(db())).toMatchObject({ state: "unavailable" });
  });

  posix("with a runtime", () => {
    it("is unavailable until the image is there, and ready once it is prepared", async () => {
      const fake = fakeRuntime();
      usePath(fake.dir, REAL_PATH);

      const before = await setWorkspace({ sandboxEnabled: true, sandboxNetwork: true });
      expect(before.sandbox.state).toBe("unavailable");
      expect(before.sandbox.problem).toMatch(/has not been downloaded/);

      const prepared = await app.request(`${BASE}/api/sandbox/prepare`, {
        method: "POST",
        headers: HEADERS,
        body: "{}",
      });
      expect(prepared.status).toBe(200);
      expect(await prepared.json()).toEqual({ ok: true, runtime: "podman", image: DEFAULT_IMAGE });
      expect(fake.calls().map((call) => call.argv)).toContainEqual(["pull", DEFAULT_IMAGE]);

      expect(await sandboxMode(db())).toEqual({
        state: "ready",
        sandbox: { runtime: "podman", command: fake.command, image: DEFAULT_IMAGE, network: true },
      });
      expect(await sandboxStatus(db())).toMatchObject({
        enabled: true,
        present: true,
        problem: null,
        runtime: { runtime: "podman", version: "9.9.9", rootless: true },
      });
    });

    it("reports the runtime's own words when the download fails", async () => {
      const fake = fakeRuntime();
      writeFileSync(join(fake.dir, "pull-fails"), "");
      usePath(fake.dir, REAL_PATH);
      await setWorkspace({ sandboxImage: "example.invalid/nope:1" });

      const response = await app.request(`${BASE}/api/sandbox/prepare`, {
        method: "POST",
        headers: HEADERS,
        body: "{}",
      });

      expect(response.status).toBe(502);
      expect((await response.json()).error).toMatch(/manifest unknown/);
      expect(fake.calls().map((call) => call.argv)).toContainEqual([
        "pull",
        "example.invalid/nope:1",
      ]);
    });

    it("removes labelled containers left behind by an earlier run", async () => {
      const fake = fakeRuntime();
      usePath(fake.dir, REAL_PATH);

      await cleanupSandbox([]);

      const argvs = fake.calls().map((call) => call.argv);
      expect(argvs).toContainEqual(["ps", "-aq", "--filter", "label=modeldock=1"]);
      expect(argvs).toContainEqual(["rm", "-f", "abc123def456"]);
    });
  });

  it("says there is nothing to prepare with when no runtime is installed", async () => {
    usePath(temp("modeldock-empty-"));

    const response = await app.request(`${BASE}/api/sandbox/prepare`, {
      method: "POST",
      headers: HEADERS,
      body: "{}",
    });

    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/Neither Podman nor Docker/);
  });
});

// ---------------------------------------------------------------------------
// The coding engine
// ---------------------------------------------------------------------------

/** A tool call plus the prose that follows it: the two round trips. */
function callThen(toolName: string, input: unknown) {
  scripted.push(
    [
      { type: "stream-start", warnings: [] },
      { type: "tool-input-start", id: "call-1", toolName },
      { type: "tool-call", toolCallId: "call-1", toolName, input: JSON.stringify(input) },
      { ...FINISH, finishReason: { unified: "tool-calls" as const, raw: "tool_use" } },
    ],
    [
      { type: "stream-start", warnings: [] },
      { type: "text-start", id: "0" },
      { type: "text-delta", id: "0", delta: "Done." },
      { type: "text-end", id: "0" },
      FINISH,
    ],
  );
}

describe("run_command in a coding thread", () => {
  let agentId: string;

  beforeAll(() => {
    process.env.ANTHROPIC_API_KEY = "sk-test";
    const connection = put(db(), connections, {
      name: "Claude",
      kind: "anthropic",
      model: "claude-sonnet-4-5",
      apiKeyEnv: "ANTHROPIC_API_KEY",
    });
    agentId = put(db(), codingAgents, {
      name: "ModelDock",
      kind: "builtin",
      connectionId: connection.id,
      detected: true,
    }).id;
  });

  /** A project with a real directory, and a coding thread that may run commands. */
  function session(permission: "read" | "full" = "full") {
    const directory = temp("modeldock-sbx-proj-");
    const slug = `sbx-${Math.random().toString(36).slice(2)}`;
    const row = put(db(), projects, { name: "Harbor", slug, directory });
    const thread = put(db(), threads, { projectId: row.id, agentId, permission });
    return { directory, threadId: thread.id };
  }

  async function turn(threadId: string) {
    const response = await app.request(`${BASE}/api/code`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({
        threadId,
        message: { id: "m1", role: "user", parts: [{ type: "text", text: "Run it" }] },
      }),
    });
    return { status: response.status, body: await response.text() };
  }

  /** Works in `/bin/sh` and in `cmd.exe`, so the control case runs everywhere. */
  const MARK = "echo ran> ran.txt";

  it("fails the turn rather than use the host when the sandbox cannot run", async () => {
    const { directory, threadId } = session();
    usePath(temp("modeldock-empty-"));
    await setWorkspace({ sandboxEnabled: true });
    callThen("run_command", { command: MARK });
    spawned.length = 0;

    const { body } = await turn(threadId);

    expect(body).toMatch(/sandbox is switched on but cannot run/);
    expect(body).toMatch(/Neither Podman nor Docker/);
    // Nothing was started: not a runtime, and above all not a host shell.
    expect(spawned).toEqual([]);
    expect(existsSync(join(directory, "ran.txt"))).toBe(false);
    // The model was never even asked, so the scripted call is still queued.
    expect(scripted).toHaveLength(2);
    scripted.length = 0;
  });

  it("still serves a read-only session, which has no shell to sandbox", async () => {
    const { threadId } = session("read");
    usePath(temp("modeldock-empty-"));
    await setWorkspace({ sandboxEnabled: true });

    const { body } = await turn(threadId);

    expect(body).not.toMatch(/sandbox is switched on/);
    expect(body).toMatch(/Done\./);
  });

  it("runs on the host, as before, when the sandbox is off", async () => {
    const { directory, threadId } = session();
    callThen("run_command", { command: MARK });
    spawned.length = 0;

    await turn(threadId);

    expect(existsSync(join(directory, "ran.txt"))).toBe(true);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toMatch(WINDOWS ? /cmd/i : /^\/bin\/sh$/);
  });

  posix("with a runtime", () => {
    it("goes through the container, with the project mounted and no host shell", async () => {
      const fake = fakeRuntime();
      writeFileSync(join(fake.dir, "image-present"), "");
      usePath(fake.dir, REAL_PATH);
      await setWorkspace({ sandboxEnabled: true });

      const { directory, threadId } = session();
      callThen("run_command", { command: MARK });
      spawned.length = 0;

      await turn(threadId);

      // The fake executes the script in the mounted directory, so the file
      // appearing there proves which directory was mounted.
      expect(existsSync(join(directory, "ran.txt"))).toBe(true);
      expect(spawned).not.toContain("/bin/sh");
      expect(new Set(spawned)).toEqual(new Set([fake.command]));

      const run = fake.calls().find((call) => call.argv[0] === "run")!;
      expect(run.argv.some((arg) => arg.endsWith(":/workspace:rw"))).toBe(true);
      expect(hasPair(run.argv, "--network", "none")).toBe(true);
      for (const arg of run.argv) expect(arg).not.toContain("ran.txt");
    });

    it("has network only when the workspace setting says so", async () => {
      const fake = fakeRuntime();
      writeFileSync(join(fake.dir, "image-present"), "");
      usePath(fake.dir, REAL_PATH);
      await setWorkspace({ sandboxEnabled: true, sandboxNetwork: true });

      const { threadId } = session();
      callThen("run_command", { command: "echo online" });
      await turn(threadId);

      const run = fake.calls().find((call) => call.argv[0] === "run")!;
      expect(run.argv).not.toContain("--network");
    });
  });
});

// ---------------------------------------------------------------------------
// A real container
// ---------------------------------------------------------------------------

describe.skipIf(process.env.MODELDOCK_TEST_CONTAINER !== "1")("a real container", () => {
  const workspace = { kind: "scratch" as const, threadId: "01JREAL0000000000000000001" };
  let sandbox: Sandbox;

  const python = (script: string, timeoutMs = 60_000) =>
    runInSandbox({ sandbox, workspace, script, interpreter: "python", timeoutMs });

  beforeAll(async () => {
    forgetProbes();
    const detected = await detectRuntime();
    if (!detected.ok) throw new Error(detected.problem);
    const { runtime, command } = detected.runtime;
    sandbox = { runtime, command, image: DEFAULT_IMAGE, network: false };
  });

  it("runs Python and returns what it printed", async () => {
    const result = await python("print(sum(range(101)))");

    expect(result).toMatchObject({ exitCode: 0, stdout: "5050\n", timedOut: false });
  }, 60_000);

  it("keeps files in /workspace for the next call", async () => {
    await python("open('/workspace/kept.txt', 'w').write('still here')");
    const result = await python("print(open('kept.txt').read())");

    expect(result.stdout).toBe("still here\n");
    expect(readFileSync(join(await scratchDir(workspace.threadId), "kept.txt"), "utf8")).toBe(
      "still here",
    );
  }, 60_000);

  it("has no network and a read-only root", async () => {
    const result = await python(
      [
        "import socket",
        "try:",
        "    socket.create_connection(('1.1.1.1', 53), timeout=3)",
        "    print('net: CONNECTED')",
        "except OSError as e:",
        "    print('net: blocked', type(e).__name__)",
        "try:",
        "    open('/etc/x', 'w')",
        "    print('root: WRITABLE')",
        "except OSError as e:",
        "    print('root:', e.strerror)",
      ].join("\n"),
    );

    expect(result.stdout).toMatch(/net: blocked/);
    expect(result.stdout).toMatch(/root: Read-only file system/);
  }, 60_000);

  it.skipIf(process.platform !== "linux")(
    "runs as this user, not as root",
    async () => {
      const result = await python("import os; print(os.getuid()); open('mine.txt', 'w')");
      const file = join(await scratchDir(workspace.threadId), "mine.txt");

      expect(result.stdout.trim()).toBe(String(process.getuid!()));
      expect(result.stdout.trim()).not.toBe("0");
      expect(statSync(file).uid).toBe(process.getuid!());
    },
    60_000,
  );

  it("kills a run at its deadline and leaves no container behind", async () => {
    const result = await runInSandbox({ sandbox, workspace, script: "sleep 600", timeoutMs: 3000 });
    const left = await runtimeCall(
      sandbox.command,
      ["ps", "-aq", "--filter", "label=modeldock=1"],
      {
        timeoutMs: 20_000,
      },
    );

    expect(result.timedOut).toBe(true);
    expect(result.durationMs).toBeLessThan(30_000);
    expect(left.stdout.trim()).toBe("");
  }, 60_000);
});
