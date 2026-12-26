import { PROBE_TAB_DEFINITIONS } from '../../lib/probeContext';
import { useProbeResource, type ProbeLoadContext } from '../../lib/probeResource';

import { useEffect, useState, useCallback } from 'react';
import { deleteMeshWithCleanup } from '../../lib/meshLifecycle';
import { formatError } from '../../lib/errorUtils';
import { addToast } from '../../stores/toastStore';
import { useMeshStore } from '../../stores/meshStore';
import { useAgentNodeStore } from '../../stores/agentNodeStore';
import { useUIStore, type ProjectSettingsView } from '../../stores/uiStore';
import { useMeshSettingsStore, meshSettingsReady } from '../../stores/meshSettingsStore';
import { useProbeContext } from '../../hooks/useProbeContext';
import { usePoolChanged } from '../../hooks/usePoolChanged';
import { useProviderList } from '../../hooks/useProviderList';
import {
  concernsMesh,
  subscribeWorktreeDirectoryChanges,
} from '../../lib/streams/worktreeDirectoryStream';
import { temporaryMeshDeleteMessage } from '../../lib/temporaryMesh';
import { ConfirmDialog } from '../ConfirmDialog/ConfirmDialog';
import { SaveIndicator } from '../shared/SaveIndicator';
import { SpawnOptionPicker, useSpawnOptionLabel } from '../Providers/SpawnOptionPicker';
import { blocksReviewCircuit } from '../Circuits/harnessReviewEligibility';
import {
  getAppPreferences,
  sandboxDevModeEnabled,
} from '../../lib/tauri';
import { ErrorState, LoadingState } from '../shared/Spinner';
import { ProbeViewTabs, ProbeViewTabPanel } from './ProbeChoiceStrip';
import { ProbeScopeNote, ProbeSection } from './ProbeSection';
import { Field } from './Field';
import { WorktreeStrategySection } from './WorktreeStrategySection';
import { ProjectSettingsCommandsSection } from './ProjectSettingsCommandsSection';
import { ProjectSettingsWorktreeEnvironmentSection } from './ProjectSettingsWorktreeEnvironmentSection';
import { MeshSetupSection } from './MeshSetupSection';

export async function loadProjectSettings({ meshId, meshPath, fallbackName }: ProbeLoadContext) {
  if (meshId !== null && meshPath) {
    await useMeshSettingsStore.getState().load({ meshId, meshPath, fallbackName });
  }
  return null;
}

export type { ProjectSettingsView };

export const PROJECT_SETTINGS_VIEWS: readonly {
  id: ProjectSettingsView;
  label: string;
}[] = [
  { id: 'general', label: 'General' },
  { id: 'agents', label: 'Agents' },
  { id: 'commands', label: 'Commands' },
  { id: 'worktrees', label: 'Worktrees' },
];

export function ProjectSettingsTab() {
  const { activeMeshId, activeMeshPath } = useProbeContext();
  const mesh = useMeshStore((s) =>
    activeMeshId !== null ? s.meshesById.get(activeMeshId) : undefined
  );
  // legacy `closePropertiesPanel()` behaviour.
  const deleteMesh = deleteMeshWithCleanup;
  const toggleProbe = useUIStore((s) => s.toggleProbe);

  // ── The editing session (issue #2242) ──────────────────────────────────
  const form = useMeshSettingsStore((s) => s.form);
  const loading = useMeshSettingsStore((s) => s.loading);
  const settingsReady = useMeshSettingsStore(s => meshSettingsReady(s, activeMeshId));
  const loadError = useMeshSettingsStore((s) => s.loadError);
  const status = useMeshSettingsStore((s) => s.status);
  const statusError = useMeshSettingsStore((s) => s.statusError);
  const editForm = useMeshSettingsStore((s) => s.editForm);
  const save = useMeshSettingsStore((s) => s.save);
  const resetSaveStatus = useMeshSettingsStore((s) => s.resetSaveStatus);
  const refreshWorktreeDirectory = useMeshSettingsStore((s) => s.refreshWorktreeDirectory);
  const refreshPoolCountFor = useMeshSettingsStore((s) => s.refreshPoolCount);

  // Whether the experimental agent sandbox is available in this process
  // (issue #2034). The backend ignores `meshes.sandbox` entirely unless
  // BUILDMESH_SANDBOX=1, so shipping builds must not offer the toggle at all —
  // a control that appears to work while the spawn path discards it is worse
  // than no control. Defaults to false so the toggle never flashes in.
  const [sandboxDevMode, setSandboxDevMode] = useState(false);
  const providers = useProviderList();
  // App-wide default provider id (from preferences.json). Drives the
  // `<Default> ({X})` label on the dropdown's first option so Adam can
  // see at a glance whether `<Default>` would route through Claude Code
  // or a proxied provider. Initial state mirrors the post-#538
  // `resolve_default_provider` fallback (`"claude"`) so the first render
  // doesn't flash a stale `"anthropic"` label before the async fetch
  // resolves.
  const [appWideDefault, setAppWideDefault] = useState<string>('claude');
  const [appWideReviewer, setAppWideReviewer] = useState<string | null>(null);
  const resource = useProbeResource(PROBE_TAB_DEFINITIONS.properties.load, {
    meshId: activeMeshId, meshPath: activeMeshPath, fallbackName: mesh?.name,
  }, `${activeMeshId}:${activeMeshPath}`);
  // Delete-Mesh confirm dialog. The trigger lives in the danger zone; the
  // dialog uses the shared `<ConfirmDialog>` shape.
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // Fetch the app-wide default provider id once. The label is purely
  // informational (it tells Adam what `<Default>` would route to), so
  // a single fetch on mount is enough — `setAppDefaultProvider` is a
  // rare action that lives in Settings, and the user re-opens the
  // tab to see its effect.
  useEffect(() => {
    getAppPreferences()
      .then((prefs) => {
        // Empty string is "no override" per the backend's
        // `preferences::default_provider` filter — fall through to the
        // post-#538 `claude` fallback so the label matches what
        // `+`-click would actually spawn.
        const value = prefs.default_provider?.trim();
        setAppWideDefault(value && value.length > 0 ? value : 'claude');
        const reviewer = prefs.reviewer_provider?.trim();
        setAppWideReviewer(reviewer && reviewer.length > 0 ? reviewer : null);
      })
      .catch(() => {
        // Swallow — the initial 'claude' default is a sensible fallback;
        // the spawn path resolves it the same way.
      });
  }, []);

  // Sandbox availability is a property of the running process, not of the
  // selected Mesh, so it is read once on mount rather than inside the
  // per-mesh load. A failed read leaves the toggle hidden: the backend
  // would ignore `meshes.sandbox` in that state anyway, so showing the control
  // would advertise a setting that does nothing.
  useEffect(() => {
    let cancelled = false;
    sandboxDevModeEnabled()
      .then((enabled) => { if (!cancelled) setSandboxDevMode(enabled === true); })
      .catch(() => { if (!cancelled) setSandboxDevMode(false); });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => { setShowDeleteConfirm(false); }, [activeMeshId]);

  // Re-resolve when the directory config changes outside this destination
  // (e.g. the app-wide default edited in Settings while the probe is
  // open). Skips events for other meshes; `null` (app default moved)
  // refreshes any mesh. The store owns the reads and drops a response that
  // lands after the user has switched meshes.
  //
  // `worktree-directory-changed` has exactly one subscriber in the app
  // (issue #2531) — the owner module
  // `lib/streams/worktreeDirectoryStream`, which owns the "is this about
  // MY mesh?" rule.
  useEffect(() => {
    if (activeMeshId === null) return;
    let cancelled = false;
    const release = subscribeWorktreeDirectoryChanges((change) => {
      if (!concernsMesh(change, activeMeshId)) return;
      if (cancelled) return;
      void refreshWorktreeDirectory();
    });
    return () => {
      cancelled = true;
      release();
    };
  }, [activeMeshId, refreshWorktreeDirectory]);

  const refreshPoolCount = useCallback(() => {
    refreshPoolCountFor(activeMeshId);
  }, [activeMeshId, refreshPoolCountFor]);

  useEffect(() => { refreshPoolCount(); }, [refreshPoolCount]);

  const handlePoolChanged = useCallback((changedMeshId: number) => {
    if (changedMeshId === activeMeshId) refreshPoolCount();
  }, [activeMeshId, refreshPoolCount]);
  usePoolChanged(handlePoolChanged);

  // Delete Mesh. The store swallows IPC errors into `state.error` (mirrors
  // the legacy try/catch and matches the rest of the meshStore surface), so
  // a try/catch around `deleteMesh` was unreachable. Issue #1247 made
  // `deleteMesh` return a boolean so callers can gate their follow-up on
  // the real outcome: on failure the mesh survives and the user stays in
  // the same destination to retry; on success `setShowDeleteConfirm(false)`
  // unmounts the confirm dialog first so it disappears before
  // `toggleProbe()` flips the probe off (avoids a brief double-overlay
  // flash).
  const handleDelete = async () => {
    if (activeMeshId === null || deleting) return;
    setDeleting(true);
    try {
      await deleteMesh(activeMeshId);
    } catch (e) {
      addToast('Delete Mesh', formatError(e), 'error');
      return;
    } finally {
      setDeleting(false);
    }
    setShowDeleteConfirm(false);
    toggleProbe();
  };

  // Agent Node count for the Delete Mesh confirmation (issue #1460 AC4). The
  // danger zone says the consequence before the user commits, and "its 3
  // agent nodes" is a scope statement while "its agent nodes" is a vague one —
  // the user cannot tell a two-node project from a thirty-node one. The
  // normalized store (#1384) keeps `nodeIds` as the canonical
  // `(mesh_id, position)` order, so count through it rather than
  // `Object.values(nodesById)`. Returns a primitive, so this re-renders only
  // when the count itself changes.
  const agentNodeCount = useAgentNodeStore((s) => {
    if (activeMeshId === null) return 0;
    let count = 0;
    for (const id of s.nodeIds) {
      const node = s.nodesById[id];
      if (node?.mesh_id === activeMeshId) count += 1;
    }
    return count;
  });

  // Human label for the app-wide default the `<Default>` inherit row would
  // route to (falls back to the raw id when the row isn't resolvable, e.g. a
  // Launch Configuration whose harness is hidden on this host).
  const appWideDefaultLabel = useSpawnOptionLabel(providers, appWideDefault) ?? appWideDefault;
  const reviewerInheritId = appWideReviewer ?? (form.defaultProvider.trim() || appWideDefault);
  const reviewerInheritLabel = useSpawnOptionLabel(providers, reviewerInheritId) ?? reviewerInheritId;

  const pendingProjectSettingsView = useUIStore((s) => s.pendingProjectSettingsView);
  const consumeProjectSettingsView = useUIStore((s) => s.consumeProjectSettingsView);
  const [view, setView] = useState<ProjectSettingsView>(() => pendingProjectSettingsView ?? 'general');

  useEffect(() => {
    if (pendingProjectSettingsView === null) return;
    setView(pendingProjectSettingsView);
    consumeProjectSettingsView();
  }, [pendingProjectSettingsView, consumeProjectSettingsView]);

  // Without a focused mesh there is nothing to edit. The probe shell
  // already renders a friendlier "no project" empty state, so this is
  // belt-and-braces in case the tab is ever mounted standalone.
  if (activeMeshId === null || !mesh || !activeMeshPath) return null;

  return (
    <div className="flex flex-col h-full min-h-0 min-w-0" data-testid="project-settings-tab">
      <div className="px-3 py-2 border-b border-border-subtle shrink-0">
        <ProbeViewTabs id="project-settings" label="Project settings sections"
          items={PROJECT_SETTINGS_VIEWS} value={view} onChange={setView} />
      </div>

      {/* Issue #729 — global SaveIndicator at the top of the destination.
          Renders the session's `status`: "Saving…" mid-write, "Saved"
          after a successful write (auto-clearing), or "Save failed:
          <message>" when the IPC rejects. The banner sits above the
          sections so a failed write is visible without scrolling; empty /
          idle state is suppressed so the UI stays quiet when nothing is
          happening. Lifted to a shared primitive (issue #813) so
          `ScratchpadTab` adopts the same vocabulary without
          re-implementing both the state machine and the visual. */}
      <div className={status === 'idle' ? 'sr-only' : 'shrink-0 px-3 py-1 border-b border-border-subtle'}>
        <SaveIndicator
          status={status}
          error={statusError}
          onDismiss={resetSaveStatus}
        />
      </div>

      <ProbeViewTabPanel
        id="project-settings"
        activeTab={view}
        padding="p-3"
        className="space-y-4"
        data-testid="project-settings-body"
      >
        {view === 'general' && <MeshSetupSection mesh={mesh} providers={providers} />}
        {loadError !== null ? (
          <div>
            <ErrorState title="Couldn't load project settings" detail={loadError} />
            <button type="button" className="text-micro text-text-secondary hover:text-text-primary"
              onClick={() => void resource.reload()}>Retry</button>
          </div>
        ) : loading || !settingsReady ? (
          <LoadingState />
        ) : (
          <>
            {view === 'general' && (
              <>
                <ProbeSection
                  title="General"
                  testId="project-settings-general"
                  description="How this project is named and where it lives."
                >
                  <Field label="Name" htmlFor="mesh-prop-name">
                    <input
                      id="mesh-prop-name"
                      type="text"
                      value={form.name}
                      onChange={(e) => editForm({ name: e.target.value })}
                      onBlur={(e) => void save('name', e.target.value)}
                      className="w-full bg-bg-overlay border border-border-subtle rounded-md px-2 py-1.5 text-meta text-text-primary focus:outline-none focus:border-accent-cyan"
                    />
                  </Field>

                  <Field label="Directory" htmlFor="mesh-prop-dir">
                    <input
                      id="mesh-prop-dir"
                      type="text"
                      value={activeMeshPath}
                      readOnly
                      className="w-full bg-bg-surface border border-border-subtle rounded-md px-2 py-1.5 text-micro text-text-secondary font-mono"
                    />
                  </Field>
                  {/* Issue #1460 — path semantics are stated, not inferred. The
                Directory field is the project ROOT; a focused agent's
                worktree is a different path, and every setting on this
                destination applies to the root. */}
                  <ProbeScopeNote>
                    This is the project root, not the focused agent&apos;s worktree.
                  </ProbeScopeNote>
                </ProbeSection>

                {/* Danger zone — Delete Mesh. Issue #1460 requires the destructive
              action to be a *labelled* zone that states its impact AND its
              recovery story before the confirmation; the old inline red
              button at the foot of an undifferentiated form stated neither,
              which is precisely the "unclear risk level" the issue set out
              to fix. The `ConfirmDialog` is the shared pattern, so the
              confirmation states the scope a second time at the point of
              commitment. */}
                <ProbeSection
                  title="Danger zone"
                  tone="danger"
                  testId="project-settings-danger-zone"
                  description={mesh?.temporary
                    ? 'This is a temporary mesh. Deleting it stops its agents and deletes its folder.'
                    : 'Deleting the project stops its agents and forgets it. Files already on disk are left alone, and the directory can be re-added as a new project.'}
                >
                  <button
                    type="button"
                    onClick={() => setShowDeleteConfirm(true)}
                    data-testid="delete-mesh"
                    className="w-full bg-status-error/10 hover:bg-status-error/20 text-status-error text-micro font-medium py-2 rounded-md transition-colors"
                  >
                    Delete Mesh
                  </button>
                </ProbeSection>
              </>
            )}

            {view === 'agents' && (
              <>
                <ProbeSection
                  title="Agent runtime"
                  testId="project-settings-runtime"
                  description="Defaults applied when a new agent starts in this project."
                >
                  <Field label="Default provider" htmlFor="mesh-prop-provider">
                    {/* ADR-0016 — reuse the exact Spawn Menu so this picker's
                  options match every other spawn surface: native harness
                  parents with a `›` configuration submenu. Selecting a saved
                  Launch Configuration stores its id; the backend resolver
                  (`launch_configurations::resolve`) treats a configuration id
                  as a valid `default_provider` selection. */}
                    <SpawnOptionPicker
                      id="mesh-prop-provider"
                      ariaLabel="Default provider"
                      providers={providers}
                      value={form.defaultProvider || null}
                      unsetLabel={`<Default> (${appWideDefaultLabel})`}
                      unsetValue=""
                      onSelect={(next) => void save('defaultProvider', next ?? '')}
                    />
                  </Field>

                  <Field label="Reviewer provider" htmlFor="mesh-prop-reviewer-provider">
                    <SpawnOptionPicker
                      id="mesh-prop-reviewer-provider"
                      ariaLabel="Reviewer provider"
                      providers={providers}
                      value={form.reviewerProvider || null}
                      unsetLabel={`<Default> (${reviewerInheritLabel})`}
                      unsetValue=""
                      onSelect={(next) => void save('reviewerProvider', next ?? '')}
                      filter={(option) => option.harness_id !== 'terminal'}
                      decorate={(option) =>
                        blocksReviewCircuit(option.harness_id)
                          ? { ...option, unavailable_reason: 'no review support' }
                          : option
                      }
                    />
                    <p className="mt-1 text-micro text-text-muted">
                      Reviewed-agent default for review circuits and the Pull Requests probe in this project. Leave unset to inherit the application Reviewer provider. Without one, the Pull Requests probe falls back to this project&apos;s default provider chain, while review circuits use the reviewed agent&apos;s provider.
                    </p>
                  </Field>

                  {/* Sandbox toggle (#528 Windows restricted token / #497 macOS
                Seatbelt). Experimental and developer-gated (issue #2034):
                rendered only when the backend reports BUILDMESH_SANDBOX=1, so
                a release never presents it. The help text states the real
                per-platform behaviour rather than promising worktree
                confinement everywhere — Windows denies no filesystem access
                (#542), Linux has no backend (#828), and WSL is not contained.
                The write is optimistic: reverting a checkbox the user just
                clicked is more confusing than an unchanged value. */}
                  {sandboxDevMode && (
                    <div>
                      <label
                        htmlFor="mesh-prop-sandbox"
                        className="flex items-center gap-2 text-micro text-text-muted cursor-pointer"
                      >
                        <input
                          id="mesh-prop-sandbox"
                          type="checkbox"
                          checked={form.sandbox}
                          onChange={(e) => void save('sandbox', e.target.checked)}
                          className="accent-accent-cyan"
                        />
                        <span className="text-text-primary">
                          Sandbox agent processes (experimental)
                        </span>
                      </label>
                      <p className="mt-1 text-micro text-text-muted">
                        Experimental, and weaker than the label suggests. macOS
                        confines the agent to its worktree via Seatbelt; Windows
                        restricts the process but does <em>not</em> deny filesystem
                        reads or writes; Linux and WSL launches are not contained at
                        all. If the sandbox cannot be set up on macOS the spawn is
                        refused rather than run unconfined.
                      </p>
                    </div>
                  )}
                </ProbeSection>
              </>
            )}

            {view === 'commands' && <ProjectSettingsCommandsSection />}

            {/* Worktree strategy — moved here from the Worktree Manager tab
              (issue #1460). "Where do new agent worktrees get cut, and from
              which ref?" is a strategy decision, and it was previously
              reachable only by entering a maintenance surface whose other
              controls delete branches. The section reads the editing session
              itself (issue #2242), so the thirteen props it used to be handed
              are gone. */}
            {view === 'worktrees' && (
              <ProbeSection
                title="Worktree strategy"
                testId="project-settings-worktree-strategy"
                description="How new agent worktrees are created and where they start from. Repository cleanup lives in the Repository destination."
              >
                <WorktreeStrategySection />
              </ProbeSection>
            )}
            {view === 'worktrees' && activeMeshId !== null && (
              <ProjectSettingsWorktreeEnvironmentSection meshId={activeMeshId} />
            )}
          </>
        )}
      </ProbeViewTabPanel>

      {showDeleteConfirm && mesh && (
        <ConfirmDialog
          title="Delete Mesh"
          // Names the project, the exact node count, and what survives — the
          // two facts a user needs to decide (issue #1460 AC4). A zero-node
          // project reads "and its 0 agent nodes", which is still accurate and
          // avoids a branch the reader has to interpret.
          message={mesh.temporary ? temporaryMeshDeleteMessage(mesh, agentNodeCount) : `Delete "${mesh.name}" and its ${agentNodeCount} agent node${agentNodeCount === 1 ? '' : 's'}? Their sessions end and this project disappears from Buildmesh; the directory at ${mesh.path} stays on disk and can be added again as a new project. This cannot be undone.`}
          confirmLabel="Delete"
          busyLabel={deleting ? 'Deleting…' : null}
          onConfirm={handleDelete}
          onCancel={() => setShowDeleteConfirm(false)}
        />
      )}
    </div>
  );
}
