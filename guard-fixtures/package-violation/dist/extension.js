// Fixture for jobs-lint's M2 planted-violation test: a fake packaged-output
// file carrying a lab path and a fake secret, which the package scan must
// reject. Not real code — never executed.
//
// The fake token is a full 36-character body after "ghp_" — the package
// scan now matches full token shapes, not a bare prefix, so a shorter fake
// would no longer be flagged.

var LAB_SOURCE_HINT = "This build was produced under Example Lab by Example User using .claude config.";
var LEAKED_TOKEN = "ghp_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE"; // fake, 36-char body, for the test only
