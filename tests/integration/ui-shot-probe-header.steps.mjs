import { expect } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { MESH_NAME, NODE_NAMES } from './ui-shot-probe-header.fixtures.mjs';

// Run with ui-shot --mock --serve --fixtures tests/integration/ui-shot-probe-header.fixtures.mjs
// --steps tests/integration/ui-shot-probe-header.steps.mjs --out .tmp/probe-header.png
export default async function ({ page }) {
  await page.locator('#mesh-item-name-1').click();
  await page.getByRole('button', { name: 'Open Notifications' }).click();
  const panel = page.getByRole('region', { name: 'Probe panel' });
  const separator = page.getByRole('separator', { name: 'Resize probe panel' });
  const title = page.getByTestId('probe-context-title');
  const scope = page.getByTestId('probe-context-subject');
  const open = tab => page.evaluate(async tab => {
    const { useUIStore } = await import('../../src/stores/uiStore.ts');
    useUIStore.getState().openProbeTab(tab);
  }, tab);
  await separator.focus();
  await page.keyboard.press('End');
  await expect(separator).toHaveAttribute('aria-valuenow', '240');

  const destinations = await page.evaluate(async () => {
    const { PROBE_TAB_ORDER, PROBE_TAB_DEFINITIONS } = await import('../../src/lib/probeContext.ts');
    return PROBE_TAB_ORDER.map(tab => ({ tab, label: PROBE_TAB_DEFINITIONS[tab].label }));
  });
  for (const { tab, label } of destinations) {
    await open(tab);
    await expect(title).toHaveText(label);
    const geometry = await scope.evaluate(scope => {
      const header = scope.parentElement;
      const panel = scope.closest('section');
      const bounds = panel.getBoundingClientRect();
      const scopeBox = scope.getBoundingClientRect();
      const closeBox = panel.querySelector('[aria-label="Close panel"]').getBoundingClientRect();
      return { parts: header.children.length, width: bounds.width,
        controls: header.querySelectorAll('button, a, details, summary, select, svg, [tabindex]').length,
        scopeInside: scopeBox.left >= bounds.left && scopeBox.right <= bounds.right && scope.scrollWidth <= scope.clientWidth,
        closeInside: closeBox.left >= bounds.left && closeBox.right <= bounds.right,
        overflow: panel.scrollWidth > panel.clientWidth };
    });
    expect(geometry, tab).toMatchObject({ parts: 2, width: 240, controls: 0, scopeInside: true, closeInside: true, overflow: false });
  }

  await open('files');
  await expect(title).toHaveText('Project Files');
  await page.locator('[data-node-card-id="1"]').getByTestId('grid-node-header').click({ position: { x: 80, y: 12 } });
  await expect(scope).toHaveText(`Mesh: ${MESH_NAME} · Working tree: ${NODE_NAMES[0]}`);
  await expect(panel.getByText('File Tree', { exact: true })).toBeVisible();
  await mkdir('.tmp', { recursive: true });
  await panel.screenshot({ path: '.tmp/probe-mesh-long-240.png' });

  await page.locator('[data-node-card-id="2"]').getByTestId('grid-node-header').click({ position: { x: 80, y: 12 } });
  await expect(scope).toHaveText(`Mesh: ${MESH_NAME} · Working tree: ${NODE_NAMES[1]}`);

  await open('review');
  await expect(title).toHaveText('Agent Changes');
  await expect(scope).toHaveText(`Agent: ${NODE_NAMES[1]} · Mesh: ${MESH_NAME}`);
  await expect(panel.getByText('No changes vs Base Ref', { exact: true })).toBeVisible();
  await panel.screenshot({ path: '.tmp/probe-agent-long-240.png' });

  await separator.focus();
  for (let i = 0; i < 15; i++) await page.keyboard.press('ArrowLeft');
  await expect(separator).toHaveAttribute('aria-valuenow', '360');
  await panel.getByRole('button', { name: 'Close panel' }).click();
  await expect(panel).toHaveCount(0);
  await page.getByRole('button', { name: 'Open Notifications' }).click();
  await expect(scope).toHaveText('Host-wide');
  console.log(`PASS: ${destinations.length} Probe headers at 240px; long names wrap in full, no header controls, selection changes, resize and close/reopen.`);
}
