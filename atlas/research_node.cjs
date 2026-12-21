// Evaluate the saved snapshot with the module identity of the project entry.
const fs = require("fs");
const path = require("path");
const Module = require("module");
const {pathToFileURL} = require("url");
const [snapshot, entry] = process.argv.slice(2);
const snapshotURL = pathToFileURL(snapshot).href;
const entryURL = pathToFileURL(entry).href;
process.argv.splice(1, 3, entry);

if (typeof Module.registerHooks === "function") {
  Module.registerHooks({
    resolve(specifier, context, next) {
      if (!context.parentURL && [snapshot, snapshotURL, entry, entryURL].includes(specifier)) {
        return {url: entryURL, shortCircuit: true};
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      if (url !== entryURL) return next(url, context);
      const result = next(snapshotURL, context);
      return {...result, source: result.source ?? fs.readFileSync(snapshot)};
    },
  });
  Module.runMain(snapshot);
} else {
  // Older Node versions choose the module system from the original package.
  let esm = entry.endsWith(".mjs");
  if (entry.endsWith(".js")) {
    for (let dir = path.dirname(entry); dir !== path.dirname(dir); dir = path.dirname(dir)) {
      if (path.basename(dir) === "node_modules") break;
      const manifest = path.join(dir, "package.json");
      if (fs.existsSync(manifest)) {
        esm = JSON.parse(fs.readFileSync(manifest, "utf8")).type === "module";
        break;
      }
    }
  }
  if (esm) {
    const fd = fs.openSync(snapshot, "r");
    try {
      const run = require("child_process").spawnSync(process.execPath, ["--input-type=module", "-"], {
        cwd: path.dirname(entry), stdio: [fd, "inherit", "inherit"],
      });
      if (run.error) throw run.error;
      process.exitCode = run.status ?? 1;
    } finally { fs.closeSync(fd); }
  } else {
    module.filename = entry;
    module.path = path.dirname(entry);
    module.paths = Module._nodeModulePaths(module.path);
    require.cache[entry] = module;
    module._compile(fs.readFileSync(snapshot, "utf8"), entry);
  }
}
