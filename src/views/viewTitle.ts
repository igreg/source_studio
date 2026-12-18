import * as vscode from 'vscode';
import { GitRepository } from '../git/repository';

const SETTING = 'sourcestudio.showRepositoryInTitles';

/** A view's title: `Files — my-repo`, or just `Files` with no repository or when `sourcestudio.showRepositoryInTitles` is off. */
export function viewTitle(base: string, repo: GitRepository | undefined): string {
  return repo && vscode.workspace.getConfiguration().get<boolean>(SETTING, true) ? `${base} — ${repo.name}` : base;
}

/** Calls `listener` when `sourcestudio.showRepositoryInTitles` changes, so the view can retitle itself. */
export function onDidChangeViewTitles(listener: () => void): vscode.Disposable {
  return vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration(SETTING)) listener();
  });
}
