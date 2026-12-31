/** What `git check-ref-format` forbids in a name, plus a leading `-` (an option) and a leading `+` (in a refspec it means force). */
const BAD_REF_RE = /[\x00-\x20\x7f~^:?*[\\]|^[-+/]|[/.]$|\.\.|\/\/|@\{|^@$|(?:^|\/)\.|\.lock(?:\/|$)/;

/** A ref or branch name git accepts (accents, `#`, `@`, quotes too). Only ever one entry of an argument list, never part of a shell line. The one rule for
 * every place that names a branch to git. */
export function plainRef(value: string | undefined): value is string {
  return typeof value === 'string' && value.length > 0 && !BAD_REF_RE.test(value);
}
