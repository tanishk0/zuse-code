import { useState, useEffect, useEffectEvent } from "react";
import { SparkleIcon } from "@phosphor-icons/react/Sparkle";
import { MagnifyingGlassIcon } from "@phosphor-icons/react/MagnifyingGlass";
import { GearSixIcon } from "@phosphor-icons/react/GearSix";
import { BrowserIcon } from "@phosphor-icons/react/Browser";
import { TerminalIcon } from "@phosphor-icons/react/Terminal";
import { Icon } from "../../../components/Icon";
import { activeRun, type Activity, type Run } from "../../../types";
import { useMediaQuery } from "../../../hooks/useMediaQuery";

export interface ToolItem {
  kind: "tool";
  key: string;
  name: string;
  target?: string;
  text: string;
  done: boolean;
  error: boolean;
}

const phrases = {
  thinking: [
    "Turning the gears…",
    "Connecting the dots…",
    "Pondering…",
    "Piecing it together…",
  ],
  exploring: [
    "Digging around…",
    "Following the wires…",
    "Looking under the hood…",
    "Tracing the trail…",
  ],
  building: [
    "Tinkering…",
    "Assembling…",
    "Putting pieces together…",
    "Wiring things up…",
  ],
  checking: [
    "Taking it for a spin…",
    "Checking the bolts…",
    "Testing the machinery…",
    "Looking for cracks…",
  ],
  shell: ["At the terminal…", "Running a command…", "Working in the shell…"],
};

function phase(name?: string) {
  if (!name) return "thinking";
  if (name.startsWith("browser_")) return "checking";
  if (
    [
      "read",
      "grep",
      "ls",
      "find",
      "webSearch",
      "webFetch",
      "delegate",
    ].includes(name)
  )
    return "exploring";
  if (
    [
      "edit",
      "write",
      "apply_patch",
      "installDependencies",
      "downloadAsset",
      "preparePullRequest",
    ].includes(name)
  )
    return "building";
  if (["bash", "exec_command", "write_stdin"].includes(name)) return "shell";
  return "thinking";
}

const phaseIcons = {
  thinking: SparkleIcon,
  exploring: MagnifyingGlassIcon,
  building: GearSixIcon,
  checking: BrowserIcon,
  shell: TerminalIcon,
};

type Phase = keyof typeof phrases;
const actions: Record<string, [string, string]> = {
  read: ["Reading", "file"],
  write: ["Writing", "file"],
  edit: ["Editing", "file"],
  apply_patch: ["Editing", "files"],
  grep: ["Searching", "code"],
  find: ["Searching", "files"],
  ls: ["Listing", "directory"],
  exec_command: ["Running", "command"],
  bash: ["Running", "command"],
  write_stdin: ["Continuing", "terminal session"],
  browser_open: ["Opening", "preview"],
  browser_snapshot: ["Inspecting", "page"],
  browser_interact: ["Interacting with", "page"],
  browser_console: ["Checking", "browser console"],
  browser_screenshot: ["Capturing", "screenshot"],
  webSearch: ["Searching", "the web"],
  webFetch: ["Fetching", "web page"],
  downloadAsset: ["Downloading", "asset"],
  installDependencies: ["Installing", "dependencies"],
  delegate: ["Delegating", "investigation"],
  preparePullRequest: ["Preparing", "pull request"],
  askUser: ["Requesting", "clarification"],
};

function LiveLabel({ activity }: { activity: Phase }) {
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");
  const [label, setLabel] = useState(() => ({
    activity,
    index: Math.floor(Math.random() * phrases[activity].length),
  }));
  // Sample the current phase on a steady cadence, independent of command bursts.
  const advance = useEffectEvent(() => {
    setLabel((previous) => ({
      activity,
      index: (previous.index + 1) % phrases[activity].length,
    }));
  });
  useEffect(() => {
    if (reduced) return;
    const timer = setInterval(advance, 12000);
    return () => clearInterval(timer);
  }, [reduced]);
  const Glyph = phaseIcons[label.activity];
  return (
    <>
      <Glyph
        className="activity-icon"
        data-phase={label.activity}
        size={16}
        weight="bold"
        aria-hidden="true"
      />
      <span key={label.activity + label.index} className="activity-phrase">
        {phrases[label.activity][label.index]}
      </span>
    </>
  );
}

export function ActivityLine({
  run,
  tools,
  latest,
  connection,
}: {
  run: Run;
  tools: ToolItem[];
  latest?: Activity;
  connection: string;
}) {
  const live = activeRun(run) && latest?.type !== "run.finished";
  const [expanded, setExpanded] = useState(false);
  const current = tools.filter((tool) => !tool.done).at(-1);
  const earlier = tools.slice(0, -3);
  const failed = earlier.filter((tool) => tool.error).length;
  const notice = run.cancel_requested
    ? "Stopping…"
    : run.status === "queued"
      ? "Waiting for a worker"
      : connection === "Reconnecting"
        ? "Reconnecting…"
        : latest?.type === "model.retry"
          ? latest.payload.text
          : undefined;
  const streaming = latest?.type === "assistant.delta" && !current && !notice;
  if (!tools.length && (!live || streaming)) return null;
  return (
    <div className="activity-line" data-live={live}>
      {earlier.length > 0 && (
        <button
          className="activity-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <Icon name={expanded ? "chevron-down" : "chevron"} size={13} />
          <span>
            {expanded ? "Hide" : "Show"} {earlier.length} earlier{" "}
            {earlier.length === 1 ? "step" : "steps"}
          </span>
          {failed > 0 && (
            <span className="activity-failed">{failed} failed</span>
          )}
        </button>
      )}
      {expanded && earlier.length > 0 && (
        <div className="activity-log" role="region" aria-label="Earlier steps">
          {earlier.map((tool) => (
            <ToolRow key={tool.key} tool={tool} live={live} />
          ))}
        </div>
      )}
      {tools.slice(-3).map((tool) => (
        <ToolRow key={tool.key} tool={tool} live={live} />
      ))}
      {live && !streaming && (
        <div className="activity-status">
          {notice ? (
            <span className="activity-phrase" title={notice}>
              {notice}
            </span>
          ) : (
            <LiveLabel activity={phase(current?.name)} />
          )}
        </div>
      )}
    </div>
  );
}

function ToolRow({ tool, live }: { tool: ToolItem; live: boolean }) {
  const [action, fallback] = Object.hasOwn(actions, tool.name)
    ? actions[tool.name]!
    : ["Using", "tool"];
  const status = tool.error
    ? "Failed"
    : tool.done
      ? "Completed"
      : live
        ? "Running"
        : "Interrupted";
  return (
    <details className="tool">
      <summary>
        <Icon name="chevron" size={14} />
        <span
          className={"status-dot " + status.toLowerCase()}
          title={status}
          role="img"
          aria-label={status}
        />
        <span className="tool-action">{action}</span>
        <span className="tool-target" title={tool.target}>
          {tool.target || fallback}
        </span>
      </summary>
      <pre>
        {tool.text ||
          (tool.done
            ? "No output recorded."
            : live
              ? "No output yet."
              : "Interrupted.")}
      </pre>
    </details>
  );
}
