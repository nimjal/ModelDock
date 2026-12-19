/**
 * Turning the sandbox on, and being told plainly whether it works.
 *
 * The setting is two switches and an image name, but the thing someone needs
 * from this section is the last line of it: whether code will actually run in
 * a container right now, and if not, the one sentence saying why. "On" and
 * "working" are different facts — the server keeps them apart, and so does
 * this. A sandbox that is on but cannot run is shown in the danger colour,
 * because coding threads refuse to run commands until it is fixed.
 *
 * Downloading the image is its own button rather than something that happens
 * on first use. Runs never pull, so this is the only moment the sandbox uses
 * the network, and it should be a moment someone chose.
 *
 * No colour is spent here beyond that one warning, for the reason
 * `WorkspaceDefaults.tsx` gives.
 */

import { useCallback, useEffect, useState } from "react";

import { api, type WorkspaceView } from "../lib/api";
import { Field } from "./Field";

export function SandboxSettings() {
  const [workspace, setWorkspace] = useState<WorkspaceView | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  /** What is typed, which is not the setting until it is saved. */
  const [image, setImage] = useState("");
  const [preparing, setPreparing] = useState(false);
  const [prepared, setPrepared] = useState<string | null>(null);

  const show = useCallback((view: WorkspaceView) => {
    setWorkspace(view);
    setImage(view.sandbox.image ?? "");
  }, []);

  useEffect(() => {
    api
      .workspace()
      .then(show)
      .catch((error: Error) => setFailure(error.message));
  }, [show]);

  const save = async (body: Parameters<typeof api.updateWorkspace>[0]) => {
    setFailure(null);
    setPrepared(null);
    try {
      show(await api.updateWorkspace(body));
    } catch (error) {
      setFailure((error as Error).message);
    }
  };

  const prepare = async () => {
    setFailure(null);
    setPrepared(null);
    setPreparing(true);
    try {
      const result = await api.prepareSandbox();
      setPrepared(`Downloaded ${result.image} with ${result.runtime}.`);
    } catch (error) {
      setFailure((error as Error).message);
    } finally {
      setPreparing(false);
      // Either way the state line may have changed: the image is there now,
      // or the attempt found that no runtime is.
      await api
        .workspace()
        .then(show)
        .catch(() => {});
    }
  };

  if (!workspace) {
    return (
      <section className="mb-8">
        <h2 className="mb-2 text-[0.8125rem] font-medium">Sandbox</h2>
        <p className="text-[0.8125rem]" style={{ color: "var(--ink-3)" }}>
          {failure ?? "Loading…"}
        </p>
      </section>
    );
  }

  const { sandbox } = workspace;
  const unsaved = image.trim() !== (sandbox.image ?? "");

  return (
    <section className="mb-8">
      <h2 className="mb-1 text-[0.8125rem] font-medium">Sandbox</h2>
      <p className="mb-3 text-[0.75rem]" style={{ color: "var(--ink-2)" }}>
        Run code in a throwaway container instead of on this machine. Chats gain a{" "}
        <code className="font-mono text-[0.6875rem]">run_code</code> tool, and commands in coding
        threads that use ModelDock&rsquo;s own engine run inside the container with only the project
        mounted. Needs Podman or Docker.
      </p>

      <div
        className="mb-3 overflow-hidden rounded-[var(--radius-sm)] border"
        style={{ borderColor: "var(--line)" }}
      >
        <Toggle
          label="Run code in a container"
          on={sandbox.enabled}
          onChange={(on) => void save({ sandboxEnabled: on })}
        />
        <Toggle
          label="Allow network in coding threads"
          detail="Coding threads only: lets commands reach the internet. Chat code is always offline."
          on={sandbox.network}
          onChange={(on) => void save({ sandboxNetwork: on })}
        />
      </div>

      <Field
        label="Image"
        value={image}
        onChange={setImage}
        placeholder={sandbox.defaultImage}
        mono
        spellCheck={false}
        hint="Any image with /bin/sh. Chat code also needs python3 in it."
      />

      <div className="flex items-center gap-2">
        {unsaved && (
          <button
            type="button"
            onClick={() => void save({ sandboxImage: image.trim() || null })}
            className="rounded-[var(--radius-sm)] px-2.5 py-1 text-[0.75rem] transition-opacity hover:opacity-85"
            style={{ background: "var(--ink)", color: "var(--paper)" }}
          >
            Save image
          </button>
        )}
        <button
          type="button"
          onClick={() => void prepare()}
          disabled={preparing || unsaved}
          className="rounded-[var(--radius-sm)] border px-2.5 py-1 text-[0.75rem] transition-colors hover:bg-[var(--wash)] disabled:opacity-40"
          style={{ borderColor: "var(--line)" }}
        >
          {preparing ? "Downloading…" : "Prepare"}
        </button>
        <span className="text-[0.6875rem]" style={{ color: "var(--ink-3)" }}>
          {preparing
            ? "This can take a few minutes the first time."
            : (prepared ?? "Downloads the image. The only time the sandbox uses the network.")}
        </span>
      </div>

      <p
        className="mt-3 text-[0.75rem]"
        style={{ color: sandbox.state === "unavailable" ? "var(--danger)" : "var(--ink-3)" }}
      >
        {sandbox.state === "ready"
          ? `Ready — code runs in ${sandbox.image ?? sandbox.defaultImage}.`
          : sandbox.state === "unavailable"
            ? `On, but it cannot run: ${sandbox.problem ?? "no reason was given."} Until this is fixed, coding threads will not run commands at all.`
            : "Off — chats have no code tool, and coding threads run commands on this machine."}
      </p>

      {failure && (
        <p className="mt-2 text-[0.75rem]" style={{ color: "var(--danger)" }}>
          {failure}
        </p>
      )}
    </section>
  );
}

/**
 * One on/off row.
 *
 * The same row shape as the connection lists in `WorkspaceDefaults.tsx`, with
 * the state written out as a word: there is no switch component in this app,
 * and a word needs no colour to be read.
 */
function Toggle({
  label,
  detail,
  on,
  onChange,
}: {
  label: string;
  detail?: string;
  on: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      onClick={() => onChange(!on)}
      className="flex w-full items-center gap-2 border-b px-2.5 py-1.5 text-left transition-colors last:border-b-0 hover:bg-[var(--wash)]"
      style={{ borderColor: "var(--line)", background: on ? "var(--wash)" : undefined }}
    >
      <span className="min-w-0">
        <span className="block text-[0.8125rem]">{label}</span>
        {detail && (
          <span className="block text-[0.6875rem]" style={{ color: "var(--ink-3)" }}>
            {detail}
          </span>
        )}
      </span>
      <span
        className="ml-auto shrink-0 font-mono text-[0.6875rem]"
        style={{ color: on ? "var(--ink)" : "var(--ink-3)" }}
      >
        {on ? "On" : "Off"}
      </span>
    </button>
  );
}
