import type { AgentNode, Provider } from "./api";
import type { LifecycleChangedPayload } from "../types/generated/LifecycleChangedPayload";
import { isStartingStatus, lifecycleNodePatch } from "../lib/status";

export function providerForNode(
  node: Pick<AgentNode, "provider" | "launch_configuration">,
  providers: readonly Provider[] | undefined,
): Provider | undefined {
  const ids = [
    node.provider,
    node.launch_configuration?.spawn_option_id,
    node.launch_configuration?.id,
    node.launch_configuration?.resolved?.harness.id,
    node.launch_configuration?.resolved?.harness.harness,
  ].filter((id): id is string => Boolean(id));
  for (const id of ids) {
    const exact = providers?.find((provider) => provider.id === id);
    if (exact) return exact;
  }
  for (const id of ids) {
    const harness = providers?.find(
      (provider) => provider.harness_id === id && !provider.configuration,
    );
    if (harness) return harness;
  }
  return undefined;
}

export function supportsResumeForNode(
  node: Pick<AgentNode, "provider" | "launch_configuration">,
  providers: readonly Provider[] | undefined,
): boolean {
  return providerForNode(node, providers)?.capabilities?.supports_resume === true;
}

type ProcessState = Pick<AgentNode, "status" | "lifecycle" | "process_running">;

export function processHasEnded(node: ProcessState): boolean {
  const reportedEnd =
    node.lifecycle?.status === "idle" &&
    (node.lifecycle.kind === "session_exited" || node.lifecycle.kind === "process_idle");
  return node.status === "idle" && (node.process_running === false || reportedEnd);
}

export function terminalHasNoProcess(node: ProcessState): boolean {
  return node.process_running === false || processHasEnded(node);
}

export function withLifecycleEvent(node: AgentNode, event: LifecycleChangedPayload): AgentNode {
  const next = { ...node, ...lifecycleNodePatch(event) };
  const saysItWorks =
    event.kind !== "signal_unavailable" &&
    (event.status === "running" || event.status === "ready" || event.status === "awaiting_input");
  return saysItWorks && !node.process_running ? { ...next, process_running: undefined } : next;
}

export function noProcessText(node: AgentNode, providers: readonly Provider[] | undefined): string {
  if (isStartingStatus(node.status)) return "This agent's process is not running yet.";
  const desktopOffersStart =
    node.status === "idle" || node.status === "suspended" || node.status === "error" || node.status === "lost";
  const offersControl = canResumeNode(node, providers) || canRestartNode(node, providers);
  const text = "This agent's process is not running.";
  return providers && desktopOffersStart && !offersControl ? `${text} Start it on the desktop.` : text;
}

export function acceptsReply(node: ProcessState): boolean {
  return (
    (node.status === "ready" || node.status === "idle" || node.status === "awaiting_input") &&
    !processHasEnded(node)
  );
}

function hasCapturedSession(node: Pick<AgentNode, "cli_session_id">): boolean {
  return Boolean(node.cli_session_id?.trim());
}

export function canRestartNode(
  node: Pick<AgentNode, "provider" | "launch_configuration" | "status" | "cli_session_id">,
  providers: readonly Provider[] | undefined,
): boolean {
  return (
    (node.status === "error" || (node.status === "idle" && !hasCapturedSession(node))) &&
    supportsResumeForNode(node, providers)
  );
}

export function canResumeNode(
  node: Pick<AgentNode, "provider" | "launch_configuration" | "status" | "cli_session_id">,
  providers: readonly Provider[] | undefined,
): boolean {
  return (
    (node.status === "suspended" || node.status === "idle") &&
    hasCapturedSession(node) &&
    supportsResumeForNode(node, providers)
  );
}

export function endedReplyText(
  node: Pick<AgentNode, "provider" | "launch_configuration" | "status" | "cli_session_id">,
  providers: readonly Provider[] | undefined,
): string {
  if (canResumeNode(node, providers)) return "Resume the agent to reply";
  if (canRestartNode(node, providers)) return "Restart the agent to reply";
  return "Start it on the desktop";
}
