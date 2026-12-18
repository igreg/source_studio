import * as vscode from 'vscode';
import { GRAPH_CURRENT, GRAPH_UPSTREAM, GraphColor, layoutGraph } from '../git/graph';
import { GitHubService } from '../github/githubService';
import { GitRepository } from '../git/repository';
import { Commit, EMPTY_TREE } from '../git/types';
import { RepoManager } from '../model/repoManager';
import { onDidChangeViewTitles, viewTitle } from './viewTitle';

const PAGE = 300;

/** Which of the optional columns to show, from the `sourcestudio.commits.columns.*` settings. */
interface Columns {
  author: boolean;
  date: boolean;
  sha: boolean;
  /** Line up every row's text after the widest part of the graph, instead of right after that row's own lanes. */
  alignText: boolean;
  /** How the author column shows the author: their name, a picture (GitHub avatar, else initials), or both. */
  authorStyle: 'name' | 'avatar' | 'both';
}

/**
 * Which history the Commits view shows, remembered per repository. All, Auto and chosen branches exclude each
 * other: `all` (every ref) wins, then `auto` (the checked-out branch, HEAD), else `refs` (branches by short
 * name). `all` keeps the others, so that turning it off again (`a`) goes back to them.
 */
interface RefSelection {
  all: boolean;
  auto: boolean;
  refs: string[];
}

const DEFAULT_SELECTION: RefSelection = { all: false, auto: true, refs: [] };

interface RefItem extends vscode.QuickPickItem {
  pick?: 'all' | 'auto' | string;
}

function columns(): Columns {
  const cfg = vscode.workspace.getConfiguration('sourcestudio.commits.columns');
  const commits = vscode.workspace.getConfiguration('sourcestudio.commits');
  return {
    author: cfg.get('author', true),
    date: cfg.get('date', true),
    sha: cfg.get('sha', true),
    alignText: commits.get<boolean>('alignText', false),
    authorStyle: commits.get<Columns['authorStyle']>('authorStyle', 'avatar'),
  };
}

/** The info card shown when the pointer rests on a commit, from `sourcestudio.commits.hoverCard*`. */
function cardOptions(): { enabled: boolean; delay: number } {
  const cfg = vscode.workspace.getConfiguration('sourcestudio.commits');
  return { enabled: cfg.get<boolean>('hoverCard', true), delay: Math.max(0, cfg.get<number>('hoverCardDelay', 2000)) };
}

/** What the webview sends back. */
type InMessage =
  | { type: 'ready' }
  | { type: 'command'; command: string; sha?: string }
  | { type: 'loadMore' }
  | { type: 'details'; sha: string }
  | { type: 'toggleAll' }
  | { type: 'focusView'; id: string };

export interface CommitContext {
  sha: string;
  parents: string[];
  subject: string;
  repoRoot: string;
}

export class CommitsView implements vscode.WebviewViewProvider, vscode.Disposable {
  private view: vscode.WebviewView | undefined;
  private commits: Commit[] = [];
  private unpushed = new Set<string>();
  private limit = PAGE;
  private repoForData: GitRepository | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  private reloadTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly repos: RepoManager,
    private readonly github: GitHubService,
    private readonly extensionUri: vscode.Uri,
  ) {
    this.disposables.push(
      repos.onDidChangeActive(() => {
        this.limit = PAGE;
        this.scheduleReload();
      }),
      repos.onDidChangeStatus((r) => {
        if (r === repos.active) this.scheduleReload();
      }),
      // After signing in to GitHub, or its data refreshing, fetch avatars not found before.
      github.onDidChange((r) => {
        if (r === this.repoForData) void this.loadAvatars(r);
      }),
      onDidChangeViewTitles(() => {
        if (this.view && this.repoForData) this.view.title = viewTitle('Commits', this.repoForData);
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (
          e.affectsConfiguration('sourcestudio.commits.refLabels') ||
          e.affectsConfiguration('sourcestudio.commits.showTags') ||
          e.affectsConfiguration('sourcestudio.commits.authorStyle')
        ) {
          this.scheduleReload();
        }
        if (e.affectsConfiguration('sourcestudio.commits.columns') || e.affectsConfiguration('sourcestudio.commits.alignText')) {
          void this.view?.webview.postMessage({ type: 'columns', columns: columns() });
        }
        if (e.affectsConfiguration('sourcestudio.commits.hoverCard') || e.affectsConfiguration('sourcestudio.commits.hoverCardDelay')) {
          void this.view?.webview.postMessage({ type: 'card', card: cardOptions() });
        }
      }),
    );
  }

  /** Finds a loaded commit by SHA (for commands that only get a sha). */
  commit(sha: string): CommitContext | undefined {
    const c = this.commits.find((x) => x.sha === sha);
    return c && this.repoForData ? { sha, parents: c.parents, subject: c.subject, repoRoot: this.repoForData.root } : undefined;
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [this.extensionUri] };
    view.webview.html = html(view.webview);
    view.webview.onDidReceiveMessage((m: InMessage) => void this.onMessage(m), undefined, this.disposables);
    view.onDidChangeVisibility(() => {
      if (view.visible) this.scheduleReload();
    });
  }

  private async onMessage(m: InMessage): Promise<void> {
    switch (m.type) {
      case 'ready':
        await this.reload();
        break;
      case 'loadMore':
        this.limit += PAGE;
        await this.reload();
        break;
      case 'toggleAll': {
        const repo = this.repos.active;
        if (!repo) break;
        const sel = this.selection(repo);
        await this.setSelection(repo, { ...sel, all: !sel.all });
        break;
      }
      case 'details':
        await this.sendDetails(m.sha);
        break;
      case 'focusView':
        await vscode.commands.executeCommand(`${m.id}.focus`);
        break;
      case 'command': {
        const ctx = m.sha ? this.commit(m.sha) : undefined;
        await vscode.commands.executeCommand(m.command, ctx);
        break;
      }
    }
  }

  private selectionKey(repo: GitRepository): string {
    return `sourcestudio.commitsRefs:${repo.root}`;
  }

  private selection(repo: GitRepository): RefSelection {
    return { ...DEFAULT_SELECTION, ...this.repos.state.get<Partial<RefSelection>>(this.selectionKey(repo)) };
  }

  private async setSelection(repo: GitRepository, sel: RefSelection): Promise<void> {
    if (!sel.all && !sel.auto && sel.refs.length === 0) sel = { ...sel, auto: true };
    await this.repos.state.update(this.selectionKey(repo), sel);
    this.limit = PAGE;
    await this.reload();
  }

  /** Revisions for `git log`, dropping chosen branches that no longer exist (Auto when none are left). */
  private revisions(repo: GitRepository, sel: RefSelection): { all: boolean; refs: string[]; label: string } {
    if (sel.all) return { all: true, refs: [], label: 'All' };
    const byName = new Map(repo.branches.map((b) => [b.name, b]));
    const chosen = sel.auto ? [] : sel.refs.filter((r) => byName.has(r));
    if (chosen.length === 0) {
      return { all: false, refs: ['HEAD'], label: 'Auto' };
    }
    // Full ref names, so a tag or file with the same name as a branch can't be picked up instead.
    const refs = chosen.map((r) => byName.get(r)!.fullRef);
    const label = chosen.length <= 2 ? chosen.join(', ') : `${chosen[0]} +${chosen.length - 1}`;
    return { all: false, refs, label };
  }

  /**
   * Full names of the branches whose labels the graph shows: the shown branches and their upstreams. Undefined
   * shows every label, for All or with `sourcestudio.commits.refLabels` set to `all`. A detached HEAD is always
   * labelled; tags follow `sourcestudio.commits.showTags`.
   */
  private labelledRefs(repo: GitRepository, revs: { all: boolean; refs: string[] }): Set<string> | undefined {
    const setting = vscode.workspace.getConfiguration('sourcestudio.commits').get<string>('refLabels', 'selected');
    if (revs.all || setting === 'all') return undefined;
    const byFull = new Map(repo.branches.map((b) => [b.fullRef, b]));
    const byName = new Map(repo.branches.map((b) => [b.name, b]));
    const shown = revs.refs[0] === 'HEAD' ? [repo.currentBranch] : revs.refs.map((r) => byFull.get(r));
    const labelled = new Set<string>();
    for (const b of shown) {
      if (!b) continue;
      labelled.add(b.fullRef);
      if (b.upstream) labelled.add(byName.get(b.upstream)?.fullRef ?? `refs/remotes/${b.upstream}`);
    }
    return labelled;
  }

  /** Lets the user pick which branches the view shows, like VS Code's own Graph view. */
  async chooseBranches(): Promise<void> {
    const repo = this.repos.active;
    if (!repo) {
      void vscode.window.showWarningMessage('Source Studio: no active repository.');
      return;
    }
    const sel = this.selection(repo);
    const local = repo.branches.filter((b) => !b.remote);
    const remote = repo.branches.filter((b) => b.remote);
    const branchItem = (b: (typeof repo.branches)[number], icon: string): RefItem => ({
      label: `$(${icon}) ${b.name}`,
      description: b.sha.slice(0, 7),
      pick: b.name,
    });
    const allItem: RefItem = { label: 'All', description: 'Every branch, remote branch and tag', pick: 'all' };
    const autoItem: RefItem = { label: 'Auto', description: `The checked-out branch (${repo.status.head || 'HEAD'})`, pick: 'auto' };
    const items: RefItem[] = [
      allItem,
      autoItem,
      ...(local.length ? [{ label: 'Branches', kind: vscode.QuickPickItemKind.Separator }, ...local.map((b) => branchItem(b, 'git-branch'))] : []),
      ...(remote.length ? [{ label: 'Remote Branches', kind: vscode.QuickPickItemKind.Separator }, ...remote.map((b) => branchItem(b, 'cloud'))] : []),
    ];

    const qp = vscode.window.createQuickPick<RefItem>();
    qp.title = `Commits in ${repo.name}`;
    qp.placeholder = 'Branches to show, type to filter';
    qp.canSelectMany = true;
    qp.matchOnDescription = true;
    qp.items = items;
    const current = this.revisions(repo, sel);
    qp.selectedItems = sel.all
      ? [allItem]
      : current.refs[0] === 'HEAD'
        ? [autoItem]
        : items.filter((i) => i.pick && i !== allItem && i !== autoItem && sel.refs.includes(i.pick));

    // All and Auto each exclude everything else: picking one clears the rest, and picking a branch clears them.
    let previous = new Set(qp.selectedItems);
    qp.onDidChangeSelection((picked) => {
      const added = picked.filter((i) => !previous.has(i));
      let next = picked;
      if (added.includes(allItem)) next = [allItem];
      else if (added.includes(autoItem)) next = [autoItem];
      else if (added.length) next = picked.filter((i) => i !== allItem && i !== autoItem);
      previous = new Set(next);
      if (next.length !== picked.length) qp.selectedItems = next;
    });

    const accepted = await new Promise<readonly RefItem[] | undefined>((resolve) => {
      qp.onDidAccept(() => {
        resolve(qp.selectedItems);
        qp.hide();
      });
      qp.onDidHide(() => resolve(undefined));
      qp.show();
    });
    qp.dispose();
    if (!accepted) return;

    const picks = accepted.map((i) => i.pick);
    const refs = picks.filter((p): p is string => !!p && p !== 'all' && p !== 'auto');
    if (picks.includes('all')) await this.setSelection(repo, { ...sel, all: true });
    else if (picks.includes('auto') || refs.length === 0) await this.setSelection(repo, { all: false, auto: true, refs: [] });
    else await this.setSelection(repo, { all: false, auto: false, refs });
  }

  private scheduleReload(): void {
    if (this.reloadTimer) clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(() => void this.reload(), 150);
  }

  private async reload(): Promise<void> {
    const repo = this.repos.active;
    if (!this.view) return;
    if (!repo) {
      this.view.title = 'Commits';
      this.view.description = undefined;
      void this.view.webview.postMessage({
        type: 'data',
        rows: [],
        width: 0,
        repo: '',
        more: false,
        columns: columns(),
        card: cardOptions(),
        github: false,
      });
      return;
    }
    const sel = this.selection(repo);
    const revs = this.revisions(repo, sel);
    const labelled = this.labelledRefs(repo, revs);
    const showTags = vscode.workspace.getConfiguration('sourcestudio.commits').get<boolean>('showTags', true);
    const [commits, unpushed, remote] = await Promise.all([
      repo.log({ all: revs.all, refs: revs.refs, limit: this.limit + 1 }),
      repo.unpushed(),
      this.github.ensureRemote(repo).catch(() => undefined),
    ]);
    const more = commits.length > this.limit;
    this.commits = commits.slice(0, this.limit);
    this.unpushed = unpushed;
    this.repoForData = repo;

    // Like VS Code's Graph: the checked-out commit's lane in one colour, its upstream's in another.
    const head = repo.status.oid;
    const special = new Map<string, GraphColor>();
    const upstream = repo.currentBranch?.upstream;
    const upstreamSha = upstream ? repo.branches.find((b) => b.name === upstream && b.remote)?.sha : undefined;
    if (upstreamSha) special.set(upstreamSha, GRAPH_UPSTREAM);
    if (head) special.set(head, GRAPH_CURRENT);
    const { rows, width } = layoutGraph(this.commits, special);
    this.view.title = viewTitle('Commits', repo);
    // Shown just after the title: the branch picker's button in the title bar can only be an icon.
    this.view.description = revs.label;
    void this.view.webview.postMessage({
      type: 'data',
      repo: repo.name,
      more,
      width,
      columns: columns(),
      card: cardOptions(),
      github: !!remote,
      avatars: Object.fromEntries(this.github.cachedAvatars(repo)),
      rows: rows.map((r) => ({
        sha: r.commit.sha,
        short: r.commit.sha.slice(0, 7),
        subject: r.commit.subject,
        author: r.commit.author,
        email: r.commit.email,
        date: r.commit.date,
        refs: r.commit.refs
          // `origin/HEAD` only points at the remote's default branch, which is labelled already: never show it.
          .filter((ref) => !(ref.kind === 'remote' && ref.name.endsWith('/HEAD')))
          .filter((ref) => (ref.kind === 'tag' ? showTags : !labelled || ref.kind === 'head' || labelled.has(ref.full)))
          .map((ref) => ({ name: ref.name, kind: ref.kind })),
        col: r.col,
        color: r.color,
        incoming: r.incoming,
        head: r.commit.sha === head,
        unpushed: this.unpushed.has(r.commit.sha),
        merge: r.commit.parents.length > 1,
      })),
    });
    void this.loadAvatars(repo);
  }

  /** Sends the info card the commit's full message and how much it changed (against its first parent). */
  private async sendDetails(sha: string): Promise<void> {
    const repo = this.repoForData;
    const c = this.commits.find((x) => x.sha === sha);
    if (!repo || !c) return;
    try {
      const [message, stats] = await Promise.all([repo.fullMessage(sha), repo.shortStat(c.parents[0] ?? EMPTY_TREE, sha)]);
      void this.view?.webview.postMessage({ type: 'details', sha, message, stats });
    } catch (e) {
      console.error('[sourcestudio] commit details failed', e);
    }
  }

  /** Fetches the GitHub avatars of the shown commits' authors, when the author column shows pictures. */
  private async loadAvatars(repo: GitRepository): Promise<void> {
    const cols = columns();
    if (!cols.author || cols.authorStyle === 'name') return;
    const avatars = await this.github.avatars(repo, this.commits);
    if (avatars.size && repo === this.repoForData) {
      void this.view?.webview.postMessage({ type: 'avatars', avatars: Object.fromEntries(avatars) });
    }
  }

  dispose(): void {
    if (this.reloadTimer) clearTimeout(this.reloadTimer);
    this.disposables.forEach((d) => d.dispose());
  }
}

function html(webview: vscode.Webview): string {
  const nonce = Array.from({ length: 24 }, () => Math.floor(Math.random() * 36).toString(36)).join('');
  return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https: data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  :root { --row: 22px; --lane: 14px; }
  html, body { margin: 0; padding: 0; height: 100%; }
  body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); overflow-x: hidden; }
  #wrap { position: relative; outline: none; }
  #graph { position: absolute; top: 0; left: 0; pointer-events: none; }
  #graph path { fill: none; stroke-width: 1px; stroke-linecap: round; }
  /* A ring in the background colour around each dot sets it apart from its rails; it takes the dot's colour
     when the row is hovered or selected. Hollow shapes keep the background inside. */
  #graph .halo { fill: var(--vscode-sideBar-background); transition: fill 0.1s; }
  #graph .dot.hot .halo, #graph .dot.sel .halo { fill: var(--c); }
  #graph .hollow { fill: var(--vscode-sideBar-background); }
  .row { display: flex; align-items: center; height: var(--row); line-height: var(--row); white-space: nowrap; cursor: pointer; padding-right: 8px; }
  .row:hover { background: var(--vscode-list-hoverBackground); }
  .row.selected { background: var(--vscode-list-inactiveSelectionBackground); }
  #wrap:focus .row.selected { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
  .spacer { flex: none; }
  .ref { flex: none; max-width: 16em; overflow: hidden; text-overflow: ellipsis; font-size: 0.85em; padding: 0 5px; margin-left: 4px; border-radius: 3px; line-height: 16px; border: 1px solid var(--vscode-badge-background); color: var(--vscode-badge-foreground); background: var(--vscode-badge-background); }
  .ref.head { border-color: var(--vscode-charts-green); background: transparent; color: var(--vscode-charts-green); font-weight: 600; }
  /* VS Code names a theme colour's variable by replacing only the first '.' of its id, giving
     --vscode-sourcestudio-commits.remoteBranchBackground. Try the all-dashes name too, in case that changes. */
  :root {
    --remote-bg: var(--vscode-sourcestudio-commits-remoteBranchBackground, var(--vscode-sourcestudio-commits\\.remoteBranchBackground, #16462D));
    --remote-fg: var(--vscode-sourcestudio-commits-remoteBranchForeground, var(--vscode-sourcestudio-commits\\.remoteBranchForeground, #FFFFFF));
  }
  .ref.remote { background: var(--remote-bg); color: var(--remote-fg); border-color: var(--remote-bg); }
  .ref.other { opacity: 0.75; background: transparent; color: var(--vscode-foreground); border-color: var(--vscode-widget-border, var(--vscode-badge-background)); }
  .ref.tag { background: transparent; color: var(--vscode-charts-yellow); border-color: var(--vscode-charts-yellow); }
  /* The subject and its labels share one box. When space runs out the subject gives way first, down to a few letters;
     labels keep their width (a very long name is cut at 16em, the full names are in the info card) and anything that
     still doesn't fit is clipped inside the box, so it never pushes the columns after it. */
  .line { flex: 0 1 auto; min-width: 0; display: flex; align-items: center; overflow: hidden; }
  .subject { flex: 0 1 auto; min-width: 4em; overflow: hidden; text-overflow: ellipsis; }
  .subject + .ref { margin-left: 8px; }
  .fill { flex: 1 1 0; }
  .subject.unpushed { font-style: italic; }
  .meta { flex: none; opacity: 0.6; margin-left: 10px; font-size: 0.9em; }
  .meta.author { opacity: 1; display: inline-flex; align-items: center; gap: 5px; }
  .meta.author .name { opacity: 0.6; }
  .avatar { flex: none; width: 16px; height: 16px; border-radius: 50%; box-sizing: border-box; }
  .avatar.initials { display: inline-flex; align-items: center; justify-content: center; font-size: 8px; font-weight: 600; line-height: 1; color: #fff; background: hsl(var(--h) 45% 42%); }
  .sha { font-family: var(--vscode-editor-font-family); }
  .more { display: block; width: 100%; margin: 6px 0; padding: 3px; background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: 0; cursor: pointer; }
  .empty { padding: 8px 12px; opacity: 0.7; }
  /* The info card, shown when the pointer rests on a commit. Fixed to the viewport, outside #wrap, so redrawing the
     list leaves it alone. A rotated square on one edge points at the middle of the commit's row. */
  #card {
    position: fixed; z-index: 10; box-sizing: border-box; max-height: calc(100vh - 8px); display: flex; flex-direction: column;
    background: var(--vscode-editorHoverWidget-background); color: var(--vscode-editorHoverWidget-foreground, var(--vscode-foreground));
    border: 1px solid var(--vscode-editorHoverWidget-border); border-radius: 4px; box-shadow: 0 2px 8px var(--vscode-widget-shadow, rgba(0,0,0,0.36));
    opacity: 0; visibility: hidden; transition: opacity 0.1s, visibility 0s 0.1s;
  }
  #card.shown { opacity: 1; visibility: visible; transition: opacity 0.1s; }
  #card.fading { transition: opacity 0.25s, visibility 0s 0.25s; }
  #card::before {
    content: ''; position: absolute; width: 8px; height: 8px; transform: rotate(45deg);
    background: var(--vscode-editorHoverWidget-background); border: 1px solid var(--vscode-editorHoverWidget-border);
  }
  #card.right::before { left: -5px; top: calc(var(--at) - 5px); border-top-color: transparent; border-right-color: transparent; }
  #card.left::before { right: -5px; top: calc(var(--at) - 5px); border-bottom-color: transparent; border-left-color: transparent; }
  #card.below::before { top: -5px; left: calc(var(--at) - 5px); border-bottom-color: transparent; border-right-color: transparent; }
  #card.above::before { bottom: -5px; left: calc(var(--at) - 5px); border-top-color: transparent; border-left-color: transparent; }
  #card section { padding: 6px 10px; }
  #card section + section { border-top: 1px solid var(--vscode-editorHoverWidget-border); }
  #card .head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  #card .head .avatar { width: 20px; height: 20px; font-size: 9px; }
  #card .head .who { font-weight: 600; }
  #card .when { opacity: 0.85; display: inline-flex; align-items: center; gap: 4px; }
  #card .message { margin-top: 6px; white-space: pre-wrap; overflow-wrap: anywhere; overflow-y: auto; max-height: 40vh; }
  #card .message .subject-line { font-weight: 600; }
  #card .ins { color: var(--vscode-gitDecoration-addedResourceForeground, #81b88b); }
  #card .del { color: var(--vscode-gitDecoration-deletedResourceForeground, #c74e39); }
  #card .refs { display: flex; flex-wrap: wrap; gap: 4px; }
  #card .refs .ref { margin-left: 0; flex: none; }
  #card .foot { display: flex; align-items: center; gap: 6px; }
  #card a { color: var(--vscode-textLink-foreground); text-decoration: none; cursor: pointer; display: inline-flex; align-items: center; gap: 4px; }
  #card a:hover { color: var(--vscode-textLink-activeForeground); text-decoration: underline; }
  #card .sep { opacity: 0.5; }
  #card svg.icon { width: 14px; height: 14px; fill: currentColor; flex: none; }
  #card .dim { opacity: 0.6; }
</style>
</head>
<body>
<div id="wrap" tabindex="0"></div>
<div id="card" role="tooltip"></div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  // VS Code's Graph colours, so a theme's or the user's changes to them apply here too.
  const PALETTE = [
    'var(--vscode-scmGraph-foreground1, #FFB000)',
    'var(--vscode-scmGraph-foreground2, #DC267F)',
    'var(--vscode-scmGraph-foreground3, #994F00)',
    'var(--vscode-scmGraph-foreground4, #40B0A6)',
    'var(--vscode-scmGraph-foreground5, #B66DFF)',
  ];
  const CURRENT = 'var(--vscode-scmGraph-historyItemRefColor, var(--vscode-charts-blue, #1A85FF))';
  const UPSTREAM = 'var(--vscode-scmGraph-historyItemRemoteRefColor, var(--vscode-charts-purple, #B180D7))';
  function colour(c) { return c === ${GRAPH_CURRENT} ? CURRENT : c === ${GRAPH_UPSTREAM} ? UPSTREAM : PALETTE[c % PALETTE.length]; }
  const ROW = 22, LANE = 11;
  let rows = [], width = 0, more = false, selected = 0;
  let columns = { author: true, date: true, sha: true, alignText: false, authorStyle: 'avatar' };
  let avatars = {};
  let card = { enabled: true, delay: 2000 }, github = false;
  let selectedSha = null, selectedSubject = null;
  const wrap = document.getElementById('wrap');

  window.addEventListener('message', e => {
    const m = e.data;
    if (m.type === 'columns') { columns = m.columns; render(); return; }
    if (m.type === 'avatars') { Object.assign(avatars, m.avatars); showAvatars(); return; }
    if (m.type === 'details') { onDetails(m); return; }
    if (m.type === 'card') { card = m.card; if (!card.enabled) hideCard(true); render(); return; }
    if (m.type !== 'data') return;
    rows = m.rows; width = m.width; more = m.more; columns = m.columns; Object.assign(avatars, m.avatars || {});
    card = m.card || card; github = !!m.github;
    // After a rewrite SHAs change; follow the commit by sha, then by subject, else keep the index.
    let i = rows.findIndex(r => r.sha === selectedSha);
    if (i < 0 && selectedSubject) i = rows.findIndex(r => r.subject === selectedSubject);
    selected = Math.max(0, Math.min(i >= 0 ? i : selected, rows.length - 1));
    remember();
    render();
  });

  function x(col) { return (col + 1) * LANE; }
  function y(i) { return i * ROW + ROW / 2; }

  /**
   * The path of a rail from row i - 1 to row i, with rounded elbows as in VS Code's Graph: into this row's dot it
   * runs down its lane and then across at the dot's height; out of the row above's dot, across at that dot's
   * height and then down; a lane moving over steps across at the boundary between the rows.
   */
  function rail(s, i) {
    const x1 = x(s.from), y1 = y(i - 1), x2 = x(s.to), y2 = y(i);
    if (x1 === x2) return 'M' + x1 + ' ' + y1 + 'V' + y2;
    const left = x2 < x1, dir = left ? -1 : 1, dx = Math.abs(x2 - x1);
    // Sweep 1 turns clockwise on screen: down into left, or right into down.
    if (s.to === rows[i].col) {
      const r = Math.min(LANE, dx);
      return 'M' + x1 + ' ' + y1 + 'V' + (y2 - r) + 'A' + r + ' ' + r + ' 0 0 ' + (left ? 1 : 0) + ' ' + (x1 + dir * r) + ' ' + y2 + 'H' + x2;
    }
    if (rows[i - 1] && s.from === rows[i - 1].col) {
      const r = Math.min(LANE, dx);
      return 'M' + x1 + ' ' + y1 + 'H' + (x2 - dir * r) + 'A' + r + ' ' + r + ' 0 0 ' + (left ? 0 : 1) + ' ' + x2 + ' ' + (y1 + r) + 'V' + y2;
    }
    const r = Math.min(5, dx / 2), ym = y1 + ROW / 2;
    return 'M' + x1 + ' ' + y1 + 'V' + (ym - r)
      + 'A' + r + ' ' + r + ' 0 0 ' + (left ? 1 : 0) + ' ' + (x1 + dir * r) + ' ' + ym
      + 'H' + (x2 - dir * r)
      + 'A' + r + ' ' + r + ' 0 0 ' + (left ? 0 : 1) + ' ' + x2 + ' ' + (ym + r) + 'V' + y2;
  }

  function age(ts) {
    const s = Math.max(0, Date.now() / 1000 - ts);
    const m = s / 60, h = m / 60, d = h / 24;
    if (m < 1) return 'now'; if (m < 60) return Math.floor(m) + 'm'; if (h < 24) return Math.floor(h) + 'h';
    if (d < 14) return Math.floor(d) + 'd'; if (d < 63) return Math.floor(d / 7) + 'w'; if (d < 365) return Math.floor(d / 30) + 'mo';
    return Math.floor(d / 365) + 'y';
  }

  /** A native tooltip, only when the info card is off: with it on, the card shows all of this and more. */
  function tip(s) { return card.enabled ? '' : ' title="' + esc(s) + '"'; }

  function esc(s) { return s.replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }

  // ---------------------------------------------------------------- authors

  /** Two letters for a picture: the first and last words' initials (Ada Lovelace: AL), else one word's first two. */
  function initials(name) {
    const words = name.split(/[\\s._-]+/).filter(Boolean);
    if (!words.length) return '?';
    const first = Array.from(words[0]), last = Array.from(words[words.length - 1]);
    return (words.length > 1 ? first[0] + last[0] : first.slice(0, 2).join('')).toUpperCase();
  }

  /** A hue from the email (or name), so each author keeps the same colour. */
  function hue(s) {
    let h = 0;
    for (const ch of s) h = (h * 31 + ch.codePointAt(0)) >>> 0;
    return h % 360;
  }

  function picture(r) {
    const key = r.email || r.author;
    const attrs = ' data-email="' + esc(key) + '" data-initials="' + esc(initials(r.author)) + '" style="--h:' + hue(key) + '"';
    return avatars[key]
      ? '<img class="avatar" alt="" src="' + esc(avatars[key]) + '"' + attrs + '>'
      : '<span class="avatar initials"' + attrs + '>' + esc(initials(r.author)) + '</span>';
  }

  function authorCell(r) {
    if (columns.authorStyle === 'name') return '<span class="meta">' + esc(r.author) + '</span>';
    if (columns.authorStyle === 'both') return '<span class="meta author">' + picture(r) + '<span class="name">' + esc(r.author) + '</span></span>';
    return '<span class="meta author"' + tip(r.author) + '>' + picture(r) + '</span>';
  }

  /** Swaps initials for avatars that arrived after the list was drawn, without redrawing it. */
  function showAvatars() {
    wrap.querySelectorAll('.avatar.initials').forEach(el => {
      const url = avatars[el.dataset.email];
      if (!url) return;
      const img = document.createElement('img');
      img.className = 'avatar'; img.alt = ''; img.src = url;
      img.dataset.email = el.dataset.email; img.dataset.initials = el.dataset.initials;
      img.style.cssText = el.style.cssText;
      el.replaceWith(img);
    });
  }

  // An avatar that fails to load (offline, say) falls back to the initials.
  function onAvatarError(e) {
    const img = e.target;
    if (!(img instanceof HTMLImageElement) || !img.classList.contains('avatar')) return;
    delete avatars[img.dataset.email];
    const span = document.createElement('span');
    span.className = 'avatar initials'; span.textContent = img.dataset.initials;
    span.dataset.email = img.dataset.email; span.dataset.initials = img.dataset.initials;
    span.style.cssText = img.style.cssText;
    img.replaceWith(span);
  }
  wrap.addEventListener('error', onAvatarError, true);

  // Local branches use the plain badge, remote branches green, other refs (such as refs/stash) a dimmed outline.
  const REF_CLASS = { head: 'ref head', branch: 'ref', remote: 'ref remote', tag: 'ref tag', other: 'ref other' };
  function refBadge(ref) {
    return '<span class="' + (REF_CLASS[ref.kind] || 'ref') + '">' + esc(ref.name) + '</span>';
  }

  function render() {
    if (!rows.length) {
      wrap.innerHTML = '<div class="empty">No commits</div>';
      return;
    }
    const gw = (width + 1) * LANE;
    let svg = '<svg id="graph" width="' + gw + '" height="' + (rows.length * ROW) + '">';
    rows.forEach((r, i) => {
      for (const s of r.incoming) svg += '<path d="' + rail(s, i) + '" style="stroke:' + colour(s.color) + '"/>';
    });
    rows.forEach((r, i) => {
      const c = colour(r.color);
      const at = ' cx="' + x(r.col) + '" cy="' + y(i) + '"';
      // HEAD: a thick ring. Unpushed: a thin ring. Merge: a ring around a small dot. Otherwise a solid dot.
      let shape, halo;
      if (r.head) {
        halo = 8;
        shape = '<circle class="hollow"' + at + ' r="5" style="stroke:' + c + '" stroke-width="2"/>';
      } else if (r.unpushed) {
        halo = 6;
        shape = '<circle class="hollow"' + at + ' r="3.25" style="stroke:' + c + '" stroke-width="1.5"/>';
      } else if (r.merge) {
        halo = 7;
        shape = '<circle class="hollow"' + at + ' r="4.5" style="stroke:' + c + '" stroke-width="1"/>'
          + '<circle' + at + ' r="2" style="fill:' + c + '"/>';
      } else {
        halo = 6;
        shape = '<circle' + at + ' r="4" style="fill:' + c + '"/>';
      }
      svg += '<g class="dot' + (i === selected ? ' sel' : '') + '" data-i="' + i + '" style="--c:' + c + '">'
        + '<circle class="halo"' + at + ' r="' + halo + '"/>' + shape + '</g>';
    });
    svg += '</svg>';

    let html = svg;
    rows.forEach((r, i) => {
      // Text starts right after the rightmost lane drawn in this row: its dot, the rails coming in from the row
      // above and the rails leaving for the row below. With alignText, after the widest part of the whole graph.
      let reach = r.col;
      for (const s of r.incoming) reach = Math.max(reach, s.from, s.to);
      for (const s of rows[i + 1] ? rows[i + 1].incoming : []) reach = Math.max(reach, s.from, s.to);
      const indent = x(columns.alignText ? width - 1 : reach) + 13;
      const ctx = JSON.stringify({ webviewSection: 'commit', sha: r.sha, preventDefaultContextMenuItems: true }).replace(/"/g, '&quot;');
      html += '<div class="row' + (i === selected ? ' selected' : '') + '" data-i="' + i + '" data-vscode-context="' + ctx + '">'
        + '<span class="spacer" style="width:' + indent + 'px"></span>'
        + '<span class="line"><span class="subject' + (r.unpushed ? ' unpushed' : '') + '"' + tip(r.subject) + '>' + esc(r.subject) + '</span>'
        + r.refs.map(refBadge).join('') + '</span>'
        + '<span class="fill"></span>'
        + (columns.author ? authorCell(r) : '')
        + (columns.date ? '<span class="meta"' + tip(new Date(r.date * 1000).toLocaleString()) + '>' + age(r.date) + '</span>' : '')
        + (columns.sha ? '<span class="meta sha">' + r.short + '</span>' : '')
        + '</div>';
    });
    if (more) html += '<button class="more" id="more">Load more…</button>';
    wrap.innerHTML = html;
    hot = null; // the old graph is gone; the next mouse move finds the hovered row again
    const sel = wrap.querySelector('.row.selected');
    if (sel) sel.scrollIntoView({ block: 'nearest' });
    refreshCard();
  }

  function remember() {
    const r = rows[selected];
    selectedSha = r ? r.sha : null;
    selectedSubject = r ? r.subject : null;
  }

  function select(i) {
    selected = Math.max(0, Math.min(i, rows.length - 1));
    remember();
    wrap.querySelectorAll('.row').forEach((el, j) => el.classList.toggle('selected', j === selected));
    wrap.querySelectorAll('#graph .dot').forEach((el, j) => el.classList.toggle('sel', j === selected));
    const sel = wrap.querySelector('.row.selected');
    if (sel) sel.scrollIntoView({ block: 'nearest' });
  }

  function cmd(command) {
    const r = rows[selected];
    if (r) vscode.postMessage({ type: 'command', command, sha: r.sha });
  }

  wrap.addEventListener('click', e => {
    if (e.target.id === 'more') { vscode.postMessage({ type: 'loadMore' }); return; }
    const row = e.target.closest('.row');
    if (!row) return;
    select(Number(row.dataset.i));
    cmd('sourcestudio.showCommit');
  });
  let hot = null;
  function setHot(i) {
    const el = i === null ? null : wrap.querySelector('#graph .dot[data-i="' + i + '"]');
    if (el === hot) return;
    if (hot) hot.classList.remove('hot');
    hot = el;
    if (hot) hot.classList.add('hot');
  }
  wrap.addEventListener('mouseover', e => {
    const row = e.target.closest('.row');
    setHot(row ? Number(row.dataset.i) : null);
  });
  wrap.addEventListener('mouseleave', () => setHot(null));

  wrap.addEventListener('contextmenu', e => {
    const row = e.target.closest('.row');
    if (row) select(Number(row.dataset.i));
  });

  const KEYS = {
    'ArrowDown': () => select(selected + 1), 'j': () => select(selected + 1),
    'ArrowUp': () => select(selected - 1), 'k': () => select(selected - 1),
    'PageDown': () => select(selected + 20), 'PageUp': () => select(selected - 20),
    'Home': () => select(0), 'End': () => select(rows.length - 1),
    'Enter': () => cmd('sourcestudio.showCommit'),
    ' ': () => cmd('sourcestudio.checkoutCommit'),
    'n': () => cmd('sourcestudio.branchFromCommit'),
    'c': () => cmd('sourcestudio.cherryPick'),
    't': () => cmd('sourcestudio.revertCommit'),
    'g': () => cmd('sourcestudio.resetToCommit'),
    'y': () => cmd('sourcestudio.copySha'),
    'o': () => cmd('sourcestudio.openOnGitHub'),
    's': () => cmd('sourcestudio.squashCommit'),
    'f': () => cmd('sourcestudio.fixupCommit'),
    'r': () => cmd('sourcestudio.rewordCommit'),
    'd': () => cmd('sourcestudio.dropCommit'),
    'e': () => cmd('sourcestudio.editCommit'),
    'J': () => cmd('sourcestudio.moveCommitDown'),
    'K': () => cmd('sourcestudio.moveCommitUp'),
    'A': () => vscode.postMessage({ type: 'command', command: 'sourcestudio.amendCommit' }),
    'z': () => vscode.postMessage({ type: 'command', command: 'sourcestudio.undo' }),
    'Z': () => vscode.postMessage({ type: 'command', command: 'sourcestudio.redo' }),
    'a': () => vscode.postMessage({ type: 'toggleAll' }),
    'b': () => vscode.postMessage({ type: 'command', command: 'sourcestudio.chooseCommitsBranches' }),
    '?': () => vscode.postMessage({ type: 'command', command: 'sourcestudio.showKeymap' }),
    '1': () => vscode.postMessage({ type: 'focusView', id: 'sourcestudio.repos' }),
    '2': () => vscode.postMessage({ type: 'focusView', id: 'sourcestudio.files' }),
    '3': () => vscode.postMessage({ type: 'focusView', id: 'sourcestudio.branches' }),
    '4': () => vscode.postMessage({ type: 'focusView', id: 'sourcestudio.worktrees' }),
    '6': () => vscode.postMessage({ type: 'focusView', id: 'sourcestudio.stashes' }),
  };
  wrap.addEventListener('keydown', e => {
    hideCard(true);
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const fn = KEYS[e.key];
    if (fn) { e.preventDefault(); fn(); }
  });

  // ---------------------------------------------------------------- info card
  //
  // Like VS Code's Graph: nothing until the pointer has rested on a commit for card.delay ms. Once the card is up it
  // follows the pointer from commit to commit at once, and stays while the pointer is on it so its links can be
  // clicked. It fades out shortly after the pointer leaves both the list and the card.

  const cardEl = document.getElementById('card');
  const details = {};          // sha: { message, stats } once fetched
  const requested = new Set(); // shas asked for, to ask only once
  let mouse = null;            // last pointer position over the list, in viewport coordinates
  let restTimer = null, hideTimer = null;
  let cardSha = null, cardX = null, cardSide = null, overCard = false;
  const HIDE_AFTER = 300, GAP = 14, MARGIN = 4, MAX_WIDTH = 440;

  const ICONS = {
    clock: '<svg class="icon" viewBox="0 0 16 16"><path d="M8 1.5a6.5 6.5 0 1 1 0 13 6.5 6.5 0 0 1 0-13zm0 1a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM7.5 4h1v3.79l2.35 2.36-.7.7L7.5 8.21V4z"/></svg>',
    commit: '<svg class="icon" viewBox="0 0 16 16"><path d="M8 5a3 3 0 0 1 2.96 2.5H15v1h-4.04a3 3 0 0 1-5.92 0H1v-1h4.04A3 3 0 0 1 8 5zm0 1a2 2 0 1 0 0 4 2 2 0 0 0 0-4z"/></svg>',
    copy: '<svg class="icon" viewBox="0 0 16 16"><path d="M4 4V2.5A1.5 1.5 0 0 1 5.5 1h7A1.5 1.5 0 0 1 14 2.5v7a1.5 1.5 0 0 1-1.5 1.5H11v1.5A1.5 1.5 0 0 1 9.5 14h-7A1.5 1.5 0 0 1 1 12.5v-7A1.5 1.5 0 0 1 2.5 4H4zm1 0h4.5A1.5 1.5 0 0 1 11 5.5V10h1.5a.5.5 0 0 0 .5-.5v-7a.5.5 0 0 0-.5-.5h-7a.5.5 0 0 0-.5.5V4zM2.5 5a.5.5 0 0 0-.5.5v7a.5.5 0 0 0 .5.5h7a.5.5 0 0 0 .5-.5v-7a.5.5 0 0 0-.5-.5h-7z"/></svg>',
    github: '<svg class="icon" viewBox="0 0 16 16"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z"/></svg>',
  };

  const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  function ago(ts) {
    const s = Math.round(ts - Date.now() / 1000), a = Math.abs(s);
    if (a < 60) return relative.format(s, 'second');
    if (a < 3600) return relative.format(Math.round(s / 60), 'minute');
    if (a < 86400) return relative.format(Math.round(s / 3600), 'hour');
    if (a < 86400 * 30) return relative.format(Math.round(s / 86400), 'day');
    if (a < 86400 * 365) return relative.format(Math.round(s / (86400 * 30)), 'month');
    return relative.format(Math.round(s / (86400 * 365)), 'year');
  }
  const longDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'long', timeStyle: 'short' });

  function plural(n, one) { return n + ' ' + one + (n === 1 ? '' : 's'); }

  function cardHtml(r) {
    const d = details[r.sha];
    const message = d ? d.message : r.subject;
    const nl = message.indexOf('\\n');
    const subject = nl < 0 ? message : message.slice(0, nl), body = nl < 0 ? '' : message.slice(nl);
    let stats = '<span class="dim">…</span>';
    if (d) {
      const s = d.stats;
      stats = s.files === 0 ? '<span class="dim">No changes</span>'
        : plural(s.files, 'file') + ' changed'
          + (s.insertions ? ', <span class="ins">' + plural(s.insertions, 'insertion') + '(+)</span>' : '')
          + (s.deletions ? ', <span class="del">' + plural(s.deletions, 'deletion') + '(-)</span>' : '');
    }
    return '<section>'
        + '<div class="head">' + picture(r) + '<span class="who">' + esc(r.author) + '</span>'
        + '<span class="when">' + ICONS.clock + esc(ago(r.date)) + ' (' + esc(longDate.format(new Date(r.date * 1000))) + ')</span></div>'
        + '<div class="message"><span class="subject-line">' + esc(subject) + '</span>' + esc(body) + '</div>'
      + '</section>'
      + '<section>' + stats + '</section>'
      + (r.refs.length ? '<section class="refs">' + r.refs.map(refBadge).join('') + '</section>' : '')
      + '<section class="foot">'
        + '<a data-act="show" title="Show the changes in this commit">' + ICONS.commit + '<span class="sha">' + r.short + '</span></a>'
        + '<a data-act="copy" title="Copy the commit hash">' + ICONS.copy + '</a>'
        + (github ? '<span class="sep">|</span><a data-act="github">' + ICONS.github + 'Open on GitHub</a>' : '')
      + '</section>';
  }

  /** The row under the pointer, if any. */
  function rowAt(p) {
    const el = p && document.elementFromPoint(p.x, p.y);
    const row = el && el.closest ? el.closest('.row') : null;
    return row && wrap.contains(row) ? row : null;
  }

  function showCard(row) {
    const r = rows[Number(row.dataset.i)];
    if (!r) return;
    clearTimeout(hideTimer); hideTimer = null;
    const fresh = !cardEl.classList.contains('shown');
    if (r.sha !== cardSha || fresh) {
      cardSha = r.sha;
      cardEl.innerHTML = cardHtml(r);
      if (!details[r.sha] && !requested.has(r.sha)) { requested.add(r.sha); vscode.postMessage({ type: 'details', sha: r.sha }); }
    }
    place(row, fresh);
    cardEl.classList.remove('fading');
    cardEl.classList.add('shown');
  }

  /**
   * Puts the card beside the row, its pointer on the row's middle: to the right of the pointer, else to its left,
   * else (a narrow view) below the row, else above it. While the card stays up it keeps its side and x, moving only
   * up and down with the hovered row, so the pointer can travel across to it.
   */
  function place(row, fresh) {
    const vw = document.documentElement.clientWidth, vh = window.innerHeight;
    const rect = row.getBoundingClientRect(), mid = rect.top + rect.height / 2;
    const width = Math.min(MAX_WIDTH, vw - 2 * MARGIN);
    cardEl.style.width = width + 'px';
    if (fresh || !cardSide) {
      const px = mouse ? mouse.x : rect.left + 40;
      if (px + GAP + width <= vw - MARGIN) { cardSide = 'right'; cardX = px + GAP; }
      else if (px - GAP - width >= MARGIN) { cardSide = 'left'; cardX = px - GAP - width; }
      else { cardSide = mid < vh / 2 ? 'below' : 'above'; cardX = Math.max(MARGIN, Math.min(px - 40, vw - width - MARGIN)); }
    }
    cardEl.className = 'shown ' + cardSide;
    const h = cardEl.offsetHeight;
    let top, at;
    if (cardSide === 'right' || cardSide === 'left') {
      // The pointer sits level with the card's first line, as in the Graph, unless the card has to move to fit.
      top = Math.max(MARGIN, Math.min(mid - 16, vh - h - MARGIN));
      at = Math.max(10, Math.min(mid - top, h - 10));
    } else {
      top = cardSide === 'below' ? rect.bottom + 7 : rect.top - 7 - h;
      at = Math.max(12, Math.min((mouse ? mouse.x : cardX + 40) - cardX, width - 12));
    }
    cardEl.style.left = cardX + 'px';
    cardEl.style.top = top + 'px';
    cardEl.style.setProperty('--at', at + 'px');
  }

  function hideCard(now) {
    clearTimeout(restTimer); restTimer = null;
    if (!cardEl.classList.contains('shown')) return;
    if (now) { clearTimeout(hideTimer); hideTimer = null; cardEl.className = ''; cardSha = null; cardSide = null; return; }
    if (hideTimer) return;
    hideTimer = setTimeout(() => {
      hideTimer = null; cardSha = null; cardSide = null;
      cardEl.className = 'fading';
    }, HIDE_AFTER);
  }

  /** After the pointer moves or the list scrolls: follow the row under the pointer, or start waiting for it to rest. */
  function track() {
    if (!card.enabled || overCard) return;
    const row = rowAt(mouse);
    if (cardEl.classList.contains('shown')) {
      if (row) showCard(row); else hideCard(false);
      return;
    }
    clearTimeout(restTimer);
    restTimer = row ? setTimeout(() => { restTimer = null; const r = rowAt(mouse); if (r) showCard(r); }, card.delay) : null;
  }

  /** After a redraw: the card stays on its commit if that's still shown, else it goes. */
  function refreshCard() {
    if (!cardEl.classList.contains('shown')) return;
    const i = rows.findIndex(r => r.sha === cardSha);
    const row = i >= 0 ? wrap.querySelector('.row[data-i="' + i + '"]') : null;
    if (row) { cardSha = null; showCard(row); } else hideCard(true);
  }

  function onDetails(m) {
    details[m.sha] = { message: m.message, stats: m.stats };
    if (m.sha !== cardSha || !cardEl.classList.contains('shown')) return;
    const i = rows.findIndex(r => r.sha === m.sha);
    const row = i >= 0 ? wrap.querySelector('.row[data-i="' + i + '"]') : null;
    if (row) { cardSha = null; showCard(row); }
  }

  wrap.addEventListener('mousemove', e => { mouse = { x: e.clientX, y: e.clientY }; track(); });
  wrap.addEventListener('mouseleave', () => { clearTimeout(restTimer); restTimer = null; hideCard(false); });
  window.addEventListener('scroll', () => { if (mouse) track(); }, { passive: true });
  wrap.addEventListener('mousedown', () => { clearTimeout(restTimer); restTimer = null; });
  wrap.addEventListener('contextmenu', () => hideCard(true));
  window.addEventListener('blur', () => hideCard(true));

  cardEl.addEventListener('mouseenter', () => { overCard = true; clearTimeout(hideTimer); hideTimer = null; });
  cardEl.addEventListener('mouseleave', e => {
    overCard = false;
    // Back onto the list: the next mouse move there moves the card to that commit. Anywhere else: fade out.
    if (!wrap.contains(e.relatedTarget)) hideCard(false);
  });
  cardEl.addEventListener('error', onAvatarError, true);
  cardEl.addEventListener('click', e => {
    const a = e.target.closest('a[data-act]');
    if (!a || !cardSha) return;
    const command = { show: 'sourcestudio.showCommit', copy: 'sourcestudio.copySha', github: 'sourcestudio.openOnGitHub' }[a.dataset.act];
    vscode.postMessage({ type: 'command', command, sha: cardSha });
  });

  vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
}
