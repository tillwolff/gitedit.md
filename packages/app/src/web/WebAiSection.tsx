import { Button, Icon, TextLink, type IconName } from '@gitedit/ui';
import { useServices } from '../services/context';
import { SettingsSectionFrame } from '../screens/settings/rows';
import { AI_PAGE_URL, DESKTOP_DOWNLOAD_URL } from './invites';
import './web.css';

const FEATURES: readonly { readonly icon: IconName; readonly name: string; readonly what: string }[] = [
  {
    icon: 'chat',
    name: 'An agent beside the page',
    what: 'Ask about a page or say what should change. It edits pages and diagrams and marks every change for you to check.',
  },
  { icon: 'git-commit', name: 'Suggested commit messages', what: 'AI reads what you changed and suggests a message you can edit.' },
  { icon: 'key', name: 'Your Claude plan, Copilot or Codex', what: 'Or your own key for Anthropic or OpenAI, or a model that runs on your computer.' },
  {
    icon: 'plug',
    name: 'Claude Code, Cursor and other MCP tools',
    what: 'Your own AI tools work with your pages through GitEdit.md. A web page can’t accept their connections.',
  },
];

/**
 * Settings > AI in the web app (WebSettingsAI board): the desktop section (providers, models, MCP, activity) is replaced
 * by what the desktop app adds and one way to get it. The entry stays in the list so people find out where AI went.
 */
export function WebAiSection() {
  const services = useServices();
  return (
    <SettingsSectionFrame
      id="ai"
      title="AI"
      lead="AI features are part of the GitEdit.md desktop app. On the web, GitEdit.md sends nothing to AI services: no prompt, no key and no page."
    >
      <ul className="ge-web-ai__list">
        {FEATURES.map((f) => (
          <li key={f.name} className="ge-web-ai__item">
            <span className="ge-web-ai__icon">
              <Icon name={f.icon} size={17} strokeWidth={1.8} />
            </span>
            <span className="ge-web-ai__copy">
              <span className="ge-web-ai__name">{f.name}</span>
              <span className="ge-web-ai__what">{f.what}</span>
            </span>
          </li>
        ))}
      </ul>
      <div className="ge-web-ai__actions">
        <Button
          variant="primary"
          size={36}
          hint="Press to open the downloads on the website"
          onPress={() => void services.system.openExternal(DESKTOP_DOWNLOAD_URL)}
        >
          Get the desktop app
        </Button>
        <TextLink hint="Press to open the website's AI page" onPress={() => void services.system.openExternal(AI_PAGE_URL)}>
          What AI can do
        </TextLink>
      </div>
    </SettingsSectionFrame>
  );
}
