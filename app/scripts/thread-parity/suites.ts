/// <reference types="bun" />
// Optional, slower evidence. Run the release's own tests with its config and toolchain.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { nightly, reference } from './reference';

const { repo, out, suite, git, env } = reference();
const web = /^(components\/(chat\/|diffs\/|files\/|ChatMarkdown|ChatView|ComposerPromptEditor|DiffPanel|Thread(Status|Terminal|Notification)|composer)|markdown[/-]|composer|lib\/(assistantCitation|composerContext|threadContext|toolCallDiff|sideChatPane|diffRendering|turnDiffTree)|speech\/|diffFileActions|session-logic|proposedPlan|questionAttachments|threadNotifications|diffPanelStore)/;
const adjacent = /^(components\/(ThreadHoverCard|ThreadLinkPicker|backgroundThreadAnnouncement|threadActionMenu|preview\/(previewMiniPlayer|agentOpenedPreviews)|terminal\/|desktop\/(SnapShot|DesktopWebLink))|hooks\/(useThreadAction|useThreadMenu|useFocusArea)|lib\/(terminal(Close|Focus)|cycleThreadTerminal|revealThreadTerminal)|terminal-links|terminalUiStateStore|state\/terminalSessions)/;
const suites = [
  { name: 'shared', dir: 'packages/shared', include: /^(assistantCitations|codexMarkdown|composer|fileLinks|generatedImageMarkdown|htmlRender|markdown|mcpApp|pullRequestComposer|toolOutput|readAloud|speech|threadFindText|threadSearch)/, rootConfig: true },
  { name: 'provider', dir: 'packages/provider-core', include: /^server\/(orchestration|runtime)Instructions\./, rootConfig: true },
  { name: 'client', dir: 'packages/client-runtime', include: /^(work-log\/|readAloud|voice-input\/|threadReference|composer|markdownImages|mcpApps\/host|secretRequest|state\/(composerDispatch|resumeThread|thread(ActivityAnnouncement|History|Requests|Subagents|Workflows|Visits|Shell|Search|Relationships|Stream)))/ },
  { name: 'server', dir: 'apps/server', include: /^(htmlRender\/|mcpApps\/|provider\/(CodexDeveloperInstructions|CodexMcpElicitation|userInputAttachments)|secrets\/SecretRequests|orchestration-v2\/SecretRequestRecord)/ },
  { name: 'history', dir: 'apps/server', include: /^orchestration-v2\/(ThreadFind|ThreadSearch|threadHistoryPaging|ThreadForkService|ThreadStream)\./ },
  { name: 'assets', dir: 'apps/server', include: /^assets\/(AssetAccess|AttachmentUpload)\./ },
  { name: 'unit', dir: 'apps/web', include: web, browser: false },
  { name: 'browser', dir: 'apps/web', include: web, browser: true },
  { name: 'registration', dir: 'apps/server', include: /^mcp\/toolkits\/core\./ },
  { name: 'workspace', dir: 'apps/web', include: adjacent, browser: false },
  { name: 'workspace-browser', dir: 'apps/web', include: adjacent, browser: true },
  { name: 'desktop', dir: 'apps/desktop', include: /^window\/Desktop(ApplicationMenu|Window)\./ },
  { name: 'adapters', dir: 'apps/server', include: /^orchestration-v2\/(Adapters\/(Acp|Antigravity|Claude|Codex)AdapterV2|runtimeLayer)\.test/ },
  { name: 'citations', dir: 'packages/shared', include: /^codexFileCitations\./, rootConfig: true },
  { name: 'grading', dir: 'evals', include: /^mcp-tool-use\/(file-link-grading|run)\.test/, rootConfig: true },
  { name: 'mobile', dir: 'apps/mobile', include: /^(components\/ComposerEditor\.ios\.|features\/threads\/|lib\/markdownDocument\.|state\/composer-attachment-uploads\.)/ },
  { name: 'nitro', dir: 'apps/mobile-nitro', include: /^features\/(markdown\/|thread\/)/ },
];
const selected = suites.filter((s) => !suite || s.name === suite);
assert(selected.length, 'Unknown suite. Choose ' + suites.map((s) => s.name).join(', '));
const logs = join(out, 'suites');
mkdirSync(logs, { recursive: true });
for (const group of selected) {
  const { dir, name, include } = group;
  const cwd = join(repo, dir);
  // The React Native workspace inherits the root Vite+ binary.
  const local = join(cwd, 'node_modules/.bin/vp');
  const vp = await Bun.file(local).exists() ? local : join(repo, 'node_modules/.bin/vp');
  assert(await Bun.file(vp).exists(), 'Install the dependencies for ' + dir);
  const prefix = dir === 'evals' ? '' : 'src/';
  const files = git('ls-files', dir + '/' + prefix).split('\n')
    .map((file) => file.slice(dir.length + 1))
    .filter((file) => /\.test\.tsx?$/.test(file) && include.test(file.slice(prefix.length)))
    .filter((file) => group.browser === undefined || file.includes('.browser.test.') === group.browser);
  assert(files.length > 0, 'No files selected in ' + dir);
  if (name === 'server' && !env.T3CODE_TEST_HEADLESS_SHELL) {
    console.warn('T3CODE_TEST_HEADLESS_SHELL unset. Two live isolation checks will skip.');
  }
  const json = join(logs, name + '.json');
  if (await Bun.file(json).exists()) await Bun.file(json).delete();
  const args = ['test', 'run', ...(group.rootConfig ? ['--config', join(repo, 'vite.config.ts'), '--dir', '.'] : []),
    ...files, ...(group.browser ? ['--browser.connectTimeout=300000'] : []),
    // Large provider and mobile graphs otherwise write thousands of short-lived cache files.
    ...(['adapters', 'grading', 'mobile', 'nitro'].includes(name) ? ['--no-fsModuleCache'] : []),
    '--maxWorkers', '2', '--reporter=default', '--reporter=json', '--outputFile.json=' + json];
  await Bun.write(join(logs, name + '-selection.json'), JSON.stringify({ nightly, dir, files }, null, 2));
  console.log(name, files.length, 'files');
  const runner = Bun.spawn([vp, ...args], {
    cwd, env, stdout: 'inherit', stderr: 'inherit',
  });
  if (await runner.exited !== 0) process.exitCode = 1;
  else {
    const result = await Bun.file(json).json();
    assert(result.numTotalTests && result.testResults.length === files.length, 'Unexpected suite size in ' + name);
  }
}
