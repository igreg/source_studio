import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { GitRepository } from '../git/repository';
import {
  Area,
  FileStatus,
  FilesArea,
  StageState,
  areasOf,
  hasStaged,
  stageState,
  statusLetter,
} from '../git/types';
import { ignoreCommandsFor } from '../commands/util';
import { GIT_SCHEME, parseGitUri } from '../diff/gitContentProvider';
import { RepoManager } from '../model/repoManager';
import { onDidChangeViewTitles, viewTitle } from './viewTitle';

export type FileNode =
  | { type: 'group'; area: Area; repo: GitRepository }
  | { type: 'dir'; area: FilesArea; repo: GitRepository; relPath: string; children: FileNode[] }
  | { type: 'file'; area: FilesArea; repo: GitRepository; file: FileStatus };

export type FilesLayout = 'tree' | 'grouped';

const GROUP_ORDER: Area[] = ['conflicted', 'staged', 'unstaged', 'untracked'];
const GROUP_LABEL: Record<Area, string> = {
  conflicted: 'Conflicts',
  staged: 'Staged Changes',
  unstaged: 'Changes',
  untracked: 'Untracked Files',
};

/** Scheme of the tree layout's resource URIs, which carry a file's stage state for the label colour. */
const STATE_SCHEME = 'sourcestudio-files';

const STATE_COLOR: Partial<Record<StageState, string>> = {
  staged: 'sourcestudio.files.stagedForeground',
  partial: 'sourcestudio.files.partiallyStagedForeground',
  conflicted: 'sourcestudio.files.conflictedForeground',
};

const STATE_LABEL: Record<StageState, string> = {
  staged: 'Staged',
  partial: 'Partly staged',
  unstaged: 'Not staged',
  untracked: 'Untracked',
  conflicted: 'Conflicted',
};

export function filesLayout(): FilesLayout {
  return vscode.workspace.getConfiguration('sourcestudio.files').get<FilesLayout>('layout', 'tree') === 'grouped'
    ? 'grouped'
    : 'tree';
}

/** Flattens a node into the FileStatus entries beneath it. */
export function filesUnder(node: FileNode): FileStatus[] {
  switch (node.type) {
    case 'file':
      return [node.file];
    case 'dir':
      return node.children.flatMap(filesUnder);
    case 'group':
      return node.repo.status.files.filter((f) => areasOf(f).includes(node.area));
  }
}

export class FilesView implements vscode.TreeDataProvider<FileNode>, vscode.FileDecorationProvider, vscode.Disposable {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<FileNode | undefined>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;
  readonly treeView: vscode.TreeView<FileNode>;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly icons: StatusIcons;
  private layout: FilesLayout = filesLayout();
  private roots: FileNode[] = [];
  /** Every node's parent, and the grouped layout's group children, kept so `reveal` can find a node again. */
  private parents = new Map<FileNode, FileNode | undefined>();
  private groupChildren = new Map<FileNode, FileNode[]>();
  /** File nodes by `${area}|${path}`, to find the row for the active editor. */
  private fileNodes = new Map<string, Extract<FileNode, { type: 'file' }>>();
  private revealTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly repos: RepoManager,
    iconDir: vscode.Uri,
  ) {
    this.icons = new StatusIcons(iconDir);
    this.treeView = vscode.window.createTreeView('sourcestudio.files', {
      treeDataProvider: this,
      canSelectMany: true,
      showCollapseAll: true,
    });
    this.disposables.push(
      this.treeView,
      vscode.window.registerFileDecorationProvider(this),
      repos.onDidChangeActive(() => this.refresh()),
      onDidChangeViewTitles(() => this.refresh()),
      repos.onDidChangeStatus((r) => {
        this.updateBadge();
        if (r === repos.active) this.refresh();
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('sourcestudio.files.layout')) this.refresh();
      }),
      this.treeView.onDidChangeCheckboxState((e) => void this.onCheckbox(e)),
      // Follow the active editor, as the Explorer does with `explorer.autoReveal`.
      vscode.window.tabGroups.onDidChangeTabs((e) => {
        if ([...e.opened, ...e.changed].some((t) => t.isActive)) this.scheduleReveal();
      }),
      vscode.window.tabGroups.onDidChangeTabGroups(() => this.scheduleReveal()),
      this.treeView.onDidChangeVisibility((e) => {
        if (e.visible) this.scheduleReveal();
      }),
    );
    this.refresh();
  }

  get selection(): readonly FileNode[] {
    return this.treeView.selection;
  }

  /** Activity-bar badge: changed files across every repository, like the built-in SCM view. */
  private updateBadge(): void {
    const counts = this.repos.repositories.map((r) => ({ name: r.name, n: r.status.files.length })).filter((c) => c.n > 0);
    const total = counts.reduce((sum, c) => sum + c.n, 0);
    this.treeView.badge = total
      ? { value: total, tooltip: counts.map((c) => `${c.name}: ${c.n} change${c.n === 1 ? '' : 's'}`).join('\n') }
      : undefined;
  }

  private refresh(): void {
    const repo = this.repos.active;
    this.layout = filesLayout();
    void vscode.commands.executeCommand('setContext', 'sourcestudio.filesLayout', this.layout);
    this.treeView.title = viewTitle('Files', repo);
    this.treeView.message = repo && repo.status.files.length === 0 ? 'Working tree clean' : undefined;
    this.roots = [];
    this.parents = new Map();
    this.groupChildren = new Map();
    this.fileNodes = new Map();
    if (repo && this.layout === 'tree') {
      this.roots = buildTree(repo, 'tree', repo.status.files);
    } else if (repo) {
      for (const area of GROUP_ORDER) {
        if (repo.status.files.some((f) => areasOf(f).includes(area))) {
          const group: FileNode = { type: 'group', area, repo };
          this.roots.push(group);
          this.groupChildren.set(group, buildTree(repo, area, filesUnder(group)));
        }
      }
    }
    const index = (nodes: FileNode[], parent: FileNode | undefined) => {
      for (const n of nodes) {
        this.parents.set(n, parent);
        if (n.type === 'file') this.fileNodes.set(`${n.area}|${n.file.path}`, n);
        index(n.type === 'dir' ? n.children : n.type === 'group' ? (this.groupChildren.get(n) ?? []) : [], n);
      }
    };
    index(this.roots, undefined);
    this._onDidChangeTreeData.fire(undefined);
  }

  // ---------------------------------------------------------------- follow the active editor

  private scheduleReveal(): void {
    if (this.revealTimer) clearTimeout(this.revealTimer);
    this.revealTimer = setTimeout(() => void this.revealActiveEditor(), 100);
  }

  /**
   * Selects the row of the file in the active editor: a file, or a diff (its right side, or its left side when
   * the right is empty). In the grouped layout a diff of the index picks the Staged Changes row,
   * anything else the Changes row first. A file outside the active repository, or without changes, leaves the
   * selection as it is.
   */
  private async revealActiveEditor(): Promise<void> {
    this.revealTimer = undefined;
    const repo = this.repos.active;
    if (!repo || !this.treeView.visible) return;
    if (!vscode.workspace.getConfiguration('sourcestudio.files').get<boolean>('autoReveal', true)) return;

    const target = editorTarget(vscode.window.tabGroups.activeTabGroup.activeTab?.input, repo);
    if (!target) return;
    const areas: FilesArea[] =
      this.layout === 'tree'
        ? ['tree']
        : target.side === 'index'
          ? ['staged', 'unstaged', 'untracked', 'conflicted']
          : target.side === 'unstaged'
            ? ['unstaged', 'untracked', 'staged', 'conflicted']
            : ['conflicted', 'unstaged', 'untracked', 'staged'];
    const node = areas.map((a) => this.fileNodes.get(`${a}|${target.relPath}`)).find((n) => n);
    if (!node) return;
    const [selected, ...more] = this.treeView.selection;
    if (selected === node && more.length === 0) return;
    // The row must get the keyboard focus as well as the selection, or the view's keys and arrows carry on from
    // the row focused before, and two rows look highlighted. The API moves a row's focus only by focusing the
    // view, so focus it and hand the focus straight back to the editor, which a tab change leaves focused.
    ignoreCommandsFor(1000);
    try {
      await this.treeView.reveal(node, { select: true, focus: true, expand: true });
    } catch {
      // The tree changed under the reveal; the next editor change tries again.
    } finally {
      await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
      ignoreCommandsFor(50);
    }
  }

  // ---------------------------------------------------------------- tree

  getChildren(node?: FileNode): FileNode[] {
    if (!node) return this.roots;
    if (node.type === 'file') return [];
    if (node.type === 'dir') return node.children;
    return this.groupChildren.get(node) ?? [];
  }

  getParent(node: FileNode): FileNode | undefined {
    return this.parents.get(node);
  }

  getTreeItem(node: FileNode): vscode.TreeItem {
    if (node.type !== 'group' && node.area === 'tree') return this.treeLayoutItem(node);
    switch (node.type) {
      case 'group': {
        const n = filesUnder(node).length;
        const item = new vscode.TreeItem(GROUP_LABEL[node.area], vscode.TreeItemCollapsibleState.Expanded);
        item.id = `${node.repo.root}|group|${node.area}`;
        item.description = String(n);
        item.contextValue = `group:${node.area}`;
        return item;
      }
      case 'dir': {
        const item = new vscode.TreeItem(path.posix.basename(node.relPath), vscode.TreeItemCollapsibleState.Expanded);
        item.id = `${node.repo.root}|${node.area}|dir|${node.relPath}`;
        item.resourceUri = node.repo.fileUri(node.relPath);
        item.iconPath = vscode.ThemeIcon.Folder;
        item.contextValue = `dir:${node.area}`;
        item.checkboxState = checkboxFor(node.area);
        return item;
      }
      case 'file': {
        const f = node.file;
        const area = node.area as Area;
        const item = new vscode.TreeItem(path.posix.basename(f.path), vscode.TreeItemCollapsibleState.None);
        item.id = `${node.repo.root}|${area}|file|${f.path}`;
        item.resourceUri = node.repo.fileUri(f.path);
        item.iconPath = vscode.ThemeIcon.File;
        const letter = statusLetter(f, area);
        item.description = f.origPath ? `${letter}  ← ${f.origPath}` : letter;
        item.tooltip = `${f.path}\n${describe(letter)} (${area})`;
        item.contextValue = `file:${area}`;
        item.checkboxState = checkboxFor(area);
        item.command = { command: 'sourcestudio.files.rowClicked', title: 'Open Diff', arguments: [node] };
        return item;
      }
    }
  }

  /**
   * A row of the tree layout, styled after lazygit: the index and working tree status letters in the icon slot,
   * and the label coloured by how far the file (or everything under the folder) is staged. Ids leave out the
   * stage state, so a row keeps its focus when it is staged.
   */
  private treeLayoutItem(node: Extract<FileNode, { type: 'dir' | 'file' }>): vscode.TreeItem {
    const { repo } = node;
    if (node.type === 'dir') {
      const files = filesUnder(node);
      const item = new vscode.TreeItem(path.posix.basename(node.relPath), vscode.TreeItemCollapsibleState.Expanded);
      item.id = `${repo.root}|tree|dir|${node.relPath}`;
      item.resourceUri = stateUri(repo, node.relPath, folderState(files));
      item.iconPath = vscode.ThemeIcon.Folder;
      item.tooltip = `${node.relPath}/\n${summarise(files)}`;
      item.contextValue = treeContext('dir', files);
      return item;
    }
    const f = node.file;
    const state = stageState(f);
    const item = new vscode.TreeItem(path.posix.basename(f.path), vscode.TreeItemCollapsibleState.None);
    item.id = `${repo.root}|tree|file|${f.path}`;
    item.resourceUri = stateUri(repo, f.path, state);
    item.iconPath = this.icons.forStatus(f);
    item.description = f.origPath ? `← ${f.origPath}` : undefined;
    item.tooltip = `${f.path}\n${describeTreeStatus(f)}`;
    item.contextValue = treeContext('file', [f]);
    item.command = { command: 'sourcestudio.files.rowClicked', title: 'Open Diff', arguments: [node] };
    return item;
  }

  // ---------------------------------------------------------------- label colours

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== STATE_SCHEME) return undefined;
    const state = uri.query as StageState;
    const color = STATE_COLOR[state];
    return color ? { color: new vscode.ThemeColor(color), tooltip: STATE_LABEL[state] } : undefined;
  }

  // ---------------------------------------------------------------- checkboxes (grouped layout)

  private async onCheckbox(e: vscode.TreeCheckboxChangeEvent<FileNode>): Promise<void> {
    const toStage = new Set<string>();
    const toUnstage = new Set<string>();
    let repo: GitRepository | undefined;
    for (const [node, state] of e.items) {
      repo = node.repo;
      const target = state === vscode.TreeItemCheckboxState.Checked ? toStage : toUnstage;
      for (const f of filesUnder(node)) target.add(f.path);
    }
    if (!repo) return;
    try {
      await repo.stage([...toStage]);
      await repo.unstage([...toUnstage]);
    } finally {
      await repo.refresh();
    }
  }

  dispose(): void {
    if (this.revealTimer) clearTimeout(this.revealTimer);
    this.disposables.forEach((d) => d.dispose());
    this._onDidChangeTreeData.dispose();
  }
}

// ------------------------------------------------------------------ active editor

/** Which side of a diff an editor shows a file from: the index, the working tree, or a working tree deletion. */
type EditorSide = 'index' | 'working' | 'unstaged';

/** The file in `repo` that an editor tab shows, if any. */
function editorTarget(input: unknown, repo: GitRepository): { relPath: string; side: EditorSide } | undefined {
  const fromUri = (uri: vscode.Uri): { relPath: string; ref?: string } | undefined => {
    if (uri.scheme === 'file') {
      const rel = path.relative(repo.root, uri.fsPath);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
      return { relPath: rel.split(path.sep).join('/') };
    }
    if (uri.scheme === GIT_SCHEME) {
      try {
        const g = parseGitUri(uri);
        return g.repo === repo.root && g.ref !== '' ? { relPath: g.relPath, ref: g.ref } : undefined;
      } catch {
        return undefined;
      }
    }
    return undefined;
  };

  if (input instanceof vscode.TabInputText) {
    const t = fromUri(input.uri);
    return t && { relPath: t.relPath, side: t.ref === ':0' ? 'index' : 'working' };
  }
  if (input instanceof vscode.TabInputTextDiff) {
    const right = fromUri(input.modified);
    if (right) return { relPath: right.relPath, side: right.ref === ':0' ? 'index' : 'working' };
    // The right side is empty: a deletion. Index on the left means the working tree deleted it, else the index.
    const left = fromUri(input.original);
    return left && { relPath: left.relPath, side: left.ref === ':0' ? 'unstaged' : 'index' };
  }
  return undefined;
}

// ------------------------------------------------------------------ status icons

type LetterColor = 'staged' | 'unstaged';

const ICON_COLORS: Record<'light' | 'dark', Record<LetterColor, string>> = {
  dark: { staged: '#73C991', unstaged: '#F14C4C' },
  light: { staged: '#388A34', unstaged: '#CD3131' },
};

/**
 * Writes, once each, small SVGs of a file's two status letters, like lazygit's `MM` or `??`: the index letter
 * in green, the working tree letter in red. Tree item icons must be files, so they go to extension storage.
 */
class StatusIcons {
  private readonly dir: string;
  private readonly written = new Set<string>();

  constructor(storage: vscode.Uri) {
    this.dir = path.join(storage.fsPath, 'status-icons-v1');
  }

  forStatus(f: FileStatus): { light: vscode.Uri; dark: vscode.Uri } {
    const letters: [string, LetterColor][] =
      f.kind === 'untracked'
        ? [
            ['?', 'unstaged'],
            ['?', 'unstaged'],
          ]
        : f.kind === 'unmerged'
          ? [
              [f.index, 'unstaged'],
              [f.worktree, 'unstaged'],
            ]
          : [
              [f.index === '.' ? '' : f.index, 'staged'],
              [f.worktree === '.' ? '' : f.worktree, 'unstaged'],
            ];
    return { light: this.icon(letters, 'light'), dark: this.icon(letters, 'dark') };
  }

  private icon(letters: [string, LetterColor][], theme: 'light' | 'dark'): vscode.Uri {
    const key = letters.map(([ch, c]) => `${ch ? ch.charCodeAt(0) : 0}${c[0]}`).join('-');
    const file = path.join(this.dir, `${key}-${theme}.svg`);
    if (!this.written.has(file)) {
      if (!fs.existsSync(file)) {
        fs.mkdirSync(this.dir, { recursive: true });
        fs.writeFileSync(file, statusSvg(letters, theme));
      }
      this.written.add(file);
    }
    return vscode.Uri.file(file);
  }
}

function statusSvg(letters: [string, LetterColor][], theme: 'light' | 'dark'): string {
  const text = letters
    .map(([ch, color], i) =>
      ch
        ? `<text x="${4 + i * 8}" y="12" fill="${ICON_COLORS[theme][color]}">${escapeXml(ch)}</text>`
        : '',
    )
    .join('');
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">' +
    `<g font-family="Menlo, Monaco, Consolas, 'DejaVu Sans Mono', monospace" font-size="11" font-weight="700" text-anchor="middle">${text}</g>` +
    '</svg>'
  );
}

function escapeXml(s: string): string {
  return s.replace(/[<>&'"]/g, (c) => `&#${c.charCodeAt(0)};`);
}

// ------------------------------------------------------------------ helpers

function stateUri(repo: GitRepository, relPath: string, state: StageState): vscode.Uri {
  return vscode.Uri.from({ scheme: STATE_SCHEME, path: path.posix.join(repo.root.split(path.sep).join('/'), relPath), query: state });
}

/** A folder is staged when everything under it is, partly staged when anything is, conflicted when anything is. */
function folderState(files: FileStatus[]): StageState {
  const states = files.map(stageState);
  if (states.includes('conflicted')) return 'conflicted';
  if (states.length > 0 && states.every((s) => s === 'staged')) return 'staged';
  if (files.some(hasStaged)) return 'partial';
  return 'unstaged';
}

/**
 * `file:tree` or `dir:tree`, then a flag for each kind of change under the row, in a fixed order, so menus can
 * match them: `:has-staged`, `:has-unstaged`, `:has-untracked`, `:has-conflict`.
 */
function treeContext(type: 'file' | 'dir', files: FileStatus[]): string {
  const flags: string[] = [];
  if (files.some(hasStaged)) flags.push('has-staged');
  if (files.some((f) => f.kind === 'tracked' && f.worktree !== '.')) flags.push('has-unstaged');
  if (files.some((f) => f.kind === 'untracked')) flags.push('has-untracked');
  if (files.some((f) => f.kind === 'unmerged')) flags.push('has-conflict');
  return [type, 'tree', ...flags].join(':');
}

function describeTreeStatus(f: FileStatus): string {
  if (f.kind === 'untracked') return 'Untracked';
  if (f.kind === 'unmerged') return `Conflicted (${f.index}${f.worktree})`;
  const parts: string[] = [];
  if (f.index !== '.') parts.push(`Staged: ${describe(f.index)}`);
  if (f.worktree !== '.') parts.push(`Not staged: ${describe(f.worktree)}`);
  return parts.join('\n');
}

function summarise(files: FileStatus[]): string {
  const counts = new Map<StageState, number>();
  for (const f of files) counts.set(stageState(f), (counts.get(stageState(f)) ?? 0) + 1);
  return [...counts].map(([state, n]) => `${STATE_LABEL[state]}: ${n}`).join('\n');
}

function checkboxFor(area: FilesArea): vscode.TreeItemCheckboxState | undefined {
  if (area === 'staged') return vscode.TreeItemCheckboxState.Checked;
  if (area === 'unstaged' || area === 'untracked') return vscode.TreeItemCheckboxState.Unchecked;
  return undefined;
}

/** Nests a flat file list into dir/file nodes. Single-child chains are not collapsed (yet). */
function buildTree(repo: GitRepository, area: FilesArea, files: FileStatus[]): FileNode[] {
  type Dir = { type: 'dir'; area: FilesArea; repo: GitRepository; relPath: string; children: FileNode[] };
  const root: Dir = { type: 'dir', area, repo, relPath: '', children: [] };
  const dirs = new Map<string, Dir>([['', root]]);

  const dirFor = (rel: string): Dir => {
    const existing = dirs.get(rel);
    if (existing) return existing;
    const parent = dirFor(path.posix.dirname(rel) === '.' ? '' : path.posix.dirname(rel));
    const dir: Dir = { type: 'dir', area, repo, relPath: rel, children: [] };
    parent.children.push(dir);
    dirs.set(rel, dir);
    return dir;
  };

  for (const file of files) {
    const parent = path.posix.dirname(file.path);
    dirFor(parent === '.' ? '' : parent).children.push({ type: 'file', area, repo, file });
  }

  const sort = (nodes: FileNode[]) => {
    nodes.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
      return labelOf(a).localeCompare(labelOf(b));
    });
    for (const n of nodes) if (n.type === 'dir') sort(n.children);
  };
  sort(root.children);
  return root.children;
}

function labelOf(n: FileNode): string {
  return n.type === 'dir' ? n.relPath : n.type === 'file' ? n.file.path : n.area;
}

function describe(letter: string): string {
  return (
    { M: 'Modified', A: 'Added', D: 'Deleted', R: 'Renamed', C: 'Copied', T: 'Type changed', U: 'Unmerged', '?': 'Untracked' }[
      letter
    ] ?? letter
  );
}
