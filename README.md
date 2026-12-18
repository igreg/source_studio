# Source Studio

**lazygit-style source control for VS Code.** Keyboard-driven staging, branches, worktrees, stashes, a commit graph, interactive rebase, blame, undo and GitHub pull requests — across every repository in your workspace, without leaving the editor.

If you've ever kept a terminal open just to run `lazygit`, this is that workflow inside VS Code: six focused panels, single-key actions, and diffs that open in the editor you're already looking at.

![Panel](media/panel.png)

## Highlights

- **Multiple repositories, one panel.** Every repo in the workspace is found automatically (including nested ones). Pick the active repo and every view follows it. The activity-bar badge shows the total number of changes.
- **Stage like lazygit.** Every changed file shows lazygit's two status letters, staged in green and unstaged in red, and its name is coloured by how much of it is staged. `space` toggles a file or a whole folder, `a` stages everything. Open any file and stage, unstage or discard individual lines and hunks straight from the diff editor.
- **A real commit panel.** Subject and description, 50/72 counter, amend, `--no-verify`, sign-off, commit & push. Pre-filled from your commit template (`commit.template`, `.gitmessage`, or a PR template) and the ticket key in your branch name.
- **Commit graph with history rewriting.** Squash, fixup, reword, drop, reorder and edit commits with one key each. Cherry-pick, revert, reset, branch from any commit.
- **Undo.** `z` walks the reflog to undo the last commit, rebase, reset, checkout or merge; `Z` redoes. A reflog browser is there for anything deeper.
- **Branches, worktrees and stashes** as first-class views with checkout, create, delete, rename, rebase-onto, merge-into, fast-forward, upstream, switch worktree, apply/pop/drop stash.
- **Conflicts handled.** When a rebase, merge, cherry-pick or stash-apply stops on conflicts, the Files view lists them. Click one to resolve it in VS Code's 3-way merge editor, mark it resolved, then Continue or Abort from the toolbar.
- **Blame** per file (gutter annotations) or for the current line, with hover cards linking to the commit.
- **GitHub built in.** Branches show their open pull request and CI status. `o` opens a branch's PR, or pushes the branch and opens the compare page to create one. Open or copy a GitHub link for any branch, commit, file or selected lines. Works with GitHub Enterprise Server too.

## The panels

Press `1`–`6` from any Source Studio view to jump between them, `?` to see the keymap.

| # | View | What it shows |
|---|---|---|
| 1 | **Repositories** | Every repo with its branch, ahead/behind and change count. Click to make it active. |
| 2 | **Files** | Every changed file once, nested by folder, with its status letters. Click a file for its diff, double-click to keep the diff open. Follows the active editor. |
| 3 | **Branches** | Local branches by recency (current pinned), remotes grouped by name. Branches with an open GitHub PR show its number and check status. |
| 4 | **Worktrees** | Every worktree of the active repo; switch, create, remove, prune. |
| 5 | **Commits** | The graph for the checked-out branch, all branches (`a`), or the branches you choose (`b`, or the branch button in the title bar). The choice is shown after the panel title. The graph is drawn like VS Code's Graph view: a thick ring marks the checked-out commit, a thin ring an unpushed one and a ring with a dot a merge; the checked-out branch's lane is blue, its upstream's purple, and other lanes take VS Code's graph colours in turn (`scmGraph.foreground1` to `5`). Remote branch labels are green (theme colours `sourcestudio.commits.remoteBranchBackground` and `sourcestudio.commits.remoteBranchForeground`). Rest the pointer on a commit for an info card with its full message, changes and links. |
| 6 | **Stashes** | Click to see a stash's contents. |

![File Diff](media/file_diff.png)

### The Files view

Each file shows the two status letters from `git status --short`, as lazygit does: the first is the staged change, in green, the second the unstaged change, in red. `MM` is a modified file with part of its changes staged, `M ` is fully staged, ` M` not staged at all, `??` untracked and `UU` conflicted.

File names are green when everything in them is staged, yellow when only part is, red when conflicted, and plain otherwise. Folders follow the same rule for the files under them. The colours are theme colours you can change in `workbench.colorCustomizations`: `sourcestudio.files.stagedForeground`, `sourcestudio.files.partiallyStagedForeground` and `sourcestudio.files.conflictedForeground`.

- **Click** a file for its diff (HEAD ↔ working tree) in a preview tab, keeping the focus in the view. **Double-click** to keep the diff open in a tab of its own. `enter` opens the diff too.
- **`space`** stages the selected files or folders if any of their changes are unstaged, and unstages them otherwise. The row stays where it is, so you can keep pressing `space`.
- **`d`** discards unstaged changes and untracked files. Staged changes are kept.
- The view **follows the active editor**, selecting the file you're looking at. Turn this off with `sourcestudio.files.autoReveal`.

Prefer separate sections for conflicts, staged, unstaged and untracked files, with checkboxes? Use the **Group by Status** button in the view's title bar, or set `sourcestudio.files.layout` to `grouped`.

## Keymap

Keys work while a Source Studio view has focus and don't interfere with the editor.

**Everywhere**

| Key | Action |
|---|---|
| `c` | Commit (opens the commit panel) |
| `C` | Commit staged files with a generated message (see below) |
| `alt+shift+c` | Generate a commit message and review it in the commit panel |
| `P` / `p` / `f` | Push / Pull / Fetch |
| `z` / `Z` | Undo / Redo (reflog-based) |
| `?` | Keymap |

**Files**

| Key | Action |
|---|---|
| `space` | Stage / unstage selection |
| `enter` | Open the diff |
| `a` | Stage all |
| `d` | Discard unstaged changes |
| `s` | Stash (all / staged / with untracked) |
| `A` | Amend HEAD with staged changes |
| `R` | Refresh |

**Branches**

| Key | Action |
|---|---|
| `space` | Checkout (remote branches get a tracking branch) |
| `n` | New branch from selected |
| `d` | Delete (offers force-delete; confirms remote deletes) |
| `R` | Rename |
| `r` | Rebase current branch onto selected |
| `M` | Merge selected into current |
| `u` | Set upstream |
| `o` | Open pull request (or create one on GitHub) |

**Commits**

| Key | Action |
|---|---|
| `j` / `k`, `Enter` | Move, show diff |
| `space` | Checkout commit (detached) |
| `n` | New branch at commit |
| `c` / `t` | Cherry-pick / Revert |
| `g` | Reset to commit (soft / mixed / hard) |
| `s` / `f` | Squash / fixup into parent |
| `r` / `d` / `e` | Reword / Drop / Edit (pause rebase) |
| `J` / `K` | Move commit down / up |
| `y` | Copy SHA |
| `o` | Open commit on GitHub |
| `a` | Toggle all branches |
| `b` | Choose which branches to show |

**Worktrees** — `space` switch, `n` new, `d` remove. **Stashes** — `space` apply, `g` pop, `d` drop, `n` new.

**In a diff editor**

| Key | Action |
|---|---|
| `alt+s` / `alt+h` | Stage selected lines / hunk |
| `alt+u` / `alt+shift+h` | Unstage selected lines / hunk (in the HEAD ↔ Index diff) |
| right-click | Discard selected lines / hunk |

**In any editor** — `alt+b` toggles file blame; `alt+g` opens the current line (or selection) on GitHub; right-click for line blame and to copy a GitHub link.

![Commit Dialog](media/commit_dialog.png)

## Commit panel

`c` opens a tab with a subject line, description, and toggles for amend, `--no-verify` and sign-off. `⌘/Ctrl+Enter` commits, `⌘/Ctrl+Shift+Enter` commits and pushes. Lines starting with `#` are stripped, so comment-style templates work as they do in a terminal. Drafts are kept per repository until you commit.

The description is pre-filled from, in order: git's `commit.template`, then the files in `sourcestudio.commit.templateFiles` (defaults cover `.gitmessage` and the common `pull_request_template.md` locations). The subject is seeded from the ticket key in the branch name, e.g. `feature/PLA-123-thing` → `PLA-123: `.

### Generated commit messages

Source Studio reuses VS Code's own commit message generation: the **Generate Commit Message** (sparkle) button that GitHub Copilot, or a community extension such as Claude Commit, adds to the Source Control view. There's nothing to set up beyond having one installed.

- **The sparkle button at the end of the subject field** fills the subject and description with a generated message, replacing what's there. Click it again to regenerate.
- **`C`** (or **Commit Staged with Generated Message**, the sparkle button in the Files view) generates a message for the staged files and opens it in the commit panel, to edit or commit with `⌘/Ctrl+Enter`. If nothing is staged, you're offered Stage All first. Set `sourcestudio.commit.confirmGeneratedMessage` to `false` to have `C` commit straight away.
- **`alt+shift+c`** (**Generate Commit Message and Review**) always opens the message in the commit panel, whatever that setting says.

Lines starting with `#` are kept in a generated message, rather than stripped as template comments.

If more than one generator is installed, you're asked once which to use; the answer is saved in `sourcestudio.commit.messageGenerator`. **Source Studio: Choose Commit Message Generator** changes it. The generator runs as if you had clicked its button: it shows its own progress and errors, and reads the changes itself (most use the staged changes, or every change when nothing is staged). It writes into the Source Control commit box, which Source Studio reads and then puts back as it was. This needs VS Code's built-in Git extension to be enabled.

## Resolving conflicts

When a rebase, merge, cherry-pick, revert or stash apply stops on conflicts, the files appear in the Files view, marked `UU` in red (under **Conflicts** in the grouped layout).

- **Click a conflicted file** to open it in VS Code's 3-way merge editor, with Current and Incoming labeled by branch and commit. To edit the conflict markers by hand instead, use **Open File**.
- **Mark Resolved** (the check button in the merge editor's title bar, or inline in Files) stages the file. From the merge editor it asks first if conflicts are still unhandled. From Files it warns if the file still contains conflict markers.
- **Accept Current / Accept Incoming** (right-click a file or folder, or the Conflicts group in the grouped layout) resolves whole files to one side. This discards the other side's changes, so it asks first.
- **Deleted on one side:** when one side deleted the file and the other changed it, clicking it asks whether to keep the file or delete it.

When no conflicts are left, use **Continue** in the Files or Branches toolbar to finish the operation, or **Abort** to undo it.

The merge editor is VS Code's own and is opened through the same internal command the built-in Git extension uses. While the built-in Git extension is enabled, its own **Complete Merge** button also appears in the merge editor; it stages the file too, but then switches to VS Code's Source Control view.

## GitHub

When the active repository's remote (`origin` by default) points at GitHub, Source Studio adds pull request and CI status on top of the git views. It signs in with VS Code's built-in GitHub account, so there is no token to manage. If you aren't signed in, a **Sign in to GitHub** button appears in the Branches toolbar.

**Pull requests in Branches.** A branch with an open PR shows its number next to it, e.g. `#42 ✓` or `#57 draft ●`. Hover for the PR title and author, with a link to the PR. The check glyph combines GitHub Actions, check runs and commit statuses: `✓` passed, `✗` failed, `●` still running. The current branch shows its check status even without a PR.

**Open or create a PR.** Press `o` on a branch, or click the pull-request icon:

- If the branch has an open PR, it opens in the browser.
- If the branch isn't on the remote yet, Source Studio offers to push it (setting upstream) first.
- If it has unpushed commits, you can push first or open anyway.
- Then it opens GitHub's compare page against the repository's default branch, ready to create the PR.

Right-click a branch with a PR to copy its URL.

**Open on GitHub.** Jump to the GitHub page for whatever you're looking at:

| From | Opens |
|---|---|
| Branches (right-click) | The branch's tree |
| Commits (`o` or right-click) | The commit |
| Files (right-click) | The file at the current `HEAD` commit |
| Editor (`alt+g` or right-click) | The file at `HEAD`, with the current line or selected lines highlighted |

**Copy GitHub URL** (right-click in Commits or an editor) copies the same link instead of opening it. Links use the `HEAD` commit SHA, so they stay stable but only resolve once that commit is pushed.

**GitHub Enterprise Server.** Hosts set in VS Code's `github-enterprise.uri` are recognized automatically and sign in through VS Code's GitHub Enterprise account. Add any other hostnames to `sourcestudio.github.enterpriseHosts`.

### Notes

- PR and check data is cached for a minute and refreshed when the repository changes, so the views don't hammer the API.
- Sign-in requests the `repo` scope. GitHub needs it to read pull requests and checks on private repositories.
- PRs opened from forks aren't matched to local branches.
- Set `sourcestudio.github.enabled` to `false` to turn PR and check status off.

## Settings

| Setting | Default | Purpose |
|---|---|---|
| `sourcestudio.gitPath` | `git` | Path to the git executable |
| `sourcestudio.scanDepth` | `3` | How deep to look for repositories under each workspace folder |
| `sourcestudio.ignoredFolders` | `node_modules`, `dist`, … | Folders skipped while scanning |
| `sourcestudio.showRepositoryInTitles` | `true` | Show the active repository's name after each panel's title |
| `sourcestudio.files.layout` | `tree` | `tree`: every changed file once, with status letters. `grouped`: sections for conflicts, staged, unstaged and untracked files, with checkboxes |
| `sourcestudio.files.autoReveal` | `true` | Select the active editor's file in the Files view |
| `sourcestudio.commits.alignText` | `false` | Line up commit text after the widest part of the graph, instead of right after each row's own lanes |
| `sourcestudio.commits.showTags` | `true` | Show tag labels in the Commits view (also the tag button in its title bar) |
| `sourcestudio.commits.refLabels` | `selected` | Label only the shown branches and their upstreams, or `all` to label every branch |
| `sourcestudio.commits.authorStyle` | `avatar` | Show authors as a picture (GitHub avatar, else initials), their name, or both |
| `sourcestudio.commits.columns.author` | `true` | Show the author column in the Commits view. The author button in its title bar cycles through pictures, names and hidden |
| `sourcestudio.commits.hoverCard` | `true` | Show an info card when the pointer rests on a commit: author, date, full message, changes, labels, and links to open, copy or view it on GitHub |
| `sourcestudio.commits.hoverCardDelay` | `2000` | How long (ms) the pointer must rest on a commit before its info card appears |
| `sourcestudio.commits.columns.date` | `true` | Show the commit age in the Commits view (hover for the full date) |
| `sourcestudio.commits.columns.sha` | `true` | Show the short commit hash in the Commits view |
| `sourcestudio.commit.templateFiles` | `.gitmessage`, `pull_request_template.md`, … | Commit-template files to try, relative to the repo root |
| `sourcestudio.commit.branchPrefixPattern` | `(?:^\|/)([A-Z][A-Z0-9]+-\d+)` | Regex that pulls a ticket key from the branch name (empty to disable) |
| `sourcestudio.commit.branchPrefixFormat` | `{match}: ` | How the key is inserted into the subject |
| `sourcestudio.commit.messageGenerator` | `""` | Command ID of the commit message generator to use (empty: detect, or ask once) |
| `sourcestudio.commit.confirmGeneratedMessage` | `true` | Open the generated message in the commit panel instead of committing straight away |
| `sourcestudio.github.enabled` | `true` | Show pull request and check status for branches |
| `sourcestudio.github.remote` | `origin` | Which remote to treat as the GitHub repository |
| `sourcestudio.github.enterpriseHosts` | `[]` | Extra GitHub Enterprise hostnames to treat as GitHub |

## Requirements

- VS Code 1.90 or newer
- git 2.35 or newer on your PATH (for `stash --staged` and `switch`)
- Optional: a GitHub (or GitHub Enterprise Server) account signed in to VS Code, for pull request and check status

Source Studio runs git directly; it doesn't replace or disable VS Code's built-in Git support, and the two coexist.

## Safety

Destructive actions — discard, drop, hard reset, force-delete, remote-branch delete — always ask first. History rewrites run with `--autostash`, so a dirty working tree is stashed and restored around them. Nearly everything can be reversed with `z`.

## Feedback

Bugs and ideas: [github.com/eventtemple/source_studio/issues](https://github.com/eventtemple/source_studio/issues).

## Contributing

```sh
git clone https://github.com/eventtemple/source_studio
cd source_studio && npm install
npm run watch        # rebuild on save
# F5 in VS Code → "Run Extension"
npm run typecheck    # tsc --noEmit
npm run package      # build a .vsix
npm run install-local -- --profile Work   # build and install it into your VS Code (profile optional)
```

The code is plain TypeScript bundled with esbuild: `src/git/` wraps git and parses its porcelain output, `src/views/` holds the six panels, `src/commands/` the actions, `src/blame/` the annotations, and `src/github/` the GitHub API client and PR/check cache. See `CHANGELOG.md` for release notes.
