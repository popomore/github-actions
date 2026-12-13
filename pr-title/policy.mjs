// These types describe intent. The release planner decides which changes ship.
const header = /^(?:feat|fix|perf|refactor|docs|test|build|ci|chore|style|revert)(?:\([a-z0-9][a-z0-9._/-]*\))?!?: \S.*$/u;

export function titleError(title) {
  if (typeof title !== 'string' || title !== title.trim() ||
      /[\p{Cc}\p{Zl}\p{Zp}]/u.test(title) || !header.test(title)) {
    return 'Use type(scope): subject, for example "feat(library): add shared folders". Scope and ! are optional. Allowed types are feat, fix, perf, refactor, docs, test, build, ci, chore, style and revert.';
  }
  return null;
}
