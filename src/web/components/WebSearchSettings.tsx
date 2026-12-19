/**
 * Choosing what the assistant searches the web with.
 *
 * Off by default, and off means the assistant is not given the tools at all —
 * so this section is the whole of the feature's switch. A provider is one of
 * two shapes: SearXNG, which is an address and nothing else, or a hosted API,
 * which is a key. The form shows only what the chosen one needs.
 *
 * A key is handled exactly as a connection's is in `ConnectionsPanel`: the
 * workspace stores the *name* of a variable, the value goes to the keys route,
 * and nothing comes back but whether it is set and its last four characters.
 *
 * Text fields save on a button rather than as they are typed, because every
 * save is a request and a half-typed address is a rejected one.
 */

import { useCallback, useEffect, useState } from "react";

import { api, type KeyStatus, type WorkspaceView } from "../lib/api";
import { Field } from "./Field";

export function WebSearchSettings() {
  const [workspace, setWorkspace] = useState<WorkspaceView | null>(null);
  const [keys, setKeys] = useState<KeyStatus[]>([]);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [baseUrl, setBaseUrl] = useState("");
  const [keyName, setKeyName] = useState("");
  const [secret, setSecret] = useState("");

  const load = useCallback(async () => {
    const [view, keyData] = await Promise.all([api.workspace(), api.keys()]);
    setWorkspace(view);
    setKeys(keyData.keys);
  }, []);

  useEffect(() => {
    load().catch((error) => setFailure((error as Error).message));
  }, [load]);

  // The drafts follow what is stored, so a save or a change of provider shows
  // the value the server kept rather than the one that was typed.
  const search = workspace?.search ?? null;
  const provider = search?.providers.find((item) => item.id === search.provider) ?? null;
  const storedUrl = search?.baseUrl ?? "";
  const storedKeyName = search?.apiKeyEnv ?? provider?.defaultKeyEnv ?? "";

  useEffect(() => setBaseUrl(storedUrl), [storedUrl]);
  useEffect(() => setKeyName(storedKeyName), [storedKeyName]);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setFailure(null);
    try {
      await work();
      await load();
    } catch (error) {
      setFailure((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!workspace || !search) {
    return (
      <section className="mb-8">
        <h2 className="mb-2 text-[0.8125rem] font-medium">Web search</h2>
        <p className="text-[0.8125rem]" style={{ color: "var(--ink-3)" }}>
          {failure ?? "Loading…"}
        </p>
      </section>
    );
  }

  const pick = (id: string | null) => {
    if (id === search.provider) return;
    const next = search.providers.find((item) => item.id === id);
    setSecret("");
    void run(async () => {
      await api.updateWorkspace({
        searchProvider: id,
        // Each hosted provider has its own variable, so the name moves with
        // the choice instead of pointing one provider at another's key.
        ...(next?.needsKey ? { searchApiKeyEnv: next.defaultKeyEnv } : {}),
      });
    });
  };

  const name = keyName.trim();
  const keyStatus = keys.find((key) => key.name === search.apiKeyEnv) ?? null;
  const nameChanged = name !== (search.apiKeyEnv ?? "");

  const saveKey = () =>
    run(async () => {
      // The name first: the server checks it, and a refused name must not be
      // left holding a key.
      if (nameChanged) await api.updateWorkspace({ searchApiKeyEnv: name || null });
      if (secret.trim() && name) {
        await api.saveKey(name, secret);
        setSecret("");
      }
    });

  return (
    <section className="mb-8">
      <h2 className="mb-1 text-[0.8125rem] font-medium">Web search</h2>
      <p className="mb-3 text-[0.75rem]" style={{ color: "var(--ink-2)" }}>
        Give the assistant a search provider and it gains a{" "}
        <code className="font-mono text-[0.6875rem]">web_search</code> tool, and a{" "}
        <code className="font-mono text-[0.6875rem]">fetch_url</code> tool that can open only the
        links you give it or that a search returned. Queries go to the provider you choose and
        nowhere else.
      </p>

      <p
        className="pb-1.5 text-[0.6875rem] font-medium uppercase tracking-wider"
        style={{ color: "var(--ink-3)" }}
      >
        Provider
      </p>
      <div
        className="mb-3 overflow-hidden rounded-[var(--radius-sm)] border"
        style={{ borderColor: "var(--line)" }}
      >
        <Option active={search.provider === null} disabled={busy} onClick={() => pick(null)}>
          <span className="text-[0.8125rem]" style={{ color: "var(--ink-2)" }}>
            Off
          </span>
        </Option>
        {search.providers.map((item) => (
          <Option
            key={item.id}
            active={search.provider === item.id}
            disabled={busy}
            onClick={() => pick(item.id)}
          >
            <span className="truncate text-[0.8125rem]">{item.label}</span>
            <span
              className="ml-auto shrink-0 truncate text-[0.6875rem]"
              style={{ color: "var(--ink-3)" }}
            >
              {item.needsKey ? "API key" : "self-hosted, no key"}
            </span>
          </Option>
        ))}
      </div>

      {provider?.needsBaseUrl && (
        <div className="mb-1">
          <Field
            label="Instance address"
            value={baseUrl}
            onChange={setBaseUrl}
            placeholder="http://localhost:8888"
            mono
            spellCheck={false}
            hint="The instance must allow JSON results: list json under search.formats in its settings.yml."
          />
          {baseUrl.trim() !== storedUrl && (
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await api.updateWorkspace({ searchBaseUrl: baseUrl.trim() || null });
                })
              }
              className="mb-2.5 rounded-[var(--radius-sm)] border px-2.5 py-1 text-[0.75rem] transition-colors hover:bg-[var(--wash)] disabled:opacity-40"
              style={{ borderColor: "var(--line-strong)" }}
            >
              Save address
            </button>
          )}
        </div>
      )}

      {provider?.needsKey && (
        <div className="mb-1">
          <Field
            label="Key variable"
            value={keyName}
            onChange={setKeyName}
            placeholder={provider.defaultKeyEnv ?? "SEARCH_API_KEY"}
            mono
            spellCheck={false}
            hint="The name the key is stored under. The key itself is kept in keys.env on this machine, never in the database."
          />
          <div className="mb-2.5 flex gap-2">
            <input
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={secret}
              onChange={(event) => setSecret(event.target.value)}
              placeholder={
                keyStatus?.set && !nameChanged
                  ? `Replace the current key${keyStatus.tail ? ` (ends ${keyStatus.tail})` : ""}`
                  : "Paste the key"
              }
              className="min-w-0 flex-1 rounded-[var(--radius-sm)] border px-2.5 py-1.5 text-[0.8125rem] outline-none placeholder:text-[var(--ink-3)]"
              style={{
                borderColor: "var(--line)",
                background: "var(--paper)",
                fontFamily: "var(--font-mono)",
              }}
            />
            <button
              type="button"
              disabled={busy || !name || !(nameChanged || secret.trim())}
              onClick={() => void saveKey()}
              className="shrink-0 rounded-[var(--radius-sm)] border px-2.5 py-1 text-[0.75rem] transition-colors hover:bg-[var(--wash)] disabled:opacity-40"
              style={{ borderColor: "var(--line-strong)" }}
            >
              Save
            </button>
            {keyStatus?.source === "file" && !nameChanged && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void run(async () => void (await api.deleteKey(keyStatus.name)))}
                className="shrink-0 text-[0.6875rem] transition-colors hover:text-[var(--ink)] disabled:opacity-40"
                style={{ color: "var(--ink-3)" }}
              >
                Remove
              </button>
            )}
          </div>
        </div>
      )}

      <p
        className="text-[0.75rem]"
        style={{ color: search.problem ? "var(--danger)" : "var(--ink-3)" }}
      >
        {search.problem ??
          (search.active && provider
            ? `Active — the assistant can search with ${provider.label}.`
            : "Web search is off — the assistant is not given the tools.")}
      </p>

      {failure && (
        <p className="mt-2 text-[0.75rem]" style={{ color: "var(--danger)" }}>
          {failure}
        </p>
      )}
    </section>
  );
}

/** One row of the provider list — the same row `WorkspaceDefaults` uses for connections. */
function Option({
  children,
  active,
  disabled,
  onClick,
}: {
  children: React.ReactNode;
  active: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      aria-current={active ? "true" : undefined}
      className="flex w-full items-center gap-2 border-b px-2.5 py-1.5 text-left transition-colors last:border-b-0 hover:bg-[var(--wash)]"
      style={{ borderColor: "var(--line)", background: active ? "var(--wash)" : undefined }}
    >
      {children}
      {active && (
        <span className="shrink-0 text-[0.6875rem]" style={{ color: "var(--ink-3)" }}>
          ✓
        </span>
      )}
    </button>
  );
}
