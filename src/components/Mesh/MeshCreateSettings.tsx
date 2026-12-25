import { SpawnOptionPicker } from '../Providers/SpawnOptionPicker';
import type { ProviderInfo } from '../../types/generated/ProviderInfo';
import type { MeshCreateBaseRef, MeshCreateWorktreeMode } from '../../lib/meshCreateSettings';

const SECTION_LABEL = 'text-micro uppercase tracking-wide text-text-muted mb-1.5';

export type SetupAgentOffer =
  | { kind: 'checking' }
  | { kind: 'no-agent' }
  | { kind: 'available'; agentLabel: string };

interface MeshCreateSettingsProps {
  canCutWorktrees: boolean | null;
  useWorktree: boolean;
  onUseWorktreeChange: (next: boolean) => void;
  worktreeMode: MeshCreateWorktreeMode;
  onWorktreeModeChange: (next: MeshCreateWorktreeMode) => void;
  baseRef: MeshCreateBaseRef;
  onBaseRefChange: (next: MeshCreateBaseRef) => void;
  providers: ProviderInfo[];
  defaultProvider: string;
  onDefaultProviderChange: (next: string) => void;
  appWideDefaultLabel: string;
  setupAgent: SetupAgentOffer;
  runSetupAgent: boolean;
  onRunSetupAgentChange: (next: boolean) => void;
  disabled: boolean;
}

const BASE_REF_OPTIONS: { value: MeshCreateBaseRef; label: string }[] = [
  { value: 'fresh', label: 'Fresh — new agent starts from the base branch' },
  { value: 'head', label: 'Head — new agent starts from this folder\u2019s current commit' },
];

const WORKTREE_MODE_OPTIONS: { value: MeshCreateWorktreeMode; label: string }[] = [
  { value: 'branched', label: 'Branched — a real Git branch per agent (default)' },
  { value: 'detached', label: 'Detached — detached HEAD per agent' },
];

export function MeshCreateSettings({
  canCutWorktrees,
  useWorktree,
  onUseWorktreeChange,
  worktreeMode,
  onWorktreeModeChange,
  baseRef,
  onBaseRefChange,
  providers,
  defaultProvider,
  onDefaultProviderChange,
  appWideDefaultLabel,
  setupAgent,
  runSetupAgent,
  onRunSetupAgentChange,
  disabled,
}: MeshCreateSettingsProps) {
  const worktreesAvailable = canCutWorktrees === true;
  const worktreeNote =
    canCutWorktrees === null
      ? 'Choose a folder to see whether agents can work in isolated worktrees.'
      : !canCutWorktrees
        ? 'This folder has no Git repository to cut worktrees from, so agents will work directly in it. Buildmesh also adds .claude/settings.local.json to it.'
        : useWorktree
          ? 'Each agent gets its own checkout of this repository. In the project folder, Buildmesh adds .claude/settings.local.json and, by default, a .worktrees folder for the checkouts.'
          : 'Agents work directly in the project folder. Buildmesh also adds .claude/settings.local.json to it.';

  const setupAvailable = setupAgent.kind === 'available';
  const setupNote =
    setupAgent.kind === 'available'
      ? `Starts ${setupAgent.agentLabel} as this mesh\u2019s first agent, using your normal usage. It reads the project, proposes build, run and worktree settings for you to review, and offers a pull request if other agents cannot read its CLAUDE.md or skills.`
      : setupAgent.kind === 'checking'
        ? 'Checking which agents are installed\u2026'
        : 'No agent CLI was found. Install and sign in to one, restart Buildmesh, then run the setup agent from the empty mesh or Project Settings.';

  return (
    <div className="mb-4 space-y-3" data-testid="mesh-create-settings">
      <div>
        <div className={SECTION_LABEL}>Project settings</div>
        <div className="flex items-start gap-2">
          <input
            id="mesh-create-worktrees"
            type="checkbox"
            checked={worktreesAvailable && useWorktree}
            disabled={disabled || !worktreesAvailable}
            onChange={(e) => onUseWorktreeChange(e.target.checked)}
            aria-describedby="mesh-create-worktrees-note"
            className="mt-0.5 accent-accent-cyan disabled:opacity-50"
          />
          <div className="min-w-0">
            <label
              htmlFor="mesh-create-worktrees"
              className={`text-micro ${
                worktreesAvailable ? 'text-text-primary cursor-pointer' : 'text-text-muted'
              }`}
            >
              Isolated worktrees
            </label>
            <p id="mesh-create-worktrees-note" className="text-micro text-text-secondary">
              {worktreeNote}
            </p>
          </div>
        </div>
      </div>

      {worktreesAvailable && useWorktree && (
        <details className="pl-5" data-testid="mesh-create-advanced">
          <summary className="cursor-pointer text-micro text-accent-cyan">
            Advanced worktree options
          </summary>
          <div className="mt-2 space-y-3">
            <fieldset className="border-0 p-0 m-0 space-y-1.5">
              <legend className="text-micro text-text-muted mb-1">Starting point</legend>
              {BASE_REF_OPTIONS.map((option) => (
                <label
                  key={option.value}
                  className="flex items-start gap-2 text-micro text-text-primary cursor-pointer"
                >
                  <input
                    type="radio"
                    name="mesh-create-baseref"
                    value={option.value}
                    checked={baseRef === option.value}
                    disabled={disabled}
                    onChange={() => onBaseRefChange(option.value)}
                    className="mt-0.5 accent-accent-cyan"
                  />
                  <span>{option.label}</span>
                </label>
              ))}
            </fieldset>
            {baseRef === 'head' && (
              <p className="text-micro text-text-secondary">
                Head is stored in .claude/settings.json, so Buildmesh writes that file inside this
                folder.
              </p>
            )}
            <fieldset className="border-0 p-0 m-0 space-y-1.5">
              <legend className="text-micro text-text-muted mb-1">Worktree mode</legend>
              {WORKTREE_MODE_OPTIONS.map((option) => (
                <label
                  key={option.value}
                  className="flex items-start gap-2 text-micro text-text-primary cursor-pointer"
                >
                  <input
                    type="radio"
                    name="mesh-create-mode"
                    value={option.value}
                    checked={worktreeMode === option.value}
                    disabled={disabled}
                    onChange={() => onWorktreeModeChange(option.value)}
                    className="mt-0.5 accent-accent-cyan"
                  />
                  <span>{option.label}</span>
                </label>
              ))}
            </fieldset>
          </div>
        </details>
      )}

      <div>
        <label htmlFor="mesh-create-provider" className={`block ${SECTION_LABEL}`}>
          Default provider
        </label>
        <SpawnOptionPicker
          id="mesh-create-provider"
          ariaLabel="Default provider"
          providers={providers}
          value={defaultProvider || null}
          unsetLabel={`Inherit (${appWideDefaultLabel})`}
          unsetValue=""
          onSelect={(next) => onDefaultProviderChange(next ?? '')}
          disabled={disabled}
        />
        <p className="mt-1 text-micro text-text-secondary">
          Which agent harness new agents in this mesh start with.
        </p>
      </div>

      <div className="flex items-start gap-2">
        <input
          id="mesh-create-setup-agent"
          type="checkbox"
          checked={setupAvailable && runSetupAgent}
          disabled={disabled || !setupAvailable}
          onChange={(e) => onRunSetupAgentChange(e.target.checked)}
          aria-describedby="mesh-create-setup-agent-note"
          className="mt-0.5 accent-accent-cyan disabled:opacity-50"
        />
        <div className="min-w-0">
          <label
            htmlFor="mesh-create-setup-agent"
            className={`text-micro ${
              setupAvailable ? 'text-text-primary cursor-pointer' : 'text-text-muted'
            }`}
          >
            Run the setup agent when the mesh is ready
          </label>
          <p id="mesh-create-setup-agent-note" className="text-micro text-text-secondary">
            {setupNote}
          </p>
        </div>
      </div>
    </div>
  );
}
