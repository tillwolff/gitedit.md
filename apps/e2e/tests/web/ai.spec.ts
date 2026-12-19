import { expect, test, type Page } from '@playwright/test';

/**
 * The AI features in dev:web (D-34; AiChat, AiAskSelection, AiCommitSuggest, AiMcpApprove, SettingsAI boards) with
 * the mock services' scripted provider (`?ai=edit`) and MCP client (`&mcp=edit`): the chat edits a page as a marked,
 * undoable AI edit that is written to the file at once (D-36); Agent on a selection rewrites it; Suggest writes a
 * commit message; an AI tool asks to be allowed and is then shown as connected; AI is off without the options. And
 * D-42: Ask mode only reads, the model picker lists several providers' models with marks on shared ones, the chat is
 * as wide as you drag it, its message box keeps its look when focused, and a provider's account signs in from
 * Settings. Real keyboard and layout in Chromium. Owner: app (packages/app/src/ai, src/services/ai).
 */

test.use({ viewport: { width: 1440, height: 1024 } });

const DEPLOY = 'docs/guides/deploy.md';
const pageUrl = (mode: 'read' | 'edit' | 'source', search = 'latency=0&repo=1&ai=edit') => `/?${search}#/page?path=${encodeURIComponent(DEPLOY)}&mode=${mode}`;
const chatIdle = (page: Page) => page.waitForFunction(() => window.__gitedit.services.ai.chat.get().status === 'idle');
/** The page's text in the mock repository's working tree. */
const onDisk = (page: Page) => page.evaluate((p) => window.__gitedit.services.mock.pageText(p) ?? '', DEPLOY);

test('AI is off until a repository allows it: no Agent button, Settings › AI starts at Off', async ({ page }) => {
  await page.goto(pageUrl('read', 'latency=0&repo=1'));
  // Often the first page of the run: the dev server may still be compiling.
  await expect(page.getByTestId('app-shell')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('agent-button')).toHaveCount(0);
  await page.goto('/?latency=0&repo=1#/settings?section=ai');
  await expect(page.getByRole('switch', { name: 'Use AI features' })).toBeChecked();
  const access = page.getByRole('group', { name: 'What the chat may do' });
  await expect(access.getByRole('button', { name: 'Off' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('list', { name: 'Files AI never reads' }).getByRole('listitem').first()).toHaveText('.env*');
});

test('the chat edits the page as a marked AI edit that Ctrl Z takes back', async ({ page }) => {
  await page.goto(pageUrl('edit'));
  await expect(page.getByTestId('page-edit-view')).toBeVisible();
  const before = await page.evaluate((p) => window.__gitedit.services.pages.markdown(p), DEPLOY);

  // Ctrl L opens the agent with the focus in its message box.
  await page.locator('.ProseMirror').first().click();
  await page.keyboard.press('Control+l');
  const box = page.getByPlaceholder('Ask about this page, or say what to change…');
  await expect(box).toBeFocused();
  await expect(page.getByRole('list', { name: 'Sent with your message' }).getByRole('listitem').first()).toContainText('Deploy to production');
  // The chips say what goes with the message; no extra line under the box (AiChat board).
  await expect(page.getByTestId('chat-panel').getByText(/with your message/)).toHaveCount(0);
  await box.fill('Add the smoke test command to the deploy steps');
  await page.keyboard.press('Enter');
  await chatIdle(page);

  const log = page.getByRole('log', { name: 'Conversation' });
  await expect(log.getByText('Used 3 tools')).toBeVisible();
  await expect(log.getByText(/now names the smoke test command/)).toBeVisible();
  // Written to the file at once, like the user's own edits, and marked with the AI's name until a commit (D-36).
  await expect(page.locator('.ge-ed-changed.is-ai')).not.toHaveCount(0);
  const after = await page.evaluate((p) => window.__gitedit.services.pages.markdown(p), DEPLOY);
  expect(after).not.toBe(before);
  await expect.poll(() => onDisk(page)).toBe(after);
  await expect(page.getByText(/Unsaved AI/)).toHaveCount(0);
  const activity = await page.evaluate(() => window.__gitedit.services.ai.activity.get().map((a) => a.tool));
  expect(activity).toEqual(expect.arrayContaining(['read_page', 'validate_page', 'edit_page']));

  // The tool calls, opened: paths relative to the docs root, in the mono face (AiChat board).
  await log.getByRole('button', { name: 'Used 3 tools' }).click();
  const path = log.locator('.ge-chat__tool-path').first();
  await expect(path).toHaveText('guides/deploy.md');
  expect(await path.evaluate((el) => getComputedStyle(el).fontFamily)).toMatch(/Geist Mono/);
  // The Edit header, as on the Edit and AiChat boards: Page history, Agent, More (no Save: every edit is written).
  await expect(page.getByRole('button', { name: 'Page history' })).toBeVisible();

  // The AI edit is its own undo step; Undo takes its mark away and writes the file back.
  await page.locator('.ProseMirror').first().click();
  await page.keyboard.press('Control+z');
  await expect(page.locator('.ge-ed-changed.is-ai')).toHaveCount(0);
  expect(await page.evaluate((p) => window.__gitedit.services.pages.markdown(p), DEPLOY)).toBe(before);
  await expect.poll(() => onDisk(page)).toBe(before);
});

test('a long conversation scrolls with every entry at its height, and a narrow window lays the chat over the page', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 560 });
  await page.goto(pageUrl('read'));
  await page.getByTestId('agent-button').click();
  await expect(page.getByRole('list', { name: 'Sent with your message' }).getByRole('listitem').first()).toContainText('Deploy to production');
  const box = page.getByPlaceholder('Ask about this page, or say what to change…');
  for (const ask of ['Summarize this page', 'Fix the deploy steps']) {
    await box.fill(ask);
    await page.keyboard.press('Enter');
    await chatIdle(page);
  }
  const log = page.getByRole('log', { name: 'Conversation' });
  expect(await log.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  // The tool boxes clip their corners: they keep their 34px header instead of shrinking to a line.
  for (const h of await log.locator('.ge-chat__tools').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height)))
    expect(h).toBeGreaterThanOrEqual(34);

  // Next to the page tree, 900px leave the page a sliver beside the 380px chat: the chat lies over the page instead.
  await page.setViewportSize({ width: 900, height: 700 });
  const chat = page.getByTestId('chat-panel');
  expect(await chat.evaluate((el) => getComputedStyle(el).position)).toBe('absolute');
  expect(await page.locator('.ge-pagescreen__body').evaluate((el) => el.getBoundingClientRect().width)).toBeGreaterThan(500);
  await page.setViewportSize({ width: 1440, height: 1024 });
  // Beside the page again (positioned only for its width divider).
  expect(await chat.evaluate((el) => getComputedStyle(el).position)).toBe('relative');
});

test('the message box keeps its look when focused, and grows with the message', async ({ page }) => {
  await page.goto(pageUrl('read'));
  await page.getByTestId('agent-button').click();
  const input = page.getByTestId('chat-input');
  const look = () =>
    input.evaluate((el) => {
      const box = getComputedStyle(el.parentElement!);
      return { outline: getComputedStyle(el).outlineStyle, border: box.borderColor, shadow: box.boxShadow };
    });
  const before = await look();
  await input.click();
  await expect(input).toBeFocused();
  // No focus ring on the text area and no darker border on its box (the global :focus-visible rule does not reach it).
  expect(await look()).toEqual({ ...before, outline: 'none' });
  const height = await input.evaluate((el) => el.getBoundingClientRect().height);
  await input.fill('One\nTwo\nThree\nFour\nFive');
  expect(await input.evaluate((el) => el.getBoundingClientRect().height)).toBeGreaterThan(height);
});

test('the chat panel is as wide as you drag it, and stays so', async ({ page }) => {
  await page.goto(pageUrl('read'));
  await page.getByTestId('agent-button').click();
  const chat = page.getByTestId('chat-panel');
  const width = () => chat.evaluate((el) => Math.round(el.getBoundingClientRect().width));
  expect(await width()).toBe(380);
  const handle = page.getByRole('separator', { name: 'Chat width' });
  const at = (await handle.boundingBox())!;
  await page.mouse.move(at.x + at.width / 2, at.y + 200);
  await page.mouse.down();
  await page.mouse.move(at.x + at.width / 2 - 140, at.y + 200, { steps: 6 });
  await page.mouse.up();
  expect(await width()).toBe(520);
  expect(await page.evaluate(() => window.__gitedit.services.settings.value.get().chatWidth)).toBe(520);
  // Closed and opened again (and on other pages) the chat keeps its width; a double-click goes back to 380.
  await page.getByTestId('agent-button').click();
  await page.getByTestId('agent-button').click();
  expect(await width()).toBe(520);
  await handle.dblclick();
  expect(await width()).toBe(380);
});

test('@ mentions a file, Add to chat adds a selection as a tag, and its × removes it with a click (FR-AI-44)', async ({ page }) => {
  await page.goto(pageUrl('read'));
  await page.getByTestId('agent-button').click();
  const box = page.getByTestId('chat-input');
  await box.click();
  await page.keyboard.type('Compare @dep');
  await expect(page.getByTestId('chat-mention').first()).toContainText('deploy.md');
  await page.keyboard.press('Enter');
  await expect(box).toHaveValue('Compare @docs/guides/deploy.md ');
  await box.fill('');

  // Right-click a selection in Read mode: Add to chat.
  const paragraph = page.locator('.ge-read__article p', { hasText: 'This guide walks through' }).first();
  await paragraph.click({ clickCount: 3 });
  await paragraph.click({ button: 'right' });
  await page.getByTestId('add-to-chat').click();
  const added = page.getByTestId('chat-chip-added');
  await expect(added).toHaveCount(1);
  await expect(added).toHaveAttribute('title', /This guide walks through/);

  // The × shows on hover and takes a real click (regression: the hidden icon on top of it took the click).
  await added.hover();
  const remove = added.getByRole('button', { name: /^Remove deploy\.md:/ });
  await expect(remove).toHaveCSS('opacity', '1');
  const at = await remove.boundingBox();
  await page.mouse.click(at!.x + at!.width / 2, at!.y + at!.height / 2);
  await expect(added).toHaveCount(0);
});

test('Ask mode only reads: the agent answers without changing the page', async ({ page }) => {
  await page.goto(pageUrl('read'));
  await page.getByTestId('agent-button').click();
  await page.getByRole('button', { name: 'Mode: Edit' }).click();
  await page.getByRole('menuitemradio', { name: /^Ask/ }).click();
  await expect(page.getByRole('button', { name: 'Mode: Ask' })).toBeVisible();
  const box = page.getByPlaceholder('Ask about this page or the docs…');
  await box.fill('Fix the deploy steps');
  await page.keyboard.press('Enter');
  await chatIdle(page);
  expect(await onDisk(page)).not.toContain('make smoke ENV=staging');
  const request = await page.evaluate(() => window.__gitedit.ai.requests.at(-1)!);
  expect(request.tools.map((t) => t.name)).not.toContain('edit_page');
  // The choice stays for the next conversation.
  await page.getByRole('button', { name: 'New conversation' }).click();
  await expect(page.getByRole('button', { name: 'Mode: Ask' })).toBeVisible();
});

test('the model picker lists every provider’s models and marks the ones two providers offer', async ({ page }) => {
  await page.goto(pageUrl('read', 'latency=0&repo=1&ai=edit&ai-accounts=copilot,codex'));
  await page.getByTestId('agent-button').click();
  await page.waitForFunction(() => window.__gitedit.services.ai.models.get().some((o) => o.ref.provider === 'codex'));
  await page.getByTestId('chat-model').getByRole('button').click();
  const list = page.getByRole('listbox');
  for (const provider of ['Anthropic', 'GitHub Copilot', 'Codex']) await expect(list.getByText(provider, { exact: true })).toBeVisible();
  // GPT-6 and Claude Sonnet 5.5 come from two providers each: each option shows its provider's mark and names it.
  for (const name of ['GPT-6 · GitHub Copilot', 'GPT-6 · Codex', 'Claude Sonnet 5.5 · Anthropic', 'Claude Sonnet 5.5 · GitHub Copilot']) {
    const option = list.getByRole('option', { name, exact: true });
    await expect(option).toBeVisible();
    await expect(option.locator('.ge-select__mark')).toBeVisible();
  }
  // GPT-6 Codex comes only from Codex and Gemini 3 Pro only from GitHub Copilot: no mark, the plain name.
  for (const name of ['GPT-6 Codex', 'Gemini 3 Pro']) {
    const option = list.getByRole('option', { name, exact: true });
    await expect(option).toBeVisible();
    await expect(option.locator('.ge-select__mark')).toHaveCount(0);
  }
  await expect(list.getByRole('option', { name: /^GPT-6 Codex ·/ })).toHaveCount(0);
  // Outdated models are off until Settings turns them on (D-42).
  for (const name of ['Claude Opus 4.8', 'Claude Sonnet 5', 'GPT-5.5']) await expect(list.getByRole('option', { name, exact: true })).toHaveCount(0);
  await list.getByRole('option', { name: 'GPT-6 · Codex', exact: true }).click();
  // Choosing closes the list.
  await expect(list).toHaveCount(0);
  await expect(page.getByTestId('chat-model').getByRole('button')).toContainText('GPT-6');
  await page.getByPlaceholder('Ask about this page, or say what to change…').fill('Summarize this page');
  await page.keyboard.press('Enter');
  await chatIdle(page);
  expect(await page.evaluate(() => window.__gitedit.ai.requestProviders.at(-1))).toBe('codex');
});

test('the effort menu lists the model’s own levels, and each model keeps its effort (FR-AI-30)', async ({ page }) => {
  await page.goto(pageUrl('read', 'latency=0&repo=1&ai=edit&ai-accounts=copilot,codex'));
  await page.getByTestId('agent-button').click();
  await page.waitForFunction(() => window.__gitedit.services.ai.models.get().some((o) => o.ref.provider === 'codex'));
  const effort = page.getByTestId('chat-effort');
  await expect(effort).toHaveAccessibleName('Effort: Medium');
  const choose = async (model: string) => {
    await page.getByTestId('chat-model').getByRole('button').click();
    await page.getByRole('listbox').getByRole('option', { name: model, exact: true }).click();
  };
  await choose('GPT-6 · Codex');
  await effort.click();
  const menu = page.getByRole('menu', { name: 'Effort' });
  await expect(menu.getByRole('menuitemradio')).toHaveText([/^Low/, /^Medium/, /^High/, /^Extra high/, /^Max/, /^Ultra/]);
  await menu.getByRole('menuitemradio', { name: /^Ultra/ }).click();
  await expect(effort).toHaveAccessibleName('Effort: Ultra');
  // Another model starts with Medium; coming back brings Ultra back.
  await choose('Claude Sonnet 5.5 · Anthropic');
  await expect(effort).toHaveAccessibleName('Effort: Medium');
  await choose('GPT-6 · Codex');
  await expect(effort).toHaveAccessibleName('Effort: Ultra');
  // A model without an effort setting shows none.
  await choose('Gemini 3 Pro');
  await expect(effort).toHaveCount(0);
});

test('Settings › AI: a provider is turned on, and Sign in shows the code to enter on GitHub', async ({ page }) => {
  await page.goto('/?latency=0&repo=1&ai=edit#/settings?section=ai&tab=chat');
  const copilot = page.getByTestId('ai-provider-copilot');
  const use = copilot.getByRole('switch', { name: 'Use GitHub Copilot' });
  // The switch's input is visually hidden; its label (the track) takes the click, as in settings.spec.ts.
  await use.locator('xpath=ancestor::label[1]').click();
  await expect(use).toBeChecked();
  await copilot.getByRole('button', { name: 'Sign in with GitHub…' }).click();
  await expect(copilot.getByText('B2F4-91KD')).toBeVisible();
  await page.evaluate(() => window.__gitedit.ai.finishSignIn('copilot'));
  await expect(copilot.getByTestId('ai-account-copilot')).toContainText('Signed in as maria-dev');
  await expect(copilot.getByText('5 models')).toBeVisible();
  // Claude Sonnet 5 is outdated next to Sonnet 5.5: off in the chat until it is turned on (D-42).
  await expect(copilot.getByTestId('ai-chat-models-copilot')).toContainText('4 of 5 in the chat');
});

test('an answer that starts with a heading is set in the chat’s own text size, without the page’s lead paragraph', async ({ page }) => {
  await page.goto(pageUrl('read'));
  await page.getByTestId('agent-button').click();
  await expect(page.getByRole('list', { name: 'Sent with your message' }).getByRole('listitem').first()).toContainText('Deploy to production');
  await page.getByPlaceholder('Ask about this page, or say what to change…').fill('Summarize this page');
  await page.keyboard.press('Enter');
  await chatIdle(page);
  const answer = page.getByRole('log', { name: 'Conversation' }).locator('.ge-markdown--chat').last();
  await expect(answer.locator('h1')).toHaveText('Deploy to production');
  const size = (sel: string) =>
    answer
      .locator(sel)
      .first()
      .evaluate((el) => getComputedStyle(el).fontSize);
  expect(await size('p')).toBe(await answer.evaluate((el) => getComputedStyle(el).fontSize));
});

test('Agent on a selection makes it shorter, as one marked change', async ({ page }) => {
  await page.goto(pageUrl('edit'));
  const intro = page.locator('.ProseMirror p').first();
  await expect(intro).toBeVisible({ timeout: 15_000 });
  const agent = page.getByRole('toolbar', { name: 'Text formatting' }).getByRole('button', { name: 'Agent' });
  // Under load the first click or keys can land before the editor is ready: select again until the toolbar shows.
  await expect(async () => {
    await intro.click();
    await page.keyboard.press('Home');
    await page.keyboard.press('Shift+End');
    await expect(agent).toBeVisible({ timeout: 1500 });
  }).toPass({ timeout: 15_000 });
  await agent.click();
  const pop = page.getByRole('dialog', { name: 'Agent: rewrite the selection' });
  await expect(pop).toBeVisible();
  await expect(pop).toContainText('Sends the selection and this page to Anthropic');
  await pop.getByRole('button', { name: 'Shorter' }).click();
  await expect(pop).toHaveCount(0);
  await expect(page.locator('.ge-ed-changed.is-ai')).not.toHaveCount(0);
  // Written at once, marked as the chat's until a commit (D-36).
  const text = await page.evaluate((p) => window.__gitedit.services.pages.markdown(p), DEPLOY);
  await expect.poll(() => onDisk(page)).toBe(text);
});

test('Agent on a selection works in Markdown source too, as one marked change (FR-AI-32)', async ({ page }) => {
  await page.goto(pageUrl('source'));
  const line = page.locator('.cm-content').getByText('This guide walks through', { exact: false }).first();
  await expect(line).toBeVisible({ timeout: 15_000 });
  const agent = page.getByRole('toolbar', { name: 'Selection' }).getByRole('button', { name: 'Agent' });
  // Under load the first click or keys can land before the editor is ready: select again until the toolbar shows.
  await expect(async () => {
    await line.click();
    await page.keyboard.press('Home');
    await page.keyboard.press('Shift+End');
    await expect(agent).toBeVisible({ timeout: 1500 });
  }).toPass({ timeout: 15_000 });
  const before = await onDisk(page);
  await agent.click();
  const pop = page.getByRole('dialog', { name: 'Agent: rewrite the selection' });
  await expect(pop).toBeVisible();
  await pop.getByRole('button', { name: 'Shorter' }).click();
  await expect(pop).toHaveCount(0);
  // Still in Markdown source, the changed line marked in the gutter (AiSourceMarks board).
  await expect(page.locator('.cm-content')).toBeVisible();
  await expect(page.locator('.ge-ed-change-bar.is-ai[title^="Changed by"]').first()).toBeVisible();
  const text = await page.evaluate((p) => window.__gitedit.services.pages.markdown(p), DEPLOY);
  expect(text).not.toBe(before);
  await expect.poll(() => onDisk(page)).toBe(text);
});

test('Suggest writes a commit message from the changes', async ({ page }) => {
  await page.goto('/?latency=0&repo=1&ai=edit#/changes');
  const suggest = page.getByTestId('commit-suggest');
  await expect(suggest).toBeVisible();
  await suggest.click();
  const message = page.getByRole('textbox', { name: 'Commit message' });
  await expect(message).toHaveValue(/^docs: /);
  await expect(page.getByTestId('commit-suggest')).toBeVisible();
});

test('an AI tool asks to be allowed, then shows as connected in the status bar', async ({ page }) => {
  await page.goto(pageUrl('read', 'latency=0&repo=1&ai=edit&mcp=edit'));
  await expect(page.getByTestId('app-shell')).toBeVisible();
  await page.evaluate(() => window.__gitedit.ai.connectClient('Cursor'));
  const dialog = page.getByRole('alertdialog', { name: /Allow Cursor to work in acme\/platform/ });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('It can’t commit or push.');
  await dialog.getByTestId('mcp-allow').click();
  await expect(dialog).toHaveCount(0);
  const entry = page.getByTestId('mcp-entry');
  await expect(entry).toHaveText('Controlled by Cursor');
  const r = await page.evaluate((p) => window.__gitedit.ai.callTool('Cursor', 'read_page', { path: p }), DEPLOY);
  expect(r.kind).toBe('tool');
  expect(r.isError).toBe(false);
  await entry.click();
  const menu = page.getByRole('menu', { name: 'Connected AI tools' });
  await expect(menu.getByRole('menuitem', { name: 'Disconnect Cursor' })).toBeVisible();
  await menu.getByRole('menuitem', { name: 'Disconnect Cursor' }).click();
  await expect(page.getByTestId('mcp-entry')).toHaveCount(0);
});
