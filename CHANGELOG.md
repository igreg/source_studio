# Changelog

## Unreleased

- Files view: a new tree layout, now the default, lists every changed file once with lazygit-style status letters (staged in green, unstaged in red) and names coloured by how much of each file is staged
- `space` in the tree layout stages a file or folder if any of it is unstaged, and unstages it otherwise; the row keeps its place, so `space` can be pressed again straight away
- `d` in the tree layout discards unstaged changes only and keeps staged ones
- Click a file for a preview diff with the focus kept in the view, double-click to keep the diff open in its own tab, `enter` to open it from the keyboard
- The Files view selects the file in the active editor
- New settings: `sourcestudio.files.layout` (`tree` or `grouped`, also switched from the view's title bar) and `sourcestudio.files.autoReveal`
- New theme colours: `sourcestudio.files.stagedForeground`, `sourcestudio.files.partiallyStagedForeground`, `sourcestudio.files.conflictedForeground`
- Generated commit messages, from the generator VS Code already uses (GitHub Copilot, or an extension such as Claude Commit): a sparkle button at the end of the commit panel's subject field
- Commit Staged with Generated Message (`C`): opens a generated message for the staged files in the commit panel, or commits straight away when `sourcestudio.commit.confirmGeneratedMessage` is off
- Generate Commit Message and Review (`alt+shift+c`): opens the generated message in the commit panel, whatever `sourcestudio.commit.confirmGeneratedMessage` says
- Source Studio: Choose Commit Message Generator, for when several are installed
- New settings: `sourcestudio.commit.messageGenerator`, `sourcestudio.commit.confirmGeneratedMessage`
- Commits view: choose which branches to show, like VS Code's Graph view, with the branch button in the title bar or `b`: All, Auto (the checked-out branch), or any mix of local and remote branches. The choice is remembered per repository and shown after the panel title; `a` still toggles all branches
- Commits view: branch labels are limited to the branches shown and their upstreams; set `sourcestudio.commits.refLabels` to `all` to label every branch, as before
- Commits view: a tag button in the title bar shows or hides tag labels (`sourcestudio.commits.showTags`)
- Commits view: branch and tag labels follow the commit subject instead of preceding it. In a narrow view the subject is shortened first, so short labels stay whole
- Commits view: rest the pointer on a commit for 2 seconds to see an info card like VS Code's Graph view: author, date, full message, files changed, branches and tags, with links to open the commit, copy its hash or open it on GitHub. Once shown it follows the pointer from commit to commit, stays while the pointer is on it, and fades out when the pointer leaves (`sourcestudio.commits.hoverCard`, `sourcestudio.commits.hoverCardDelay`)
- Commits view: an author button in the title bar cycles the author column through pictures, names and hidden (`sourcestudio.commits.authorStyle`, `sourcestudio.commits.columns.author`)
- Commits view: authors show as a picture, with their name on hover: their GitHub avatar when the repository is on GitHub and you're signed in, otherwise their initials on a colour of their own. `sourcestudio.commits.authorStyle` switches to the name, or both
- Commits view: `origin/HEAD` (any remote's HEAD) is never labelled, even with All branches
- Commits view: each row's labels and subject start right after that row's own graph lanes, next to its dot, instead of after the widest part of the graph; `sourcestudio.commits.alignText` brings back the single column
- Commits view: the graph is redrawn after VS Code's Graph view, with narrower lanes, thin rails with rounded corners, a thick ring for the checked-out commit, a thin ring for unpushed commits and a ring with a dot for merges
- Commits view: lane colours follow VS Code's Graph: the checked-out branch's lane is blue, its upstream's purple, and other lanes cycle through VS Code's graph colours, so theme changes to them apply here too
- Commits view: each dot has a ring in the background colour that sets it apart from its rails, and takes the dot's colour when its row is hovered or selected
- Commits view: remote branch labels are white on green instead of a grey outline; new theme colours `sourcestudio.commits.remoteBranchBackground` and `sourcestudio.commits.remoteBranchForeground`
- Commits view: settings to show or hide the author, date and hash columns (`sourcestudio.commits.columns.author`, `.date`, `.sha`); hover the date for the full timestamp
- New setting `sourcestudio.showRepositoryInTitles`: turn it off to hide the repository name after the Files, Branches, Worktrees, Commits and Stashes panel titles
- Fixed: `space` and the single-key actions in the Files, Branches, Worktrees and Stashes views acted on the last clicked row instead of the highlighted one
- Fixed: in the Commits view, local branches with a `/` in their name (such as `feature/x`) were styled as remote branches
- Fixed: clicking a file or a stash moved the keyboard focus to the diff, so the view's keys stopped working

## 1.2.0

- Fetch, Pull and Push toolbar buttons in the Repositories and Branches views
- Conflicted files open in VS Code's 3-way merge editor, with Current and Incoming labeled by branch and commit
- Mark Resolved in the merge editor title bar and the Files view; warns about unhandled conflicts or leftover conflict markers
- Accept Current / Accept Incoming for whole files, folders or every conflict at once
- Keep-or-delete choice for conflicts where one side deleted the file

## 1.1.0

GitHub integration.

- Branches view shows each branch's open pull request number, draft state and check status (✓ / ✗ / ●), with PR details on hover
- `o` in Branches opens the branch's pull request, or pushes the branch and opens GitHub's compare page to create one
- Copy Pull Request URL from a branch's context menu
- Open on GitHub for branches, commits (`o` in Commits), files, and the current line or selection in an editor (`alt+g`)
- Copy GitHub URL from the Commits view and editor context menus
- Sign in through VS Code's built-in GitHub account; Sign in to GitHub button in the Branches toolbar when signed out
- GitHub Enterprise Server support via `github-enterprise.uri` or `sourcestudio.github.enterpriseHosts`
- New settings: `sourcestudio.github.enabled`, `sourcestudio.github.remote`, `sourcestudio.github.enterpriseHosts`

## 1.0.0

Initial release.

- Repositories view with multi-repo discovery and an active-repo model
- Files view with folder nesting, checkbox staging, diffs and multi-diffs
- Branches: checkout, create, delete, rename, rebase, merge, fast-forward, upstream
- Worktrees: switch, create, remove, prune
- Stashes: apply, pop, drop, create (all / staged / with untracked)
- Commits graph with cherry-pick, revert, reset, branch-from, copy SHA
- Interactive rebase: squash, fixup, reword, drop, edit, move
- Reflog-based undo/redo and reflog browser
- Hunk and line staging/unstaging/discarding from the diff editor
- Commit panel with templates, branch prefix, amend, no-verify, sign-off
- File and line blame
- lazygit-style keymap across every view
