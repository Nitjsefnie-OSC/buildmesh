import { needsAgentInstall } from './groups';
import { listProviders } from './tauri/provider';

export async function isAgentInstallNeeded(providerId: string): Promise<boolean> {
  const providers = await listProviders().catch(() => null);
  return Array.isArray(providers) && needsAgentInstall(providers, providerId);
}
