/**
 * Keys, kept beside the store rather than in it.
 *
 * The rule the database keeps is unchanged: `connections.apiKeyEnv` holds the
 * *name* of an environment variable, resolved from `process.env` at the moment
 * a request is made, so a store that is backed up, copied or synced to another
 * machine still contains no credentials. Nothing in `providers/registry.ts`
 * knows this file exists.
 *
 * What this adds is somewhere for the value to live on *this* machine. Exporting
 * a variable before launching is a fine mechanism and remains the documented
 * one, but it is a bad first five minutes: it fails silently in the wrong shell,
 * it cannot be fixed from inside the app, and it asks someone to learn their
 * platform's export syntax before they have seen a single reply. So a key typed
 * into the app is written here and loaded into `process.env` at startup, and
 * every downstream reader is left exactly as it was.
 *
 * Two decisions worth stating plainly.
 *
 * **This file wins over an inherited variable.** Someone who typed a key into
 * the app did so deliberately and most recently, and a saved key that silently
 * does nothing because an old variable is still exported in some shell profile
 * is precisely the confusion the whole feature exists to remove. The value that
 * was shadowed is remembered for the process lifetime, so removing a key here
 * restores it rather than leaving a hole. `doctor` and the Connections screen
 * both report which source a key came from, so the precedence is visible rather
 * than merely documented.
 *
 * **The name is checked, not just the value.** These names arrive over HTTP and
 * are written into `process.env` of a process that spawns coding agents and
 * shells. A variable that changes how a program starts — `PATH`,
 * `NODE_OPTIONS`, `LD_PRELOAD` — is not a credential, and accepting one would
 * turn a settings form into a way to run code.
 *
 * The rule is an allow-list: a name has to *look like* a key, ending in `_KEY`,
 * `_TOKEN` or `_SECRET`, which every provider's documented variable does. The
 * deny list that used to stand alone here could only ever name the dangerous
 * variables someone had thought of, and `HTTPS_PROXY`, `NODE_EXTRA_CA_CERTS`
 * and `ANTHROPIC_BASE_URL` — each a way to redirect or intercept traffic — were
 * not among them. It is kept as a second line, not the first.
 *
 * The same rule applies to a name being *read*. A connection names the variable
 * whose value is sent to its base URL, so a name that is not a model key — a
 * cloud or source-control credential — is refused there too: see
 * `credentialProblem`.
 */

import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";

import { ensureHome, keysPath, modeldockHome } from "./config.js";

export class KeyError extends Error {}

/** Shell-exportable and unambiguous. Anything else is refused rather than mangled. */
const NAME_SHAPE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Names that are never a credential and always a way to change how a program
 * starts. A child process inherits `process.env`, so writing any of these would
 * hand a spawned agent or shell an execution hook.
 */
const REFUSED = new Set([
  "PATH",
  "PATHEXT",
  "COMSPEC",
  "SHELL",
  "IFS",
  "ENV",
  "BASH_ENV",
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_REPL_EXTERNAL_MODULE",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "LD_AUDIT",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "PERL5OPT",
  "RUBYOPT",
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_EXTERNAL_DIFF",
  "HOME",
  "USERPROFILE",
  "SYSTEMROOT",
  "WINDIR",
  "TMPDIR",
  "TMP",
  "TEMP",
]);

/** Names this process has loaded from the file, and what each one shadowed. */
const loaded = new Map<string, string>();
const shadowed = new Map<string, string | undefined>();

export type KeySource = "file" | "environment";

export interface KeyStatus {
  name: string;
  set: boolean;
  /** Where the live value came from, or null when there is no value. */
  source: KeySource | null;
  /** Last four characters, so a key can be recognised without being revealed. */
  tail: string | null;
  /** Set when this file's value is standing in front of an inherited one. */
  shadowsEnvironment: boolean;
}

/** What every provider's documented key variable ends in. */
const CREDENTIAL_SHAPE = /_(KEY|TOKEN|SECRET)$/i;

/**
 * Credentials that are real, end the right way, and are not for a model.
 *
 * A connection sends the value of the variable it names to the address it is
 * given. These are the families whose value would be worth sending somewhere it
 * should not go, and that no model provider this app speaks to is keyed by.
 */
const NOT_A_MODEL_KEY = /^(AWS|GITHUB|GH|GITLAB|NPM|NODE|SSH|DOCKER|CI|ACTIONS)_/i;

export function checkName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw new KeyError("Give the variable a name.");
  if (!NAME_SHAPE.test(trimmed)) {
    throw new KeyError(
      `"${trimmed}" is not a usable variable name — letters, digits and underscores only.`,
    );
  }
  if (REFUSED.has(trimmed.toUpperCase()) || trimmed.toUpperCase().startsWith("MODELDOCK_")) {
    throw new KeyError(
      `${trimmed} changes how programs on this machine start, so ModelDock will not set it. Use the variable your provider documents.`,
    );
  }
  if (!CREDENTIAL_SHAPE.test(trimmed)) {
    throw new KeyError(
      `${trimmed} does not look like a key. ModelDock only handles variables whose names end in _KEY, _TOKEN or _SECRET — rename it, for example to ${trimmed.toUpperCase()}_KEY.`,
    );
  }
  if (NOT_A_MODEL_KEY.test(trimmed)) {
    throw new KeyError(
      `${trimmed} is a credential for something other than a model, so ModelDock will not read or set it. Use the variable your provider documents.`,
    );
  }
  return trimmed;
}

/**
 * Why a name may not be used as a key, or null when it may.
 *
 * For the places that *read* a variable somebody else named — a connection row,
 * an agent's token, a row that arrived by sync — where the useful answer is a
 * sentence to show rather than an exception to catch.
 */
export function credentialProblem(name: string): string | null {
  try {
    checkName(name);
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}

/**
 * Read the file.
 *
 * A line that cannot be understood is skipped rather than thrown, because one
 * bad line must not cost someone every other key they have saved.
 */
function readFile(): Map<string, string> {
  const values = new Map<string, string>();
  const path = keysPath();
  if (!existsSync(path)) return values;

  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return values;
  }

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const split = trimmed.indexOf("=");
    if (split <= 0) continue;
    const name = trimmed.slice(0, split).trim();
    const value = trimmed.slice(split + 1);
    // The same rule a name typed into the app passes. The file can be edited by
    // hand, and a line there should not be able to do what the form refuses.
    if (credentialProblem(name) || !value) continue;
    values.set(name, value);
  }
  return values;
}

function writeFile(values: Map<string, string>): void {
  const path = keysPath();
  ensureHome();

  const body = [
    "# ModelDock — API keys for this machine.",
    "#",
    "# Loaded into the environment at startup. Never synced, never written to",
    "# modeldock.db, and safe to delete: removing a line only means the",
    "# connection using it reports as not ready again.",
    "",
    ...[...values].map(([name, value]) => `${name}=${value}`),
    "",
  ].join("\n");

  writeFileSync(path, body, { encoding: "utf8", mode: 0o600 });
  try {
    // Re-applied because `mode` only takes effect when the file is created, and
    // this one is usually being rewritten. A no-op on Windows, where the file
    // is protected by the profile directory it sits in instead.
    chmodSync(path, 0o600);
  } catch {
    /* not fatal — the value is still only readable by this account */
  }
}

/**
 * Put saved keys into the environment. Call once, before anything serves.
 *
 * Returns how many were applied so the CLI can say so. Safe to call twice: the
 * shadow map only records what was there the first time.
 */
export function loadKeys(): number {
  const values = readFile();

  for (const [name, value] of values) {
    if (!shadowed.has(name)) shadowed.set(name, process.env[name]);
    process.env[name] = value;
    loaded.set(name, value);
  }
  return values.size;
}

export function keyStatus(name: string): KeyStatus {
  // A name that is not a key reports as unset. The tail of a variable is four
  // characters of it, and this function is reachable with a name from a row.
  const value = credentialProblem(name) ? undefined : process.env[name];
  const fromFile = loaded.has(name) && loaded.get(name) === value;

  return {
    name,
    set: Boolean(value),
    source: value ? (fromFile ? "file" : "environment") : null,
    tail: value && value.length >= 4 ? value.slice(-4) : null,
    shadowsEnvironment: fromFile && Boolean(shadowed.get(name)),
  };
}

/** Every name this machine has a saved value for. */
export function savedNames(): string[] {
  return [...readFile().keys()].sort();
}

export function saveKey(name: string, value: string): KeyStatus {
  const checked = checkName(name);
  const trimmed = value.trim();

  if (!trimmed) throw new KeyError("Paste the key, or remove it instead.");
  // A newline would end the line early and silently split one key into a
  // corrupt pair, so it is refused rather than stripped.
  if (/[\r\n]/.test(value)) throw new KeyError("A key cannot contain a line break.");

  const values = readFile();
  values.set(checked, trimmed);
  writeFile(values);

  if (!shadowed.has(checked)) shadowed.set(checked, process.env[checked]);
  process.env[checked] = trimmed;
  loaded.set(checked, trimmed);

  return keyStatus(checked);
}

/**
 * Forget a key.
 *
 * Whatever this file was standing in front of comes back, so someone who had
 * `ANTHROPIC_API_KEY` exported before they ever opened ModelDock is returned to
 * exactly where they started rather than to a broken connection.
 */
export function deleteKey(name: string): KeyStatus {
  const checked = checkName(name);

  const values = readFile();
  const existed = values.delete(checked);
  if (existed) writeFile(values);

  const original = shadowed.get(checked);
  if (original === undefined) delete process.env[checked];
  else process.env[checked] = original;

  loaded.delete(checked);
  shadowed.delete(checked);

  return keyStatus(checked);
}

/** Shown on the Connections screen so the file is findable, not magic. */
export function keysLocation(): { path: string; home: string } {
  return { path: keysPath(), home: modeldockHome() };
}
