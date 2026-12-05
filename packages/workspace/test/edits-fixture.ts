/** A small docs repository with every link style the planners must maintain (shared by the edits tests). */
export const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 1, 2, 3, 4, 0, 0xff]);

export function docsRepo(): Record<string, string | Uint8Array> {
  return {
    '.gitedit/config.yml': 'version: 1\n\nspaces:\n  - name: Docs\n    root: docs\n\npages:\n  order: alphabetical   # keep\n',
    '.gitedit/templates/runbook.md': '---\ntitle: {{title}}\nowner: {{ author }}\n---\n\n# {{title}}\n\nCreated {{date}}. {{unknown}}\n',
    'docs/README.md':
      '# Platform docs\n\n- [Deploy](guides/deploy.md)\n- ![Pipeline](guides/deploy.assets/pipeline.png)\n- [Runbooks](runbooks/)\n- [Setup](<guides/setup.md> "Setup")\n',
    'docs/glossary.md': '# Glossary\n\nSee [deploy][d] and [hotfixes](runbooks/incident-response.md#hotfixes).\n\n[d]: guides/deploy.md "Deploy"\n',
    'docs/guides/deploy.md':
      '---\ntitle: Deploy to production\n---\n\n# Deploy\n\n![Pipeline](deploy.assets/pipeline.png)\n\nSee [setup](./setup.md) and [the glossary](../glossary.md#glossary).\n',
    'docs/guides/deploy.assets/pipeline.png': PNG,
    'docs/guides/setup.md': '# Local setup\n\nBack to [deploy](deploy.md#deploy).\n',
    'docs/guides/testing.md': '# Testing\r\n\r\nSee <img src="deploy.assets/pipeline.png" alt="p"> and [Deploy](<deploy.md>).\r\nNo final newline',
    'docs/runbooks/README.md': '# Runbooks\n\n- [Incident response](incident-response.md)\n',
    'docs/runbooks/incident-response.md': '# Incident response\n\n## Hotfixes\n\nSee [deploy](../guides/deploy.md) and [setup](/docs/guides/setup.md).\n',
    'src/index.ts': 'export {};\n',
  };
}
