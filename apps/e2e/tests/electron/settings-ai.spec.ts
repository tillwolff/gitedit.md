import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { NOT_BUILT, built, go, launch, openFolder, unexpectedErrors, type Launched } from './support';

/**
 * Settings > AI in the built app (FR-AI-29, D-42): several providers at once, each API key stored by main for its own
 * provider and handed to the host only (the page shows a hint), and GitHub Copilot turned on without anything being
 * downloaded or started until the user signs in. Real IPC: the renderer's backend, main's key store, the host's
 * checked calls.
 */
test.describe.configure({ mode: 'serial' });
test.setTimeout(120_000);

let l: Launched;

const provider = (win: Page, kind: string) => win.getByTestId(`ai-provider-${kind}`);
/** The switch's input is visually hidden: its label (the track) takes the click. */
const turnOn = async (win: Page, kind: string, name: string) => {
  const use = provider(win, kind).getByRole('switch', { name: `Use ${name}` });
  await use.locator('xpath=ancestor::label[1]').click();
  await expect(use).toBeChecked();
};

async function addKey(win: Page, kind: string, key: string, endpoint?: string): Promise<void> {
  await provider(win, kind).getByTestId(`ai-add-key-${kind}`).click();
  const dialog = win.getByRole('dialog', { name: 'API key' });
  if (endpoint !== undefined) await dialog.getByLabel('Endpoint', { exact: true }).fill(endpoint);
  await dialog.getByLabel(/API key/).fill(key);
  await dialog.getByRole('button', { name: 'Save key' }).click();
  await expect(dialog).toHaveCount(0);
}

test.beforeAll(async () => {
  test.skip(!built(), NOT_BUILT);
  l = await launch('clean');
  await openFolder(l);
});

test.afterAll(async () => {
  await l?.close();
});

test('keeps an API key per provider; the page sees only hints', async () => {
  const { win } = l;
  await go(win, '#/settings?section=ai&tab=chat');
  await expect(provider(win, 'anthropic')).toBeVisible();
  await addKey(win, 'anthropic', 'sk-ant-api03-e2e-test-key-4f2a');
  await expect(provider(win, 'anthropic').getByTestId('ai-key-hint-anthropic')).toHaveText('sk-ant-…4f2a');
  await turnOn(win, 'openai', 'OpenAI-compatible');
  // The key is saved with the server it is for: the dialog asks for the endpoint, which the row then shows.
  await addKey(win, 'openai', 'sk-proj-e2e-other-key-9z9z', 'https://api.openai.com/v1');
  await expect(provider(win, 'openai').getByTestId('ai-key-hint-openai')).toHaveText('sk-proj-…9z9z');
  await expect(provider(win, 'openai').getByLabel('Endpoint', { exact: true })).toHaveValue('https://api.openai.com/v1');
  // Anthropic kept its own key.
  await expect(provider(win, 'anthropic').getByTestId('ai-key-hint-anthropic')).toHaveText('sk-ant-…4f2a');
  // Neither key reached the page.
  const html = await win.content();
  expect(html).not.toContain('e2e-test-key');
  expect(html).not.toContain('e2e-other-key');
  await l.shot('settings-ai-providers-keys');
});

test('turning GitHub Copilot on offers the sign-in without downloading anything', async () => {
  const { win } = l;
  await turnOn(win, 'copilot', 'GitHub Copilot');
  // Turned on, the host is asked who is signed in. Until it answers the account line says "Checking your GitHub Copilot
  // sign-in…" and offers no sign-in (`checking`, D-42), so the button showing means the host has answered.
  await expect(provider(win, 'copilot').getByTestId('ai-signin-start-copilot')).toBeVisible();
  await expect(provider(win, 'copilot').getByTestId('ai-checking-copilot')).toHaveCount(0);
  // With no runtime downloaded yet, nobody is signed in, and nothing was fetched.
  expect(existsSync(join(l.tmp, 'ud', 'ai', 'runtimes'))).toBe(false);
  await expect(provider(win, 'copilot').getByRole('status')).toHaveCount(0);
  expect(unexpectedErrors(l.errors)).toEqual([]);
});
