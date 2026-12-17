import { useState, useEffect, useEffectEvent } from "react";
import { SparkleIcon } from "@phosphor-icons/react/Sparkle";
import { MagnifyingGlassIcon } from "@phosphor-icons/react/MagnifyingGlass";
import { PencilSimpleIcon } from "@phosphor-icons/react/PencilSimple";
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
const labels = {
  exploring: "Reading & searching",
  building: "Editing",
  checking: "Browser",
  shell: "Terminal",
  thinking: "Other tools",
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
  const groups = new Map<Phase, ToolItem[]>();
  let current: ToolItem | undefined;
  for (const tool of tools) {
    const category = phase(tool.name);
    const group = groups.get(category);
    if (group) group.push(tool);
    else groups.set(category, [tool]);
    if (!tool.done) current = tool;
  }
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
      {Array.from(groups, ([category, entries]) => (
        <ActivityGroup
          key={category}
          category={category}
          tools={entries}
          live={live}
        />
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

function ActivityGroup({
  category,
  tools,
  live,
}: {
  category: Phase;
  tools: ToolItem[];
  live: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const failed = tools.filter((t) => t.error).length;
  const pending = tools.filter((t) => !t.done).length;
  const Glyph = category === "building" ? PencilSimpleIcon : phaseIcons[category];
  return (
    <div className="activity-group">
      <button
        className="activity-toggle"
        data-active={live && pending > 0}
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <Glyph size={15} aria-hidden="true" />
        <span>{labels[category]}</span>
        <span className="activity-count">
          {tools.length} {tools.length === 1 ? "step" : "steps"}
        </span>
        {!!failed && <span className="activity-failed">{failed} failed</span>}
        {!live && !!pending && <span>{pending} interrupted</span>}
        <Icon name={expanded ? "chevron-down" : "chevron"} size={13} />
      </button>
      {expanded && (
        <div
          className="activity-log"
          role="region"
          aria-label={labels[category] + " history"}
        >
          {tools.map((tool) => (
            <details className="tool" key={tool.key}>
              <summary>
                <span
                  className={
                    "status-dot " +
                    (tool.error
                      ? "failed"
                      : tool.done
                        ? "completed"
                        : live
                          ? "running"
                          : "")
                  }
                />
                <code>{tool.name}</code>
                <span className="muted small">
                  {tool.error
                    ? "Failed"
                    : tool.done
                      ? "Finished"
                      : live
                        ? "Running"
                        : "Interrupted"}
                </span>
              </summary>
              <pre>
                {tool.text ||
                  (tool.done ? "No output recorded." : "No output yet.")}
              </pre>
            </details>
          ))}
        </div>
      )}
    </div>
  );
}
