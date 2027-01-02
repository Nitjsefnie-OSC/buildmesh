import { reviewBlocked } from '../lib/diffComments';
import { formatError } from '../lib/errorUtils';
import { toastSubmittedPrompt } from '../lib/promptReceipt';
import { sendDiffReview } from '../lib/tauri/git';
import { useAgentNodeStore } from '../stores/agentNodeStore';
import { useDiffCommentStore } from '../stores/diffCommentStore';
import { useToastStore } from '../stores/toastStore';
import { invalidateDiffComments } from './useDiffComments';

export async function sendReview(nodeId: number, rootPath: string, ids: number[]): Promise<string | null> {
  const note = useDiffCommentStore.getState().notes[nodeId] ?? '';
  try {
    const outcome = await sendDiffReview(nodeId, note, ids);
    if (outcome.disposition !== 'accepted') return 'The agent did not accept the review. Check that it is running.';
    if (!outcome.activity.submitted) {
      return "The review is in the agent's input box but was not submitted. Check the agent's terminal.";
    }
    const { notes, setNote } = useDiffCommentStore.getState();
    if (notes[nodeId] === note) setNote(nodeId, null);
    toastSubmittedPrompt('Review', 'Sent the review to the agent.', outcome);
    return null;
  } catch (e) {
    return formatError(e);
  } finally {
    invalidateDiffComments(nodeId, rootPath);
  }
}

let stopWatching: (() => void) | null = null;

function sendWaitingReviews(): void {
  const { nodesById } = useAgentNodeStore.getState();
  for (const [key, { rootPath, ids }] of Object.entries(useDiffCommentStore.getState().waiting)) {
    const nodeId = Number(key);
    const node = nodesById[nodeId];
    if (node !== undefined && reviewBlocked(node) !== null) continue;
    useDiffCommentStore.getState().setWaiting(nodeId, null);
    if (node === undefined) continue;
    void sendReview(nodeId, rootPath, ids).then((refusal) => {
      if (refusal !== null) {
        useToastStore.getState().addToast('Review', `The review for ${node.name} was not sent: ${refusal}`, 'error');
      }
    });
  }
  if (Object.keys(useDiffCommentStore.getState().waiting).length === 0) {
    stopWatching?.();
    stopWatching = null;
  }
}

export function sendReviewWhenReady(nodeId: number, rootPath: string, ids: number[]): void {
  useDiffCommentStore.getState().setWaiting(nodeId, { rootPath, ids });
  stopWatching ??= useAgentNodeStore.subscribe(sendWaitingReviews);
  sendWaitingReviews();
}
