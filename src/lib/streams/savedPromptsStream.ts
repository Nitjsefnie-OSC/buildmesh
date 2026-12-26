import { listen } from '../tauri/eventListen';
import { createStreamSubscription } from './streamSubscription';

const SAVED_PROMPTS_CHANGED_EVENT = 'saved-prompts-changed';

const subscription = createStreamSubscription<void>('savedPromptsStream', (notify) =>
  listen<unknown>(SAVED_PROMPTS_CHANGED_EVENT, () => notify()));

export function subscribeSavedPromptsChanges(listener: () => void): () => void {
  return subscription.subscribe(listener);
}

export function __resetSavedPromptsStreamForTests(): void {
  subscription.reset();
}
