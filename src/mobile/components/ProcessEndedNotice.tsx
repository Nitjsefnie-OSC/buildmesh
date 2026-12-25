import type { AgentNode, Provider } from "../api";
import { canRestartNode, canResumeNode } from "../nodeControls";

export function ProcessEndedNotice({
  node,
  providers,
  starting,
  error,
  onStart,
}: {
  node: AgentNode;
  providers?: Provider[];
  starting: boolean;
  error: string;
  onStart: () => void;
}) {
  const control = canResumeNode(node, providers)
    ? "Resume agent"
    : canRestartNode(node, providers)
      ? "Restart agent"
      : undefined;
  return (
    <>
      <div data-testid="process-ended-notice" className="banner warn">
        <span role="status" style={{ flex: 1 }}>
          This agent's process is not running.
          {providers && !control && " Start it on the desktop."}
        </span>
        {control && (
          <button type="button" className="chip-btn" disabled={starting} onClick={onStart}>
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
