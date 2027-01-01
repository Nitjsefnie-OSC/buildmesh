import { CheckAgain } from '../Providers/CheckAgain';
import { SafeLink } from '../shared/SafeLink';
import { writeTextToClipboard } from '../../lib/clipboard';
import { isWindows } from '../../lib/platform';
import { addToast } from '../../stores/toastStore';

interface AgentCli {
  name: string;
  page: string;
  unix: string;
  windows: string;
  run: string;
  signIn: string;
}

const AGENT_CLIS: AgentCli[] = [
  {
    name: 'Claude Code', page: 'https://code.claude.com/docs/en/setup',
    unix: 'curl -fsSL https://claude.ai/install.sh | bash',
    windows: 'irm https://claude.ai/install.ps1 | iex',
    run: 'claude', signIn: 'and sign in',
  },
  {
    name: 'Codex', page: 'https://learn.chatgpt.com/docs/codex/cli',
    unix: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh',
    windows: 'powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"',
    run: 'codex', signIn: 'and sign in',
  },
  {
    name: 'Antigravity', page: 'https://antigravity.google/docs/getting-started/?tab=cli',
    unix: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    windows: 'irm https://antigravity.google/cli/install.ps1 | iex',
    run: 'agy', signIn: 'and sign in',
  },
  {
    name: 'OpenCode', page: 'https://opencode.ai/docs/',
    unix: 'curl -fsSL https://opencode.ai/v2/install | bash',
    windows: 'winget install --id Anomaly.OpenCode --exact',
    run: 'opencode', signIn: 'and connect a provider with /connect',
  },
];

async function copyCommand(name: string, command: string) {
  const copied = await writeTextToClipboard(command);
  if (copied) addToast('Agent setup', `Copied the ${name} install command.`, 'success');
  else addToast('Agent setup', `Couldn't copy the ${name} install command: the clipboard is not available here.`, 'error');
}

export function AgentInstallHelp({ checkClassName }: { checkClassName: string }) {
  return (
    <div data-testid="canvas-empty-install-help">
      <p className="mb-3 text-meta text-text-secondary">
        No agent CLI was found. Install one in {isWindows ? 'PowerShell' : 'a terminal'}, sign in, then check again.
      </p>
      <ul className="mb-4 space-y-3 text-left text-micro text-text-secondary">
        {AGENT_CLIS.map(cli => {
          const command = isWindows ? cli.windows : cli.unix;
          return (
            <li key={cli.name} className="rounded-md border border-border-subtle px-3 py-2">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-label font-medium text-text-primary">{cli.name}</h3>
                <SafeLink url={cli.page} external className="hover:text-text-primary hover:underline" ariaLabel={`${cli.name} install page`}>
                  Install page
                </SafeLink>
              </div>
              <div className="mt-1 flex items-center gap-2">
                <code className="min-w-0 flex-1 font-mono wrap-anywhere">{command}</code>
                <button
                  type="button"
                  aria-label={`Copy the ${cli.name} install command`}
                  onClick={() => void copyCommand(cli.name, command)}
                  className="min-h-[24px] shrink-0 rounded-md px-2 text-micro text-text-secondary transition-colors hover:bg-bg-card-hover hover:text-text-primary"
                >
                  Copy
                </button>
              </div>
              <p className="mt-1">Then run <code className="font-mono">{cli.run}</code> {cli.signIn}.</p>
            </li>
          );
        })}
      </ul>
      <CheckAgain className={checkClassName} />
    </div>
  );
}
