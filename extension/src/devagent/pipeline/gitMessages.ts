// Leaf module: messages shared by the pipeline git files. Imports NOTHING (a value import from gitOps.ts into branchGuard.ts made a require cycle).

/** The message for a folder that is not a checkout. */
export const NOT_A_REPO_MESSAGE = 'This folder is not a git checkout, so nothing was written. Open a repository (or a folder that holds checkouts) and run it again.';
