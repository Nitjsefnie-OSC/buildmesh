import { deriveVisibleNodes } from '../components/AgentNodeView/gridFilterSort';
import { readScope, selectedActivityMember } from '../hooks/useScope';
import { useAgentNodeStore } from '../stores/agentNodeStore';
import { useNodeActivityStore } from '../stores/nodeActivityStore';
import { useUIStore } from '../stores/uiStore';
import type { AgentNode } from '../types/generated/AgentNode';
import { activityMemberIds, activityRootId, indexAgentNodes } from './nodeActivities';
import { resolveSingleNode } from './viewModes';

export function neighbourId(order: readonly number[], id: number, selectable: ReadonlySet<number>): number | null {
  const index = order.indexOf(id);
  if (index === -1) return null;
  return [...order.slice(index + 1), ...order.slice(0, index).reverse()].find(other => selectable.has(other)) ?? null;
}

export function nodeSelectedAfterClose(closedId: number): number | null {
  const { getAgentNodes, circuitOwnerships } = useAgentNodeStore.getState();
  const { groups, selections } = useNodeActivityStore.getState();
  const ui = useUIStore.getState();
  const scope = readScope();
  const nodes = getAgentNodes();
  const remaining = nodes.filter(node => node.id !== closedId && node.status !== 'archived');
  const cardOf = (id: number, from: readonly AgentNode[]) => activityRootId(id, indexAgentNodes(from), circuitOwnerships, groups);
  const cardsOf = (from: readonly AgentNode[]) => deriveVisibleNodes(
    { ...scope, viewMode: scope.gridMode, visibleNodes: scope.visibleNodes.filter(node => from.includes(node)) },
    from, ui, circuitOwnerships, groups,
  ).map(card => card.id);

  const closedCard = cardOf(closedId, nodes);
  const cards = cardsOf(nodes);
  const cardsLeft = cardsOf(remaining);
  const tabs = activityMemberIds(nodes, circuitOwnerships, groups)[closedCard] ?? [];
  const tabsLeft = activityMemberIds(remaining, circuitOwnerships, groups);

  const tabsShown = scope.viewMode === 'single' ? tabs : cardsLeft.flatMap(card => tabsLeft[card] ?? []);
  const tab = neighbourId(tabs, closedId, new Set(tabsShown));
  if (tab !== null) return tab;

  let card = neighbourId(cards, closedCard, new Set(cardsLeft));
  if (card === null && scope.viewMode === 'single') {
    const shown = resolveSingleNode(remaining, null, scope.gridMode, scope.selectedMeshId, ui);
    card = shown && cardOf(shown.id, remaining);
  }
  if (card === null) return null;
  const members = (tabsLeft[card] ?? []).map(id => ({ id }));
  return selectedActivityMember(members, null, selections[card]?.nodeId, card);
}

export function closeMayMoveFocus(closedId: number): boolean {
  if (document.querySelector('[aria-modal="true"]')) return false;
  const focused = document.activeElement;
  if (focused === null || focused === document.body) return true;
  const card = focused.closest('[data-node-card-id]');
  return card?.querySelector(`[data-node-id="${closedId}"]`) != null
    || focused.closest(`[data-session-id="${closedId}"]`) !== null;
}
