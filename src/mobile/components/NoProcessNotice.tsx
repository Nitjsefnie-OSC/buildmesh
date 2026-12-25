import type { AgentNode, Provider } from "../api";
import { isStartingStatus } from "../../lib/status";
import { canRestartNode, canResumeNode } from "../nodeControls";

export function NoProcessNotice({
  node,
  providers,
  busy,
  error,
  onStart,
}: {
  node: AgentNode;
  providers?: Provider[];
  busy: boolean;
  error: string;
  onStart: () => void;
}) {
  const control = canResumeNode(node, providers)
    ? "Resume agent"
    : canRestartNode(node, providers)
      ? "Restart agent"
      : undefined;
  const text = isStartingStatus(node.status)
    ? "This agent's process is not running yet."
    : `This agent's process is not running.${providers && !control ? " Start it on the desktop." : ""}`;
  return (
    <>
      <div data-testid="no-process-notice" className="banner warn">
        <span role="status" style={{ flex: 1 }}>
          {text}
        </span>
        {control && (
          <button type="button" className="chip-btn" disabled={busy} onClick={onStart}>
            {control}
          </button>
        )}
      </div>
      {error && (
        <div role="alert" className="banner error">
          {error}
        </div>
      )}
    </>
  );
}
