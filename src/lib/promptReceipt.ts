import { addToast } from '../stores/toastStore';
import type { InputOutcome } from '../types/generated/InputOutcome';

const UNVERIFIED = 'Delivery is unverified: the agent had not reported that it was ready. Check its terminal.';

export function toastSubmittedPrompt(source: string, sent: string, outcome: InputOutcome): void {
  if (outcome.unverified) addToast(source, UNVERIFIED, 'warning');
  else addToast(source, sent, 'success');
}
