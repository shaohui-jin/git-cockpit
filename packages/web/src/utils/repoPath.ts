export function repoLeaf(path: string): string {
  const parts = path.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] || path;
}

export function sameRepoPath(a: string, b: string): boolean {
  return normRepo(a) === normRepo(b);
}

function normRepo(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}
