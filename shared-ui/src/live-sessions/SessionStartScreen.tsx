"use client";

import { getDraft, prependToDraft } from "./drafts";
import { MAX_INPUT_CHARS, normalizeInputText, messageLength, validateSessionMessage } from "draft-core/live-sessions";

import { DEFAULT_HARNESS_ID, HARNESSES, getHarness, harnessModes, interactiveAdapterFor, type HarnessId } from "draft-core/harnesses";
import { AttachmentTiles } from "./AttachmentTiles";
import { useAttachInputs } from "./attach-inputs";
import { discardHeldAttachments, useAttachments } from "./useAttachments";
import { ModeMenu } from "./ModeMenu";
import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode, type SetStateAction, type Dispatch } from "react";
import { SectionedPicker } from "../controls/SectionedPicker";
import { clearDraft, NEW_SESSION_DRAFT_KEY, useDraft } from "./drafts";
import { agentPickerSections, agentSummary } from "../controls/agent-picker";
import { useAgentDefaults, type AgentDefaultsLoader } from "./useAgentDefaults";
import { FolderIcon, submitOnEnter, useAutoGrow } from "./message-box";
import { ColumnToggleButton } from "./SessionsLayout";
import { usePopover } from "./usePopover";
import { Toggle } from "../settings/SettingsRow";
import { branchProblem, cloudRepoFromRemote, cloudStartFailure, repoProblem, type CloudStartField } from "./cloud-start";
import { EnvChecklist } from "./EnvChecklist";
import { useSecondClock } from "./CloudStartNotice";
import { elapsedLabel } from "./cloud-start-notice";
import { loadRecentRepos, rememberRepo } from "./recent-repos";

/** Above this a snapshot warns that copying takes a while; above the limit it is refused. The desktop app checks the limit again. */
const SNAPSHOT_WARN_BYTES = 100 * 1024 * 1024;
const SNAPSHOT_LIMIT_BYTES = 1024 * 1024 * 1024;
const megabytes = (bytes: number) => (bytes < 1024 * 1024 ? "under 1 MB" : `${Math.round(bytes / (1024 * 1024)).toLocaleString()} MB`);

const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

/** `detail` is a sentence for the person, when the code alone does not say enough (a folder over the size cap). */
export type StartResult = { ok: true } | { ok: false; error: string; detail?: string; retryRequest?: StartRequest };

interface StartFields {
  startRequestId?: string;
  text: string;
  /** Alias the harness CLI takes as its model; null for the harness default. */
  model: string | null;
  /** A reasoning effort the model accepts; null for the harness default. */
  effort: string | null;
  permissionMode?: string;
  approvalMode?: string;
}

/** A session on this computer. `runtime` is left out, since a computer is the default. */
export interface LocalStartRequest extends StartFields {
  runtime?: "local";
  harness: HarnessId;
  folderPath: string;
}

/** A session in Draft Cloud that starts from a GitHub repository. */
export interface CloudStartRequest extends StartFields {
  runtime: "cloud";
  harness: HarnessId;
  source: "repo";
  /** The https address of the GitHub repository. Empty starts an empty project. */
  gitRemote: string;
  branch: string;
  network: "restricted" | "open";
}

/** A session in Draft Cloud that starts from a copy of a folder. Only the `.env` files in `includeEnvFiles` are copied. */
export interface CloudSnapshotStartRequest extends StartFields {
  runtime: "cloud";
  harness: HarnessId;
  source: "snapshot";
  folderPath: string;
  /** Paths relative to the folder, as the checklist listed them. */
  includeEnvFiles: string[];
  network: "restricted" | "open";
}

export type StartRequest = LocalStartRequest | CloudStartRequest | CloudSnapshotStartRequest;

/** Why a harness cannot be started on this computer yet, or may not work well. */
export type HarnessProblem = "missing" | "signed_out" | "untested_version";

const PROBLEM_HINTS: Record<HarnessProblem, string> = { missing: "Set up", signed_out: "Set up", untested_version: "Untested version" };

/** Blocks Start. An untested version only warns. */
const blocks = (problem: HarnessProblem | undefined) => problem === "missing" || problem === "signed_out";

function problemLine(label: string, problem: HarnessProblem | undefined, devOnly: boolean): string | null {
  if (problem === "missing") return `${label} is not installed on this computer.`;
  if (problem === "signed_out") return `${label} is not signed in. Run it in a terminal and sign in.`;
  if (problem === "untested_version" && devOnly) return `[DEV ONLY] This version of ${label} is newer or older than the one Draft was tested with. Some things may not work.`;
  return null;
}

const RUNTIMES = [
  { value: "local", label: "This computer" },
  { value: "cloud", label: "Draft Cloud" },
] as const;

type Runtime = (typeof RUNTIMES)[number]["value"];

const SOURCES = [
  { value: "repo", label: "GitHub repository" },
  { value: "snapshot", label: "This folder (snapshot)" },
] as const;

type Source = (typeof SOURCES)[number]["value"];

const startValues = new Map<string, unknown>();

const accepted = new WeakSet<StartRequest>();

/** Call when a start is shown optimistically. Its message leaves the draft now, and finishing later leaves the draft alone. */
export function acceptSessionStart(request: StartRequest, files?: File[]) {
  accepted.add(request);
  if (getDraft(NEW_SESSION_DRAFT_KEY).trim() === request.text) clearDraft(NEW_SESSION_DRAFT_KEY);
  if (files?.length) discardHeldAttachments(NEW_SESSION_DRAFT_KEY, files);
}

export function clearSessionStartValues() {
  startValues.clear();
}

export function prefillSessionStart(request: StartRequest) {
  startValues.clear();
  startValues.set("harness", request.harness);
  startValues.set("model", request.model);
  startValues.set("effort", request.effort);
  startValues.set("runtime", request.runtime ?? "local");
  startValues.set("modeChoices", { [request.harness]: { permissionMode: request.permissionMode, approvalMode: request.approvalMode } });
  if (request.runtime === "cloud") {
    startValues.set("source", request.source);
    startValues.set("openNetwork", request.network === "open");
    if (request.source === "repo") { startValues.set("repo", request.gitRemote); startValues.set("branch", request.branch); }
    else { startValues.set("chosen", request.folderPath || null); startValues.set("includeEnv", request.includeEnvFiles); }
  } else startValues.set("chosen", request.folderPath || null);
  if (getDraft(NEW_SESSION_DRAFT_KEY) !== request.text) prependToDraft(NEW_SESSION_DRAFT_KEY, [request.text]);
}

function useStartValue<T>(key: string, initial: T): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState<T>(() => startValues.has(key) ? startValues.get(key) as T : initial);
  const update: Dispatch<SetStateAction<T>> = (next) => {
    setValue((previous) => {
      const value = typeof next === "function" ? (next as (previous: T) => T)(previous) : next;
      startValues.set(key, value);
      return value;
    });
  };
  return [value, update];
}

/** A start that failed, and the part of the screen it belongs to. */
type Failure = { field: CloudStartField; message: string };

/**
 * A row of radio buttons. Arrow keys move the choice and the focus. Used for where a session runs and where its files come from.
 */
function Segmented<T extends string>({
  labelId,
  options,
  value,
  onChoose,
}: {
  labelId: string;
  options: ReadonlyArray<{ value: T; label: string }>;
  value: T;
  onChoose: (next: T) => void;
}) {
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);

  function onKey(event: KeyboardEvent<HTMLButtonElement>) {
    if (!event.key.startsWith("Arrow")) return;
    event.preventDefault();
    const step = event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 1;
    const index = (options.findIndex((option) => option.value === value) + step + options.length) % options.length;
    onChoose(options[index]!.value);
    buttons.current[index]?.focus();
  }

  return (
    <div className="ui-segmented" role="radiogroup" aria-labelledby={labelId}>
      {options.map((option, index) => (
        <button
          key={option.value}
          ref={(node) => { buttons.current[index] = node; }}
          type="button"
          role="radio"
          aria-checked={value === option.value}
          tabIndex={value === option.value ? 0 : -1}
          className={`ui-segmented__option${value === option.value ? " ui-segmented__option--selected" : ""}`}
          onClick={() => onChoose(option.value)}
          onKeyDown={onKey}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/**
 * Empty state of the Sessions area: pick where it runs and a folder or repository, type a first message, start.
 * `cloud` turns on Draft Cloud. Its `folderRemote` reads a folder's git remote to fill in the repository, and its
 * `envFiles` lists the `.env` files a folder snapshot could include.
 */
export function SessionStartScreen({
  recentFolders,
  onBrowse,
  onStart,
  onDiscardStart,
  availability = {},
  devOnly = false,
  agentDefaults,
  renderSetup,
  cloud,
  canAttach = false,
  defaultHarness,
  cloudOnly = false,
}: {
  /** Web sessions always run in Draft Cloud and cannot use a local folder snapshot. */
  cloudOnly?: boolean;
  /** Whether the app can upload a file once the session exists, so the box takes files. Only the desktop app can for now. */
  canAttach?: boolean;
  /** The harness for a person who has not picked one: the one that matches the workspace's lab. */
  defaultHarness?: HarnessId;
  /** What is wrong with a harness on this computer, by harness id. A harness with no entry is ready. */
  availability?: Partial<Record<string, HarnessProblem>>;
  /** Show untested-version notices in development builds only. */
  devOnly?: boolean;
  /** Says what "Default" means for a harness on this computer. Only the desktop app can. */
  agentDefaults?: AgentDefaultsLoader;
  /** Help to make a harness ready, shown in place of the problem line while it blocks Start. Null for a harness with none. */
  renderSetup?: (harness: HarnessId) => ReactNode;
  /** Offers Draft Cloud. Keep both functions stable: each runs again whenever its identity changes. */
  cloud?: {
    folderRemote: (folderPath: string) => Promise<string | null>;
    /** How much a snapshot of the folder would copy. Rejects when the folder cannot be read. */
    folderSize?: (folderPath: string) => Promise<{ bytes: number; fileCount: number }>;
    /** The `.env*` files in a folder, relative to it. Rejects when the folder cannot be read. */
    envFiles: (folderPath: string) => Promise<string[]>;
    /** A repository's branches (owner/name), or null when Draft cannot list them. The branch field stays free text then. */
    branches?: (repo: string) => Promise<{ defaultBranch: string; branches: string[] } | null>;
    /** Whether the workspace has GitHub connected. Null while it loads. Without it the agent cannot push or read PRs. */
    githubConnected?: boolean | null;
    /** Opens the place to connect GitHub. */
    onConnectGithub?: () => void;
    /** The harnesses a cloud session can start on. Without it, Claude Code only. */
    harnesses?: readonly HarnessId[];
  };
  recentFolders: string[];
  onBrowse: () => Promise<string | null>;
  /** `progress` names the step a slow start is on, such as copying a folder. */
  onDiscardStart?: () => void;
  /** `files` are the ones to send with the first message. They are held here and uploaded by the app once the session exists. */
  onStart: (request: StartRequest, progress?: (step: string) => void, files?: File[]) => Promise<StartResult>;
}) {
  const [retryRequest, setRetryRequest] = useState<StartRequest | null>(null);
  const [chosen, setChosen] = useStartValue<string | null>("chosen", null);
  const [text, setText] = useDraft(NEW_SESSION_DRAFT_KEY);
  const inputLength = messageLength(normalizeInputText(text).trim());
  const [harness, setHarness] = useStartValue<HarnessId>("harness", DEFAULT_HARNESS_ID);
  // The lab can arrive after the first render. It only fills in a harness the person has not chosen on this screen yet.
  const harnessChosen = useRef(startValues.has("harness"));
  useEffect(() => {
    if (defaultHarness && !harnessChosen.current && getHarness(defaultHarness)) setHarness(defaultHarness);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [defaultHarness]);
  const [model, setModel] = useStartValue<string | null>("model", null);
  const [effort, setEffort] = useStartValue<string | null>("effort", null);
  const [modeChoices, setModeChoices] = useStartValue<Record<string, { permissionMode?: string; approvalMode?: string }>>("modeChoices", {});
  const [runtime, setRuntime] = useStartValue<Runtime>("runtime", "local");
  const [source, setSource] = useStartValue<Source>("source", "repo");
  const [repo, setRepo] = useStartValue("repo", "");
  const [branch, setBranch] = useStartValue("branch", "main");
  const [openNetwork, setOpenNetwork] = useStartValue("openNetwork", false);
  const [envFiles, setEnvFiles] = useState<string[] | null>(null);
  const [envError, setEnvError] = useState<string | null>(null);
  const [includeEnv, setIncludeEnv] = useStartValue<string[]>("includeEnv", []);
  const [size, setSize] = useState<{ bytes: number; fileCount: number } | null>(null);
  const repoEdited = useRef(startValues.get("repoEdited") === true);
  const [starting, setStarting] = useState(false);
  const [step, setStep] = useState<string | null>(null);
  const [copyStartedAt, setCopyStartedAt] = useState<string | null>(null);
  const now = useSecondClock(copyStartedAt !== null);
  const [recentRepos, setRecentRepos] = useState<string[]>(() => loadRecentRepos());
  const [suggested, setSuggested] = useState<string | null>(null);
  const [branchOptions, setBranchOptions] = useState<string[]>([]);
  const branchEdited = useRef(startValues.get("branchEdited") === true);
  const [failure, setFailure] = useState<Failure | null>(null);
  const { open, setOpen, rootRef, triggerRef } = usePopover();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const ids = { branchList: useId(), where: useId(), source: useId(), repo: useId(), branch: useId(), repoError: useId(), branchError: useId(), network: useId(), repoList: useId(), repoHint: useId() };
  useAutoGrow(inputRef, text);

  const folder = chosen ?? recentFolders[0] ?? null;
  const cloudOn = cloud !== undefined && (cloudOnly || runtime === "cloud");
  const inputLimit = MAX_INPUT_CHARS;
  const snapshotOn = cloudOn && !cloudOnly && source === "snapshot";
  const cloudHarnesses: readonly HarnessId[] = cloud?.harnesses ?? ["claude"];
  const activeHarness: HarnessId = cloudOn && !cloudHarnesses.includes(harness) ? "claude" : harness;
  const attachments = useAttachments(null, null, NEW_SESSION_DRAFT_KEY);
  const takesFiles = canAttach && interactiveAdapterFor(activeHarness)?.capabilities.attachments.images === true;
  const attach = useAttachInputs(takesFiles ? attachments : undefined);
  const modes = harnessModes(activeHarness, model);
  const choices = modeChoices[activeHarness];
  const selectedModes = {
    ...(modes.permission.some((option) => option.value === choices?.permissionMode) ? { permissionMode: choices!.permissionMode } : {}),
    ...(modes.approval.some((option) => option.value === choices?.approvalMode) ? { approvalMode: choices!.approvalMode } : {}),
  };
  const chooseMode = (change: { permissionMode?: string; approvalMode?: string }) =>
    setModeChoices((choices) => ({ ...choices, [activeHarness]: { ...choices[activeHarness], ...change } }));
  const localProblem = cloudOn ? undefined : availability[harness];
  const setup = blocks(localProblem) ? renderSetup?.(harness) : null;
  const line = problemLine(getHarness(harness)?.label ?? harness, localProblem, devOnly);
  const defaults = useAgentDefaults(cloudOn ? undefined : agentDefaults, activeHarness);
  const folderRemote = cloud?.folderRemote;
  const envFilesOf = cloud?.envFiles;
  const folderSizeOf = cloud?.folderSize;
  const tooLarge = size !== null && size.bytes > SNAPSHOT_LIMIT_BYTES;

  const repoValue = cloudRepoFromRemote(repo);
  const repoError = repo.trim() ? repoProblem(repoValue) : null;
  const branchError = branchProblem(branch);
  const emptyProject = repoValue === "";
  const cloudReady = emptyProject || (!repoProblem(repoValue) && !branchProblem(branch) && branch.trim() !== "");
  // The checklist must have loaded, or failed, before a snapshot can start. A failed listing includes no .env files.
  const snapshotReady = folder !== null && (envFiles !== null || envError !== null) && !tooLarge;
  const cloudStartable = snapshotOn ? snapshotReady : cloudReady;

  // The repository follows the folder's git remote until the person types their own.
  useEffect(() => {
    if (!cloudOn || !folder || !folderRemote) return;
    let current = true;
    void folderRemote(folder)
      .then((remote) => {
        const repoOfFolder = remote ? cloudRepoFromRemote(remote) : null;
        if (!current) return;
        setSuggested(repoOfFolder);
        if (!repoEdited.current) setRepo(repoOfFolder ?? recentRepos[0] ?? "");
      })
      .catch(() => {});
    return () => {
      current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the recent list only fills an empty field once
  }, [cloudOn, folder, folderRemote]);

  // The branch list follows the repository. The branch field takes the default branch until the person types one.
  const branchesOf = cloud?.branches;
  const repoSlug = repoProblem(repoValue) ? null : repoValue.replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "");
  useEffect(() => {
    setBranchOptions([]);
    if (!cloudOn || snapshotOn || !repoSlug || !branchesOf) return;
    let current = true;
    const timer = setTimeout(() => {
      branchesOf(repoSlug)
        .then((found) => {
          if (!current || !found) return;
          setBranchOptions(found.branches);
          if (!branchEdited.current) setBranch(found.defaultBranch);
        })
        .catch((error: unknown) => console.error("[sessions] could not list the repository's branches", error));
    }, 300);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [cloudOn, snapshotOn, repoSlug, branchesOf]);

  // The size follows the folder. A failed check shows nothing; the desktop app still refuses a folder over the limit.
  useEffect(() => {
    setSize(null);
    if (!snapshotOn || !folder || !folderSizeOf) return;
    let current = true;
    folderSizeOf(folder)
      .then((found) => { if (current) setSize(found); })
      .catch((error: unknown) => console.error("[sessions] could not measure the folder", error));
    return () => {
      current = false;
    };
  }, [snapshotOn, folder, folderSizeOf]);

  // The .env checklist follows the folder. A new folder starts with nothing ticked.
  useEffect(() => {
    setEnvFiles(null);
    setEnvError(null);
    if (startValues.get("envFolder") !== folder) {
      startValues.set("envFolder", folder);
      setIncludeEnv([]);
    }
    if (!snapshotOn || !folder || !envFilesOf) return;
    let current = true;
    envFilesOf(folder)
      .then((files) => {
        if (current) setEnvFiles(files);
      })
      .catch((error: unknown) => {
        console.error("[sessions] could not list the folder's .env files", error);
        if (current) setEnvError("Draft could not read this folder's .env files, so none will be included.");
      });
    return () => {
      current = false;
    };
  }, [snapshotOn, folder, envFilesOf]);

  function chooseRuntime(next: Runtime) {
    setFailure(null);
    setRuntime(next);
    if (next === "cloud" && !cloudHarnesses.includes(harness)) {
      setHarness("claude");
      setModel(null);
      setEffort(null);
    }
  }

  function chooseSource(next: Source) {
    setFailure(null);
    setSource(next);
  }

  function toggleEnvFiles(files: string[], ticked: boolean) {
    setFailure(null);
    setIncludeEnv((current) => (ticked ? [...new Set([...current, ...files])] : current.filter((entry) => !files.includes(entry))));
  }

  async function browse() {
    setOpen(false);
    const picked = await onBrowse();
    if (picked) setChosen(picked);
  }

  /** The failure the person sees for a start that did not happen. A server code maps to the part of the form it is about. */
  function failureOf(result: { error: string; detail?: string }): Failure {
    if (!cloudOn) return { field: "general", message: result.error };
    if (result.detail) return { field: "general", message: result.detail };
    return cloudStartFailure(result.error, snapshotOn ? "snapshot" : "repo");
  }

  async function submit(event?: FormEvent) {
    event?.preventDefault();
    const message = text.trim();
    if (!message || starting) return;
    if (takesFiles && attachments.failed) return;
    const files = takesFiles ? attachments.held : [];
    const sentKeys = takesFiles ? attachments.items.filter((item) => item.status === "held").map((item) => item.key) : [];
    const checked = validateSessionMessage(message, inputLimit);
    if (!checked.ok) { setFailure({ field: "general", message: "The message exceeds Draft’s message limit." }); return; }
    if (cloudOn ? !cloudStartable : !folder) return;
    const fields = { text: checked.text, model, effort, ...selectedModes };
    const request: StartRequest = cloudOn
      ? snapshotOn
        ? {
            ...fields,
            runtime: "cloud",
            harness: activeHarness,
            source: "snapshot",
            folderPath: folder!,
            includeEnvFiles: (envFiles ?? []).filter((file) => includeEnv.includes(file)),
            network: openNetwork ? "open" : "restricted",
          }
        : { ...fields, runtime: "cloud", harness: activeHarness, source: "repo", gitRemote: repoValue, branch: emptyProject ? "" : branch.trim(), network: openNetwork ? "open" : "restricted" }
      : { ...fields, harness, folderPath: folder! };
    setStarting(true);
    setFailure(null);
    if (snapshotOn) setCopyStartedAt(new Date().toISOString());
    try {
      const result = files.length > 0 ? await onStart(request, snapshotOn ? setStep : undefined, files) : snapshotOn ? await onStart(request, setStep) : await onStart(request);
      if (result.ok) {
        // This screen may be gone by now, and the draft may already be the next session's message.
        if (!accepted.has(request) && getDraft(NEW_SESSION_DRAFT_KEY).trim() === message) clearDraft(NEW_SESSION_DRAFT_KEY);
        // Only the files that were sent go: this screen may be gone, and the person may have added files to the next message.
        sentKeys.forEach(attachments.remove);
        if (request.runtime === "cloud" && request.source === "repo" && request.gitRemote) setRecentRepos(rememberRepo(request.gitRemote));
      } else { setFailure(failureOf(result)); setRetryRequest(result.retryRequest ?? null); }
    } finally {
      setStarting(false);
      setStep(null);
      setCopyStartedAt(null);
    }
  }

  const repoShown = repoError ?? (failure?.field === "repo" ? failure.message : null);
  const repoHint = suggested && repoValue === suggested && folder ? `From ${folderName(folder)}. Pick a recent repository or paste another URL.` : null;
  // A start without GitHub still works; the agent explains how to connect it when it needs repository access.
  const githubMissing = cloudOn && cloud?.githubConnected === false;
  const generalFailure = failure && failure.field !== "repo" && failure.field !== "branch" && failure.field !== "network" ? failure.message : null;
  const branchShown = branchError ?? (failure?.field === "branch" ? failure.message : null);

  return (
    <div className="ui-session ui-start">
      <header className="ui-session__header">
        <nav className="ui-session__crumbs" aria-label="Breadcrumb">
          <ColumnToggleButton where="main" />
          <h1 className="ui-session__title">New session</h1>
        </nav>
      </header>
      {copyStartedAt && folder ? (
        <div className="ui-start__body ui-start__copying">
          <div className="ui-session__start ui-session__start--progress" role="status">
            <p className="ui-session__start-title">
              {step === "Starting…" ? "Starting Draft Cloud" : `Copying ${folderName(folder)} to Draft Cloud`}
              <span className="ui-muted ui-session__start-clock"> {elapsedLabel(copyStartedAt, now)}</span>
            </p>
            <p className="ui-muted">
              {size ? `${size.fileCount.toLocaleString()} files, ${megabytes(size.bytes)}. ` : ""}
              The session opens when the copy is done. Your message sends once the agent is ready.
            </p>
          </div>
          <div className="ui-start__queued">
            <p className="ui-start__queued-text">{text}</p>
            {takesFiles && attachments.held.length > 0 && <p className="ui-muted">{attachments.held.length === 1 ? "1 file" : `${attachments.held.length} files`} will be sent with it</p>}
            <p className="ui-muted">Queued, waiting for the copy</p>
          </div>
        </div>
      ) : (
      <div className="ui-start__body">
        <p className="ui-start__heading">What should we work on?</p>
        {cloudOnly && <p className="ui-muted">This session runs in Draft Cloud.</p>}
        {cloud && !cloudOnly && (
          <div className="ui-start__where">
            <span id={ids.where} className="ui-muted">Where it runs</span>
            <Segmented labelId={ids.where} options={RUNTIMES} value={runtime} onChoose={chooseRuntime} />
          </div>
        )}
        {cloudOn && !cloudOnly && (
          <div className="ui-start__where">
            <span id={ids.source} className="ui-muted">Source</span>
            <Segmented labelId={ids.source} options={SOURCES} value={source} onChoose={chooseSource} />
          </div>
        )}
        {githubMissing && (
          <div className="ui-start__alert" role="note">
            <p><strong>GitHub is not connected.</strong> The agent cannot clone private repositories, push or open pull requests until it is.</p>
            {cloud?.onConnectGithub && <button type="button" className="ui-btn ui-btn--primary" onClick={cloud.onConnectGithub}>Connect GitHub</button>}
          </div>
        )}
        {cloudOn && (
          <details className="ui-start__advanced" open={openNetwork || failure?.field === "network"}>
            <summary className="ui-muted">Advanced</summary>
            <div className="ui-start__network">
              <Toggle
                checked={openNetwork}
                labelledBy={ids.network}
                onChange={(next) => { setFailure(null); setOpenNetwork(next); }}
              />
              <span id={ids.network} className="ui-start__network-label">Open network access</span>
              <span className="ui-muted">{openNetwork ? "The agent can reach any website." : "Off: the agent reaches only GitHub, npm, PyPI and Draft."}</span>
            </div>
            {openNetwork && <p className="ui-start__warning" role="note">Anyone in this session can make the agent send data anywhere.</p>}
            {failure?.field === "network" && <p className="ui-error" role="alert">{failure.message}</p>}
          </details>
        )}
        <form className="ui-composer__box ui-start__box" onSubmit={submit} {...attach.formProps}>
          {(!cloudOn || snapshotOn) && <div className="ui-composer__folder ui-start__folder" ref={rootRef}>
            <button ref={triggerRef} type="button" className="ui-start__folder-button" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
              <FolderIcon />
              <span>{folder ? folderName(folder) : "Choose a folder"}</span>
              <span aria-hidden="true">▾</span>
            </button>
            {open && (
              <ul className="ui-session__menu-list ui-start__menu" role="menu">
                {recentFolders.map((path) => (
                  <li key={path} role="none">
                    <button type="button" role="menuitem" className="ui-session__menu-item" title={path} onClick={() => { setChosen(path); setOpen(false); }}>
                      {folderName(path)}
                      <span className="ui-muted ui-start__path">{path}</span>
                    </button>
                  </li>
                ))}
                <li role="none">
                  <button type="button" role="menuitem" className="ui-session__menu-item" onClick={() => void browse()}>Browse…</button>
                </li>
              </ul>
            )}
          </div>}
          {cloudOn && !snapshotOn && (
            <>
              <div className="ui-composer__folder ui-start__repobar">
                <div className="ui-start__barfield ui-start__barfield--repo">
                  <label htmlFor={ids.repo} className="ui-start__barlabel">Repository</label>
                  <span className="ui-start__barinput">
                    <input
                      id={ids.repo}
                      className="ph-no-capture"
                      value={repo}
                      placeholder="None: start an empty project"
                      autoComplete="off"
                      spellCheck={false}
                      list={ids.repoList}
                      aria-invalid={repoShown ? true : undefined}
                      aria-describedby={repoShown ? ids.repoError : repoHint ? ids.repoHint : undefined}
                      onChange={(event) => { repoEdited.current = true; startValues.set("repoEdited", true); setFailure(null); setRepo(event.target.value); }}
                    />
                    <span aria-hidden="true">▾</span>
                  </span>
                  <datalist id={ids.repoList}>
                    {[...new Set([...(suggested ? [suggested] : []), ...recentRepos])].map((entry) => <option key={entry} value={entry} />)}
                  </datalist>
                </div>
                {!emptyProject && <div className="ui-start__barfield ui-start__barfield--branch">
                  <label htmlFor={ids.branch} className="ui-start__barlabel">Branch</label>
                  <span className="ui-start__barinput">
                    <input
                      id={ids.branch}
                      className="ph-no-capture"
                      value={branch}
                      autoComplete="off"
                      spellCheck={false}
                      aria-invalid={branchShown ? true : undefined}
                      aria-describedby={branchShown ? ids.branchError : undefined}
                      list={branchOptions.length > 0 ? ids.branchList : undefined}
                      onChange={(event) => { branchEdited.current = true; startValues.set("branchEdited", true); setFailure(null); setBranch(event.target.value); }}
                    />
                    <span aria-hidden="true">▾</span>
                  </span>
                  {branchOptions.length > 0 && (
                    <datalist id={ids.branchList}>
                      {branchOptions.map((name) => <option key={name} value={name} />)}
                    </datalist>
                  )}
                </div>}
              </div>
              {(repoShown || branchShown || repoHint) && (
                <div className="ui-start__barnotes">
                  {repoShown && <p id={ids.repoError} className="ui-error">{repoShown}</p>}
                  {!repoShown && repoHint && <p id={ids.repoHint} className="ui-muted">{repoHint}</p>}
                  {branchShown && <p id={ids.branchError} className="ui-error">{branchShown}</p>}
                </div>
              )}
            </>
          )}
          {snapshotOn && (
            <div className="ui-start__snapshot">
              <p className="ui-muted">Copies this folder to Draft Cloud. Files your .gitignore skips, .git and node_modules are left out.</p>
              {size && !tooLarge && size.bytes <= SNAPSHOT_WARN_BYTES && <p className="ui-muted">{size.fileCount.toLocaleString()} files, {megabytes(size.bytes)}</p>}
              {size && !tooLarge && size.bytes > SNAPSHOT_WARN_BYTES && (
                <p className="ui-start__warning" role="note">This folder holds {megabytes(size.bytes)} in {size.fileCount.toLocaleString()} files. Copying it may take a few minutes.</p>
              )}
              {tooLarge && (
                <p className="ui-error" role="alert">This folder holds {megabytes(size!.bytes)}, over the 1 GB limit. Add large files to .gitignore, or start from a GitHub repository.</p>
              )}
              <fieldset className="ui-start__env">
                <legend className="ui-muted">.env files</legend>
                {envFiles && envFiles.length > 0 && <p className="ui-start__warning" role="note">Anyone in this session can ask the agent to read these.</p>}
                {envError && <p className="ui-error" role="alert">{envError}</p>}
                {envFiles === null && !envError && <p className="ui-muted" role="status">Looking for .env files…</p>}
                {envFiles?.length === 0 && <p className="ui-muted">No .env files in this folder.</p>}
                {envFiles && envFiles.length > 0 && <EnvChecklist files={envFiles} ticked={includeEnv} onToggle={toggleEnvFiles} />}
              </fieldset>
            </div>
          )}
          {takesFiles && <AttachmentTiles items={attachments.items} onRemove={attachments.remove} onRetry={attachments.retry} onEmpty={() => inputRef.current?.focus()} />}
          {takesFiles && attachments.failed && <p className="ui-muted ui-attach__hint">Remove the file that could not be attached to start.</p>}
          <div className="ui-composer__row">
            <label className="ui-visually-hidden" htmlFor="start-message">First message</label>
            <textarea
              ref={inputRef}
              id="start-message"
              className="ui-composer__input"
              rows={1}
              autoFocus
              placeholder="Describe a task to start a new session…"
              value={text}
              onChange={(event) => setText(event.target.value)}
              onPaste={attach.onPaste}
              onKeyDown={submitOnEnter(() => void submit())}
            />
            <div className="ui-composer__footer">
              <SectionedPicker
                label="Agent and model"
                align="start"
                sections={agentPickerSections({
                  value: { harness: activeHarness, model, effort },
                  defaults,
                  onChange: (next) => { harnessChosen.current = true; setHarness(next.harness); setModel(next.model); setEffort(next.effort); },
                  harnesses: HARNESSES.map((option) =>
                    cloudOn && !cloudHarnesses.includes(option.id)
                      ? { value: option.id, label: option.label, hint: "Coming soon", disabled: true }
                      : { value: option.id, label: option.label, hint: availability[option.id] && (availability[option.id] !== "untested_version" || devOnly) ? PROBLEM_HINTS[availability[option.id]!] : undefined },
                  ),
                })}
              >
                {agentSummary(activeHarness, model, effort, defaults)}
              </SectionedPicker>
              {modes.permission.length > 0 && <ModeMenu
                label="Mode"
                showLabel
                options={[{ value: "harness-default", label: "Harness default", description: "Uses the harness's starting mode" }, ...modes.permission]}
                value={selectedModes.permissionMode ?? "harness-default"}
                onSelect={(value) => chooseMode({ permissionMode: value === "harness-default" ? undefined : value })}
              />}
              {modes.approval.length > 0 && <ModeMenu
                label="Approvals"
                showLabel
                options={[{ value: "harness-default", label: "Harness default", description: "Uses the harness's starting approvals" }, ...modes.approval.filter((option) => !cloudOn || option.value !== "full-access")]}
                value={selectedModes.approvalMode ?? "harness-default"}
                onSelect={(value) => chooseMode({ approvalMode: value === "harness-default" ? undefined : value })}
              />}
              {attach.picker}
              <button
                type="submit"
                className="ui-btn ui-btn--primary"
                disabled={starting || !text.trim() || inputLength > inputLimit || (takesFiles && attachments.failed) || (cloudOn ? !cloudStartable : !folder || blocks(localProblem))}
              >
                {starting ? (step ?? "Starting…") : "Start"}
              </button>
            </div>
            {inputLength > inputLimit && <p className="ui-error" role="alert">Message is {(inputLength - inputLimit).toLocaleString()} characters over Draft’s {inputLimit.toLocaleString()}-character limit.</p>}
            {retryRequest && <button type="button" className="ui-link" disabled={starting} onClick={async () => {
              setStarting(true);
              try {
                const result = await onStart(retryRequest);
                if (!result.ok) setFailure(failureOf(result));
                else { clearDraft(NEW_SESSION_DRAFT_KEY); setRetryRequest(null); }
              } finally { setStarting(false); }
            }}>Retry previous start</button>}
            {retryRequest && onDiscardStart && <button type="button" className="ui-link" disabled={starting} onClick={() => { onDiscardStart(); setRetryRequest(null); setFailure(null); }}>Discard retry (previous session may still start)</button>}
            {generalFailure && <p className="ui-error ui-start__failure" role="alert">{generalFailure}</p>}
          </div>
        </form>
        {!cloudOn && !folder && <p className="ui-muted">Choose a folder to start in.</p>}
        {snapshotOn && !folder && <p className="ui-muted">Choose a folder to copy.</p>}
        {!cloudOn && (setup ?? (line && <p className={blocks(localProblem) ? "ui-error" : "ui-muted"} role="status">{line}</p>))}
      </div>
      )}
    </div>
  );
}
