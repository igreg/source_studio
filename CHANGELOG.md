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
- Fixed: `space` and the single-key actions in the Files, Branches, Worktrees and Stashes views acted on the last clicked row instead of the highlighted one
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
