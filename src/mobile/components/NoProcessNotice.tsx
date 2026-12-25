import type { AgentNode, Provider } from "../api";
import { isStartingStatus } from "../../lib/status";
import { canRestartNode, canResumeNode, noProcessText } from "../nodeControls";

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
  return (
    <>
      <div data-testid="no-process-notice" className={`banner ${isStartingStatus(node.status) ? "neutral" : "warn"}`}>
        <span role="status" style={{ flex: 1 }}>
          {noProcessText(node, providers)}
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
