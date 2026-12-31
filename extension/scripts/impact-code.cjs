// Prints the JavaScript that given TypeScript files run as under the tests' loader, without running them. Started with `node --import tsx`:
//   node --import tsx scripts/impact-code.cjs <out.json> <file...>
const Module = require('node:module');
const fs = require('node:fs');
const path = require('node:path');
const [out, ...files] = process.argv.slice(2);
const code = {};
for (const file of files) {
  const abs = path.resolve(file);
  const m = new Module(abs, null);
  m.filename = abs;
  m.paths = Module._nodeModulePaths(path.dirname(abs));
  m._compile = (text) => {
    code[file] = text;
  };
  try {
    Module._extensions[path.extname(abs)](m, abs);
  } catch (err) {
    code[file] = null;
    process.stderr.write(`impact-code: ${file}: ${err.message}\n`);
  }
}
fs.writeFileSync(out, JSON.stringify(code));
