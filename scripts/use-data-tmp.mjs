// Side-effect import: with JOBS_DATA_DIR set, points THIS process's temp root (TMP, TEMP, TMPDIR) at $JOBS_DATA_DIR/tmp, so
// everything it makes under os.tmpdir() and every child it starts lands there. Import it FIRST. Unset: does nothing.
// It changes this process's environment only, never the machine-wide TEMP.
import { dataTmpEnv } from './with-data-tmp.mjs';

Object.assign(process.env, dataTmpEnv());
