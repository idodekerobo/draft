"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { relativeTime } from "../relative-time";
import type { CloudEnvironmentApi, CloudEnvironmentSettingsView } from "./cloud-environment-api";
import { SettingsRow } from "./SettingsRow";

const queryKey = ["cloud-environment"] as const;

const listOf = (text: string) => text.replace(/#.*$/gm, "").split(/[\s,]+/).filter(Boolean);

// Each starts by saying it is an example, so grey text is not taken for something already saved.
const SCRIPT_EXAMPLE = `# Example. Nothing is saved until you type.
set -euo pipefail
mkdir -p "$HOME/.local/bin"

# Install the Supabase CLI
curl -fsSL https://github.com/supabase/cli/releases/download/v2.111.0/supabase_linux_amd64.tar.gz \\
  | tar -xz -C "$HOME/.local/bin" supabase

# Install an npm CLI
npm install --global --prefix "$HOME/.local" vercel`;
const PACKAGES_EXAMPLE = `# Example. Nothing is saved until you type.
ffmpeg
jq
libpq-dev
imagemagick`;
const HOSTS_EXAMPLE = `# Example. Nothing is saved until you type.
db.example.com:5432
api.stripe.com:443
api.vercel.com:443`;

type Change = Parameters<CloudEnvironmentApi["save"]>[0];

/** One field of the environment, saved on its own. */
function Field({ label, helper, initial, rows, placeholder, error, change, api, onSaved }: {
  label: string;
  helper: string;
  initial: string;
  rows: number;
  placeholder: string;
  error: string;
  change: (text: string) => Change;
  api: CloudEnvironmentApi;
  onSaved: (next: CloudEnvironmentSettingsView) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (text: string) => api.save(change(text)),
    onSuccess: (next) => {
      setDraft(null);
      onSaved(next);
    },
  });

  return (
    <li>
      <form className="ui-cloud-env__form" onSubmit={(event) => { event.preventDefault(); if (draft !== null) save.mutate(draft); }}>
        <span className="ui-settings-row__helper">{helper}</span>
        <textarea className="ui-input ui-cloud-env__code" aria-label={label} rows={rows} spellCheck={false} placeholder={placeholder} value={draft ?? initial} onChange={(event) => setDraft(event.target.value)} />
        {save.isError && <p className="ui-error" role="alert">{error}</p>}
        {draft !== null && (
          <div className="ui-cloud-env__actions">
            <button type="submit" className="ui-btn ui-btn--primary" disabled={save.isPending}>{save.isPending ? "Saving…" : "Save"}</button>
            <button type="button" className="ui-link" onClick={() => setDraft(null)}>Discard</button>
          </div>
        )}
      </form>
    </li>
  );
}

/** What every sandbox has already, closed until someone wants to check. */
function BuiltIn({ label, items }: { label: string; items: string[] }) {
  return (
    <li>
      <details className="ui-cloud-env__history">
        <summary>{label}</summary>
        <ul className="ui-cloud-env__built-in">
          {items.map((item) => <li key={item}>{item}</li>)}
        </ul>
      </details>
    </li>
  );
}

function Secret({ name, api, onChange }: { name: string; api: CloudEnvironmentApi; onChange: (next: CloudEnvironmentSettingsView) => void }) {
  const [value, setValue] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const reveal = useMutation({ mutationFn: () => api.revealSecret(name), onSuccess: setValue });
  const remove = useMutation({ mutationFn: () => api.removeSecret(name), onSuccess: onChange });

  return (
    <li>
      <SettingsRow
        label={name}
        helper={value === null ? "••••••••" : <code className="ui-cloud-env__value">{value}</code>}
        control={
          <div className="ui-cloud-env__actions">
            <button type="button" className="ui-btn" disabled={reveal.isPending} onClick={() => (value === null ? reveal.mutate() : setValue(null))}>{value === null ? "Show" : "Hide"}</button>
            <button type="button" className="ui-btn" disabled={remove.isPending} onClick={() => (confirming ? remove.mutate() : setConfirming(true))} onBlur={() => setConfirming(false)}>{confirming ? "Confirm remove" : "Remove"}</button>
          </div>
        }
      />
      {(reveal.isError || remove.isError) && <p className="ui-error" role="alert">That did not work. Try again.</p>}
    </li>
  );
}

function NewSecret({ api, onSaved }: { api: CloudEnvironmentApi; onSaved: (next: CloudEnvironmentSettingsView) => void }) {
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const add = useMutation({
    mutationFn: () => api.setSecret(name.trim(), value),
    onSuccess: (next) => {
      setName("");
      setValue("");
      onSaved(next);
    },
  });

  return (
    <li>
      <form className="ui-cloud-env__form" onSubmit={(event) => { event.preventDefault(); add.mutate(); }}>
        <div className="ui-cloud-env__new">
          <input className="ui-input" aria-label="Secret name" placeholder="SUPABASE_ACCESS_TOKEN" autoComplete="off" spellCheck={false} value={name} onChange={(event) => setName(event.target.value)} />
          <input className="ui-input" aria-label="Secret value" type="password" placeholder="Value" autoComplete="new-password" value={value} onChange={(event) => setValue(event.target.value)} />
          <button type="submit" className="ui-btn" disabled={!name.trim() || !value || add.isPending}>Add secret</button>
        </div>
        {add.isError && <p className="ui-error" role="alert">Could not save the secret. A name uses letters, digits and _, and Draft reserves some names.</p>}
      </form>
    </li>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <>
      <h2 className="ui-group-label">{title}</h2>
      <ul className="ui-rows">{children}</ul>
    </>
  );
}

/** The sections of the Cloud environment page. Each app supplies how it reaches the backend. */
export function CloudEnvironmentSections({ api }: { api: CloudEnvironmentApi }) {
  const client = useQueryClient();
  const { data: view, isError } = useQuery({ queryKey, queryFn: () => api.load(), retry: false });
  const show = (next: CloudEnvironmentSettingsView) => client.setQueryData(queryKey, next);

  if (isError) return <p className="ui-error" role="alert">Could not load the cloud environment.</p>;
  if (!view) return null;

  return (
    <>
      <p className="ui-page__intro">What your whole team&apos;s agents get in cloud sessions, routines and Home. A change reaches a sandbox the next time it starts.</p>

      <Section title="Secrets">
        <li><p className="ui-settings-row__helper ui-cloud-env__lead">Env vars, such as API keys. Agents see the names, and code in a sandbox can read the values.</p></li>
        {view.secrets.map((secret) => <Secret key={secret.name} name={secret.name} api={api} onChange={show} />)}
        <NewSecret api={api} onSaved={show} />
      </Section>

      <Section title="Install tools">
        <Field
          label="Setup script" api={api} onSaved={show} rows={12} initial={view.setup_script}
          helper="Empty until you add something. Bash that installs your CLIs before an agent starts. No root, so install into $HOME/.local/bin. It has 5 minutes and must be safe to run twice."
          placeholder={SCRIPT_EXAMPLE}
          error="Could not save the script. Try again."
          change={(text) => ({ setupScript: text })}
        />
      </Section>

      <Section title="System packages">
        <Field
          label="System packages" api={api} onSaved={show} rows={6} initial={view.system_packages.join("\n")}
          helper="Debian apt packages that need root, one per line. Draft installs them each time a machine starts, so each one adds to start time."
          placeholder={PACKAGES_EXAMPLE}
          error="Could not save. Use apt package names, such as ffmpeg or libpq-dev."
          change={(text) => ({ systemPackages: listOf(text) })}
        />
        <BuiltIn label="Already installed" items={view.built_in.tools} />
      </Section>

      <Section title="Network access">
        <Field
          label="Allowed hosts" api={api} onSaved={show} rows={6} initial={view.allowed_destinations.join("\n")}
          helper="Extra hosts for cloud sessions on the restricted network, one host:port per line. Routines and Home have open network."
          placeholder={HOSTS_EXAMPLE}
          error="Could not save. Write each host as host:port."
          change={(text) => ({ allowedDestinations: listOf(text) })}
        />
        <BuiltIn label="Already allowed" items={view.built_in.hosts} />
      </Section>

      {view.changes.length > 0 && (
        <Section title="Recent changes">
          {view.changes.map((change) => (
            <li key={change.created_at + change.summary} className="ui-cloud-env__history">
              {change.summary} <span className="ui-muted">{change.by_agent ? "by an agent, " : ""}{relativeTime(change.created_at)}</span>
              {change.previous_setup_script !== null && (
                <details>
                  <summary>Before this change</summary>
                  <pre className="ui-cloud-env__code">{[
                    change.previous_setup_script || "(no script)",
                    change.previous_packages?.length ? `\n# packages\n${change.previous_packages.join("\n")}` : "",
                    change.previous_destinations?.length ? `\n# hosts\n${change.previous_destinations.join("\n")}` : "",
                  ].filter(Boolean).join("\n")}</pre>
                </details>
              )}
            </li>
          ))}
        </Section>
      )}
    </>
  );
}
