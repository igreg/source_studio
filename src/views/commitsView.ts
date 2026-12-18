import * as vscode from 'vscode';
import { GRAPH_CURRENT, GRAPH_UPSTREAM, GraphColor, layoutGraph } from '../git/graph';
import { GitHubService } from '../github/githubService';
import { GitRepository } from '../git/repository';
import { Commit } from '../git/types';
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

/** What the webview sends back. */
type InMessage =
  | { type: 'ready' }
  | { type: 'command'; command: string; sha?: string }
  | { type: 'loadMore' }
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
      });
      return;
    }
    const sel = this.selection(repo);
    const revs = this.revisions(repo, sel);
    const labelled = this.labelledRefs(repo, revs);
    const showTags = vscode.workspace.getConfiguration('sourcestudio.commits').get<boolean>('showTags', true);
    const [commits, unpushed] = await Promise.all([
      repo.log({ all: revs.all, refs: revs.refs, limit: this.limit + 1 }),
      repo.unpushed(),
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
  .ref { flex: none; font-size: 0.85em; padding: 0 5px; margin-right: 4px; border-radius: 3px; line-height: 16px; border: 1px solid var(--vscode-badge-background); color: var(--vscode-badge-foreground); background: var(--vscode-badge-background); }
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
  .subject { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; }
  .subject.unpushed { font-style: italic; }
  .meta { flex: none; opacity: 0.6; margin-left: 10px; font-size: 0.9em; }
  .meta.author { opacity: 1; display: inline-flex; align-items: center; gap: 5px; }
  .meta.author .name { opacity: 0.6; }
  .avatar { flex: none; width: 16px; height: 16px; border-radius: 50%; box-sizing: border-box; }
  .avatar.initials { display: inline-flex; align-items: center; justify-content: center; font-size: 8px; font-weight: 600; line-height: 1; color: #fff; background: hsl(var(--h) 45% 42%); }
  .sha { font-family: var(--vscode-editor-font-family); }
  .more { display: block; width: 100%; margin: 6px 0; padding: 3px; background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: 0; cursor: pointer; }
  .empty { padding: 8px 12px; opacity: 0.7; }
</style>
</head>
<body>
<div id="wrap" tabindex="0"></div>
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
  let selectedSha = null, selectedSubject = null;
  const wrap = document.getElementById('wrap');

  window.addEventListener('message', e => {
    const m = e.data;
    if (m.type === 'columns') { columns = m.columns; render(); return; }
    if (m.type === 'avatars') { Object.assign(avatars, m.avatars); showAvatars(); return; }
    if (m.type !== 'data') return;
    rows = m.rows; width = m.width; more = m.more; columns = m.columns; Object.assign(avatars, m.avatars || {});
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
    return '<span class="meta author" title="' + esc(r.author) + '">' + picture(r) + '</span>';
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
  wrap.addEventListener('error', e => {
    const img = e.target;
    if (!(img instanceof HTMLImageElement) || !img.classList.contains('avatar')) return;
    delete avatars[img.dataset.email];
    const span = document.createElement('span');
    span.className = 'avatar initials'; span.textContent = img.dataset.initials;
    span.dataset.email = img.dataset.email; span.dataset.initials = img.dataset.initials;
    span.style.cssText = img.style.cssText;
    img.replaceWith(span);
  }, true);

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
        + r.refs.map(refBadge).join('')
        + '<span class="subject' + (r.unpushed ? ' unpushed' : '') + '" title="' + esc(r.subject) + '">' + esc(r.subject) + '</span>'
        + (columns.author ? authorCell(r) : '')
        + (columns.date ? '<span class="meta" title="' + new Date(r.date * 1000).toLocaleString() + '">' + age(r.date) + '</span>' : '')
        + (columns.sha ? '<span class="meta sha">' + r.short + '</span>' : '')
        + '</div>';
    });
    if (more) html += '<button class="more" id="more">Load more…</button>';
    wrap.innerHTML = html;
    hot = null; // the old graph is gone; the next mouse move finds the hovered row again
    const sel = wrap.querySelector('.row.selected');
    if (sel) sel.scrollIntoView({ block: 'nearest' });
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
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const fn = KEYS[e.key];
    if (fn) { e.preventDefault(); fn(); }
  });

  vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
}
