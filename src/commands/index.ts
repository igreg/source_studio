import * as vscode from 'vscode';
import { openConflict } from '../diff/mergeEditor';
import { openFileDiff, openMultiDiff } from '../diff/openDiff';
import { GitError } from '../git/exec';
import { GitRepository } from '../git/repository';
import { FileStatus, hasStaged, hasUnstaged } from '../git/types';
import { RepoManager } from '../model/repoManager';
import { CommitPanel } from '../views/commitPanel';
import { FileNode, FilesLayout, FilesView, filesUnder } from '../views/filesView';
import { repoSummary } from '../views/reposView';
import { generateCommitMessage } from './messageCommand';
import { registerSafe, requireActive as requireActiveRepo, withProgress } from './util';

interface Deps {
  repos: RepoManager;
  filesView: FilesView;
  state: vscode.Memento;
  extensionUri: vscode.Uri;
}

export function registerCommands(context: vscode.ExtensionContext, deps: Deps): void {
  const { repos, filesView } = deps;

  /**
   * Resolves the nodes a command should act on.
   *
   * Menus pass the clicked node and the selection. The Files view keybindings pass the focused row (VS Code
   * turns their `$focusedTreeItem` args into it), because arrow keys move the focus but not the selection.
   * A focused row inside a multi-selection acts on the whole selection, as a context menu would. Anything
   * else falls back to the selection.
   */
  const targets = (node?: unknown, nodes?: unknown): FileNode[] => {
    if (Array.isArray(nodes) && nodes.length) return nodes.filter(isFileNode);
    const selection = [...filesView.selection];
    if (isFileNode(node)) return selection.length > 1 && selection.includes(node) ? selection : [node];
    return selection;
  };

  const requireActive = () => requireActiveRepo(repos);
  const register = (id: string, fn: (...args: any[]) => unknown) => registerSafe(context, id, fn);

  // ---------------------------------------------------------------- repos

  register('sourcestudio.refresh', () => repos.rescan());

  register('sourcestudio.setActiveRepo', (repo: GitRepository) => repos.setActive(repo));

  register('sourcestudio.pickActiveRepo', async () => {
    const picked = await vscode.window.showQuickPick(
      repos.repositories.map((r) => ({ label: r.name, description: repoSummary(r), detail: r.root, repo: r })),
      { placeHolder: 'Active repository' },
    );
    if (picked) repos.setActive(picked.repo);
  });

  // ---------------------------------------------------------------- files

  register('sourcestudio.openDiff', async (node?: FileNode, opts?: unknown) => {
    const [first] = targets(node);
    if (!first || first.type === 'group') return;
    // A row click passes { preserveFocus: true }, a double-click { preview: false }; menus pass the selection
    // array here instead.
    const o = (Array.isArray(opts) ? undefined : opts) as { preserveFocus?: boolean; preview?: boolean } | undefined;
    if (first.type === 'file' && first.file.kind === 'unmerged') {
      await openConflict(first.repo, first.file);
    } else if (first.type === 'file') {
      await openFileDiff(first.repo, first.file, first.area, o?.preview !== false, o?.preserveFocus === true);
    } else {
      const label = first.area === 'tree' ? 'changes' : first.area;
      await openMultiDiff(first.repo, filesUnder(first), first.area, `${first.relPath || first.repo.name} (${label})`);
    }
  });

  // A row click works like a click in the Explorer. VS Code runs a tree item's command on every click and has
  // no double-click event for tree items, so the second click on the same row within the double-click interval
  // counts as a double-click. One click: the diff in a preview tab, focus kept in the view. A double-click: the
  // diff pinned to a tab of its own, with the focus. With `workbench.list.openMode` set to `doubleClick`, VS Code
  // runs the command only on double-clicks.
  let lastClick: { key: string; at: number } | undefined;
  register('sourcestudio.files.rowClicked', async (node?: unknown) => {
    if (!isFileNode(node) || node.type !== 'file') return;
    const key = `${node.repo.root}\0${node.area}\0${node.file.path}`;
    const now = Date.now();
    const doubleClickOnly = vscode.workspace.getConfiguration('workbench.list').get('openMode') === 'doubleClick';
    const isDoubleClick = doubleClickOnly || (lastClick?.key === key && now - lastClick.at < DOUBLE_CLICK_MS);
    lastClick = isDoubleClick ? undefined : { key, at: now };
    // A conflict opens in the merge editor, or asks which side to keep, on the first click already.
    if (isDoubleClick && !doubleClickOnly && node.file.kind === 'unmerged') return;
    await vscode.commands.executeCommand('sourcestudio.openDiff', node, isDoubleClick ? { preview: false } : { preserveFocus: true });
  });

  register('sourcestudio.openFile', async (node?: FileNode) => {
    for (const n of targets(node)) {
      if (n.type === 'file') await vscode.window.showTextDocument(n.repo.fileUri(n.file.path), { preview: false });
    }
  });

  // In the tree layout a row covers every state of its files, so stage takes only what is not staged yet and
  // unstage only what is; in the grouped layout a row's section already says which.
  register('sourcestudio.stage', async (node?: FileNode, nodes?: FileNode[]) => {
    await withPaths(targets(node, nodes), (repo, paths) => repo.stage(paths), hasUnstaged);
  });

  register('sourcestudio.unstage', async (node?: FileNode, nodes?: FileNode[]) => {
    await withPaths(targets(node, nodes), (repo, paths) => repo.unstage(paths), hasStaged);
  });

  register('sourcestudio.toggleStage', async (node?: FileNode, nodes?: FileNode[]) => {
    const sel = targets(node, nodes);
    // Grouped layout: the section decides.
    const grouped = sel.filter((n) => n.area !== 'tree');
    const staged = grouped.filter((n) => n.area === 'staged');
    const unstaged = grouped.filter((n) => n.area !== 'staged' && n.area !== 'conflicted');
    await withPaths(unstaged, (repo, paths) => repo.stage(paths));
    await withPaths(staged, (repo, paths) => repo.unstage(paths));
    // Tree layout, as lazygit does: stage everything selected if any of it has unstaged changes, else unstage it.
    const tree = sel.filter((n) => n.area === 'tree');
    const byRepo = new Map<GitRepository, FileStatus[]>();
    for (const n of tree) byRepo.set(n.repo, [...(byRepo.get(n.repo) ?? []), ...filesUnder(n).filter((f) => f.kind !== 'unmerged')]);
    for (const [repo, files] of byRepo) {
      const stage = files.some(hasUnstaged);
      const paths = [...new Set(files.filter(stage ? hasUnstaged : hasStaged).map((f) => f.path))];
      try {
        await (stage ? repo.stage(paths) : repo.unstage(paths));
      } finally {
        await repo.refresh();
      }
    }
  });

  const setLayout = (layout: FilesLayout) =>
    vscode.workspace.getConfiguration('sourcestudio.files').update('layout', layout, vscode.ConfigurationTarget.Global);
  register('sourcestudio.files.useTreeLayout', () => setLayout('tree'));
  register('sourcestudio.files.useGroupedLayout', () => setLayout('grouped'));

  register('sourcestudio.stageAll', async () => {
    const repo = requireActive();
    if (repo) {
      await repo.stageAll();
      await repo.refresh();
    }
  });

  register('sourcestudio.unstageAll', async () => {
    const repo = requireActive();
    if (repo) {
      await repo.unstageAll();
      await repo.refresh();
    }
  });

  register('sourcestudio.discard', async (node?: FileNode, nodes?: FileNode[]) => {
    // Only unstaged changes and untracked files are discarded. In the tree layout a row may also hold staged
    // changes, which stay in the index.
    const found = new Map<string, { repo: GitRepository; area: 'unstaged' | 'untracked'; file: FileStatus }>();
    for (const n of targets(node, nodes)) {
      const files =
        n.area === 'tree' ? filesUnder(n).filter(hasUnstaged) : n.area === 'unstaged' || n.area === 'untracked' ? filesUnder(n) : [];
      for (const f of files) {
        found.set(`${n.repo.root}\0${f.path}`, { repo: n.repo, area: f.kind === 'untracked' ? 'untracked' : 'unstaged', file: f });
      }
    }
    const files = [...found.values()];
    if (files.length === 0) return;

    const what = files.length === 1 ? files[0].file.path : `${files.length} files`;
    const keepsStaged = files.some((f) => hasStaged(f.file));
    const ok = await vscode.window.showWarningMessage(
      `Discard ${keepsStaged ? 'unstaged ' : ''}changes to ${what}? This cannot be undone.`,
      { modal: true, detail: keepsStaged ? 'Staged changes are kept.' : undefined },
      'Discard',
    );
    if (ok !== 'Discard') return;

    const byRepo = new Map<GitRepository, { tracked: string[]; untracked: string[] }>();
    for (const { repo, area, file } of files) {
      const bucket = byRepo.get(repo) ?? { tracked: [], untracked: [] };
      (area === 'untracked' ? bucket.untracked : bucket.tracked).push(file.path);
      byRepo.set(repo, bucket);
    }
    for (const [repo, { tracked, untracked }] of byRepo) {
      await repo.discard(tracked, untracked);
      await repo.refresh();
    }
  });

  // ---------------------------------------------------------------- commit / remote

  register('sourcestudio.commit', async () => {
    const repo = requireActive();
    if (!repo) return;
    await repo.refresh();
    const staged = repo.status.files.some((f) => f.index !== '.' && f.kind === 'tracked');
    if (!staged && repo.status.files.length > 0) {
      const choice = await vscode.window.showInformationMessage('Nothing staged. Stage all changes first?', 'Stage All', 'Open Anyway');
      if (!choice) return;
      if (choice === 'Stage All') {
        await repo.stageAll();
        await repo.refresh();
      }
    }
    CommitPanel.show(repos, repo, deps.state, deps.extensionUri);
  });

  register('sourcestudio.commitWithGeneratedMessage', async () => {
    const repo = requireActive();
    if (!repo) return;
    const cfg = vscode.workspace.getConfiguration('sourcestudio.commit', vscode.Uri.file(repo.root));
    const command = cfg.get<string>('messageCommand', '').trim();
    if (!command) {
      const choice = await vscode.window.showInformationMessage(
        'Set sourcestudio.commit.messageCommand to the shell command that prints your commit message.',
        'Open Settings',
      );
      if (choice) await vscode.commands.executeCommand('workbench.action.openSettings', 'sourcestudio.commit.messageCommand');
      return;
    }

    await repo.refresh();
    if (!repo.status.files.some((f) => f.index !== '.' && f.kind === 'tracked')) {
      if (repo.status.files.length === 0) {
        void vscode.window.showInformationMessage(`Nothing to commit in ${repo.name}.`);
        return;
      }
      const choice = await vscode.window.showInformationMessage('Nothing staged. Stage all changes first?', 'Stage All');
      if (!choice) return;
      await repo.stageAll();
      await repo.refresh();
    }

    let message: string;
    try {
      message = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Generating commit message for ${repo.name}…`, cancellable: true },
        (_progress, token) => generateCommitMessage(repo, command, token),
      );
    } catch (e) {
      if (e instanceof vscode.CancellationError) return;
      throw e;
    }

    if (cfg.get<boolean>('confirmGeneratedMessage', true)) {
      const choice = await vscode.window.showInformationMessage(
        `Commit to ${repo.status.head} in ${repo.name}?`,
        { modal: true, detail: message },
        'Commit',
        'Edit…',
      );
      if (!choice) return;
      if (choice === 'Edit…') {
        const [subject, ...rest] = message.split('\n');
        const body = rest.join('\n').replace(/^\n+/, '');
        CommitPanel.show(repos, repo, deps.state, deps.extensionUri, { subject, body });
        return;
      }
    }

    // 'whitespace' cleanup keeps lines starting with '#', which a generated message may use for headings or issue refs.
    await withProgress(`Committing ${repo.name}…`, () => repo.commit(message, { cleanup: 'whitespace' }));
    await repo.refresh();
    vscode.window.setStatusBarMessage(`Committed: ${message.split('\n')[0]}`, 4000);
  });

  register('sourcestudio.push', async () => {
    const repo = requireActive();
    if (!repo) return;
    await withProgress(`Pushing ${repo.name}…`, async () => {
      try {
        await repo.push();
      } catch (e) {
        if (e instanceof GitError && /no upstream branch|has no upstream/i.test(e.stderr)) {
          const choice = await vscode.window.showInformationMessage(
            `Branch ${repo.status.head} has no upstream. Push and set upstream to origin?`,
            'Push',
          );
          if (choice === 'Push') await repo.push({ setUpstream: true });
          return;
        }
        throw e;
      }
    });
    await repo.refresh();
  });

  register('sourcestudio.pull', async () => {
    const repo = requireActive();
    if (!repo) return;
    await withProgress(`Pulling ${repo.name}…`, () => repo.pull());
    await repo.refresh();
  });

  register('sourcestudio.fetch', async () => {
    const repo = requireActive();
    if (!repo) return;
    await withProgress(`Fetching ${repo.name}…`, () => repo.fetch());
    await repo.refresh();
  });

  register('sourcestudio.showKeymap', async () => {
    const rows: [string, string][] = [
      ['space', 'Stage / unstage selection'],
      ['enter', 'Open diff (Files view)'],
      ['a', 'Stage all'],
      ['d', 'Discard selection'],
      ['c', 'Commit'],
      ['C', 'Commit staged files with a message from sourcestudio.commit.messageCommand'],
      ['P', 'Push'],
      ['p', 'Pull'],
      ['f', 'Fetch'],
      ['s', 'Stash (Files view)'],
      ['z / Z', 'Undo / redo last action (reflog-based)'],
      ['R', 'Refresh (Repos/Files) · Rename (Branches)'],
      ['1 – 6', 'Focus Repos / Files / Branches / Worktrees / Commits / Stashes'],
      ['?', 'This keymap'],
      ['alt+b', 'Toggle file blame (in an editor)'],
      ['alt+g', 'Open current line on GitHub (in an editor)'],
      ['— In a diff editor —', ''],
      ['alt+s / alt+h', 'Stage selected lines / hunk at cursor'],
      ['alt+u / alt+shift+h', 'Unstage selected lines / hunk (in the HEAD ↔ Index diff)'],
      ['— Branches —', ''],
      ['space', 'Checkout'],
      ['n', 'New branch from selected'],
      ['d', 'Delete'],
      ['r', 'Rebase current onto selected'],
      ['M', 'Merge selected into current'],
      ['u', 'Set upstream'],
      ['o', 'Open pull request (or create one on GitHub)'],
      ['— Worktrees —', ''],
      ['space', 'Switch to worktree'],
      ['n', 'New worktree'],
      ['d', 'Remove worktree'],
      ['— Commits —', ''],
      ['j / k  ·  enter', 'Move  ·  show diff'],
      ['space', 'Checkout (detached)'],
      ['n', 'New branch at commit'],
      ['c', 'Cherry-pick onto current'],
      ['t', 'Revert'],
      ['g', 'Reset to commit (soft/mixed/hard)'],
      ['y', 'Copy SHA'],
      ['a', 'Toggle all branches'],
      ['o', 'Open commit on GitHub'],
      ['s / f', 'Squash / fixup into parent'],
      ['r', 'Reword'],
      ['d', 'Drop'],
      ['e', 'Edit (pause rebase here)'],
      ['J / K', 'Move commit down / up'],
      ['A', 'Amend HEAD with staged changes (also in Files)'],
      ['— Stashes —', ''],
      ['space', 'Apply'],
      ['g', 'Pop'],
      ['d', 'Drop'],
      ['n', 'New stash'],
    ];
    await vscode.window.showQuickPick(
      rows.map(([key, desc]) => ({ label: key, description: desc })),
      { placeHolder: 'Source Studio keymap (keys work while a Source Studio view has focus)' },
    );
  });
}

// ------------------------------------------------------------------ helpers

/** The longest gap between the two clicks of a double-click (the default on macOS and Windows). */
const DOUBLE_CLICK_MS = 500;

function isFileNode(x: unknown): x is FileNode {
  return typeof x === 'object' && x !== null && 'type' in x && 'area' in x && 'repo' in x;
}

/**
 * Groups nodes by repository and runs `fn` with the file paths under them, then refreshes. `treeFilter` picks
 * which files of a tree layout row to include.
 */
async function withPaths(
  nodes: FileNode[],
  fn: (repo: GitRepository, paths: string[]) => Promise<void>,
  treeFilter: (f: FileStatus) => boolean = () => true,
): Promise<void> {
  const byRepo = new Map<GitRepository, Set<string>>();
  for (const n of nodes) {
    const set = byRepo.get(n.repo) ?? new Set<string>();
    for (const f of filesUnder(n)) if (n.area !== 'tree' || treeFilter(f)) set.add(f.path);
    byRepo.set(n.repo, set);
  }
  for (const [repo, paths] of byRepo) {
    if (paths.size === 0) continue;
    try {
      await fn(repo, [...paths]);
    } finally {
      await repo.refresh();
    }
  }
}
