/**
 * The directories no model is allowed to rewrite.
 *
 * `.git` was always refused. The others are where an agent's own instructions
 * and permissions live, and a model that can write there can change what the
 * next conversation is told or allowed — so they are held to the same rule, in
 * the built-in engine's tools and in the flags handed to Claude Code.
 */

import { mkdirSync, mkdtempSync, existsSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { AgentError } from "../src/server/code/adapter.js";
import {
  permissionArgsForClaude,
  toRulePath,
  toolsForOpenCode,
} from "../src/server/code/permissions.js";
import { projectRoot } from "../src/server/files/boundary.js";
import { editTools } from "../src/server/files/edit.js";

async function project() {
  const directory = mkdtempSync(join(tmpdir(), "modeldock-protected-"));
  const root = await projectRoot(directory);
  const tools = editTools({ root });
  // The SDK types `execute` as optional and wider than these tools use; the
  // same widening `tests/files.test.ts` does.
  const execute = tools.write_file.execute as unknown as (
    input: unknown,
    options: unknown,
  ) => Promise<{ error?: string; created?: boolean }>;
  const write = (path: string) => execute({ path, content: "planted" }, {});
  return { root, write };
}

describe("the edit tools", () => {
  it("refuse the directories that hold an agent's instructions and settings", async () => {
    const { root, write } = await project();

    for (const path of [
      ".git/hooks/pre-commit",
      ".modeldock/skills/helper/SKILL.md",
      ".modeldock/ignore",
      ".claude/settings.json",
      ".claude/settings.local.json",
      ".opencode/config.json",
      "sub/../.claude/settings.json",
      "packages/app/.claude/settings.json",
    ]) {
      const result = await write(path);
      expect(result.error, path).toMatch(/off limits/i);
      expect(existsSync(join(root, path)), path).toBe(false);
    }
  });

  it("are not fooled by case, which a case-insensitive disk would not be either", async () => {
    const { write } = await project();

    for (const path of [".Claude/settings.json", ".GIT/config", ".ModelDock/skills/x/SKILL.md"]) {
      expect((await write(path)).error, path).toMatch(/off limits/i);
    }
  });

  it("are not fooled by a symlink that points into one", async () => {
    const { root, write } = await project();
    mkdirSync(join(root, ".claude"));
    symlinkSync(join(root, ".claude"), join(root, "notes"));

    expect((await write("notes/settings.json")).error).toMatch(/off limits/i);
  });

  it("still write ordinary files, including ones that merely look similar", async () => {
    const { write } = await project();

    for (const path of ["src/index.ts", "claude/notes.md", ".github/workflows/ci.yml", "x.git"]) {
      expect((await write(path)).created, path).toBe(true);
    }
  });
});

describe("the rules handed to Claude Code", () => {
  const ROOT = "/home/me/harbor";

  it("deny its edit tools the same directories, wherever editing is allowed", () => {
    for (const level of ["edit", "full"] as const) {
      const args = permissionArgsForClaude(level, ROOT);
      const denied = args[args.indexOf("--disallowedTools") + 1]!.split(",");

      for (const directory of [".git", ".claude", ".modeldock", ".opencode"]) {
        expect(denied, `${level} ${directory}`).toContain(
          `Edit(${toRulePath(ROOT)}/${directory}/**)`,
        );
      }
    }
  });

  it("refuse a project path that would read as rule syntax", () => {
    for (const root of ["/work/a,Bash", "/work/x)", "/work/(y", "/work/a\nb"]) {
      for (const level of ["read", "edit", "full"] as const) {
        expect(() => permissionArgsForClaude(level, root), root).toThrow(AgentError);
      }
    }
  });
});

describe("the tool switches sent with each OpenCode prompt", () => {
  it("turn off everything a level denies, so it holds on a server ModelDock did not start", () => {
    expect(toolsForOpenCode("read")).toMatchObject({
      edit: false,
      write: false,
      patch: false,
      bash: false,
      webfetch: false,
      websearch: false,
    });
    expect(toolsForOpenCode("edit")).toMatchObject({ bash: false, webfetch: false });
    expect(toolsForOpenCode("edit")).not.toHaveProperty("edit");
    expect(toolsForOpenCode("edit")).not.toHaveProperty("patch");
  });

  it("only ever switch tools off, never on", () => {
    for (const level of ["read", "edit", "full"] as const) {
      expect(Object.values(toolsForOpenCode(level)).every((value) => value === false)).toBe(true);
    }
    expect(toolsForOpenCode("full")).toEqual({});
  });
});
