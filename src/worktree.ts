import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

export interface Worktree {
  readonly repo: string;
  readonly path: string;
  readonly branch: string;
  readonly base: string;
}

function git(cwd: string, ...args: readonly string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

function startPoint(repo: string, base: string | undefined): string {
  const shared = git(repo, "remote").split("\n").includes("origin");
  if (shared) git(repo, "fetch", "--quiet", "origin");
  if (base !== undefined) return base;
  if (!shared) return "HEAD";
  git(repo, "remote", "set-head", "origin", "--auto");
  return "origin/HEAD";
}

export function addWorktree(from: string, branch: string, start?: string): Worktree {
  const repo = dirname(git(from, "rev-parse", "--path-format=absolute", "--git-common-dir"));
  const path = join(homedir(), "worktrees", basename(repo), branch);
  git(
    repo,
    "worktree",
    "add",
    "--quiet",
    "--no-track",
    "-b",
    branch,
    path,
    startPoint(repo, start),
  );
  return { repo, path, branch, base: git(path, "rev-parse", "HEAD") };
}

export function worktreeNote({ path, branch }: Worktree): string {
  return `Your code goes in your own git worktree, ${path}, on branch ${branch}. Commit it there.`;
}

export function settleWorktree({ repo, path, branch, base }: Worktree): string | undefined {
  const untouched =
    git(path, "rev-parse", "HEAD") === base && git(path, "status", "--porcelain") === "";
  if (!untouched) return `Its work is on branch ${branch} in ${path}.`;
  git(repo, "worktree", "remove", path);
  git(repo, "branch", "--quiet", "-D", branch);
  return undefined;
}
