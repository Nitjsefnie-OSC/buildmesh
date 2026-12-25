import type { AgentNode, Provider } from "./api";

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

export function isStarting(node: Pick<AgentNode, "status">): boolean {
  return node.status === "pending" || node.status === "spawning";
}

export function terminalHasNoProcess(node: ProcessState): boolean {
  const stopped = node.status === "suspended" || node.status === "error" || node.status === "lost";
  return processHasEnded(node) || ((stopped || isStarting(node)) && node.process_running === false);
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
