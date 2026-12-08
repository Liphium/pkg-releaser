#!/usr/bin/env node
"use strict";

// Updates every module's go.mod to the latest released versions of the other
// modules in the repository it imports, walking the dependency tree bottom-up.
// Commits "chore: upgrade dependencies" to the current branch when anything
// changed. Does NOT tag, release, or edit changelogs — release-please owns
// those.

const { execSync, execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const DEFAULT_CONFIG_FILE = "pkg-releaser.json";
const DEFAULT_MANIFEST_FILE = ".release-please-manifest.json";

function log(msg) {
  console.log(`[update-deps] ${msg}`);
}

function run(cmd, opts = {}) {
  return execSync(cmd, { encoding: "utf8", ...opts });
}

function loadConfig() {
  const configFile = process.env.PKG_RELEASER_CONFIG || DEFAULT_CONFIG_FILE;
  const configPath = path.join(process.cwd(), configFile);
  const raw = JSON.parse(fs.readFileSync(configPath, "utf8"));

  if (!raw["module-prefix"] || typeof raw["module-prefix"] !== "string") {
    throw new Error(`${configFile}: "module-prefix" must be a non-empty string.`);
  }
  if (!Array.isArray(raw["dependency-tree"])) {
    throw new Error(`${configFile}: "dependency-tree" must be an array of steps.`);
  }

  return {
    modulePrefix: raw["module-prefix"].replace(/\/+$/, ""),
    manifestFile: raw["manifest-file"] || DEFAULT_MANIFEST_FILE,
    dependencyTree: raw["dependency-tree"],
  };
}

function moduleImportPath(modulePrefix, mod) {
  // Go modules at v0 and v1 omit the major version suffix in import paths.
  const versionSuffix = mod.version && mod.version !== "v0" && mod.version !== "v1" ? mod.version : null;
  return [modulePrefix, mod.path === "." ? null : mod.path, versionSuffix]
    .filter(Boolean)
    .join("/");
}

function updateDependencies(config) {
  const { modulePrefix, manifestFile, dependencyTree } = config;

  // Version of every released module, from the release-please manifest.
  const manifest = JSON.parse(fs.readFileSync(path.join(process.cwd(), manifestFile), "utf8"));

  for (let step = 0; step < dependencyTree.length; step++) {
    log(`=== Step ${step}: [${dependencyTree[step].map((dep) => dep.path).join(", ")}] ===`);

    // Modules from earlier steps are already at their latest versions.
    const previousModules = [];
    for (let i = 0; i < step; i++) {
      for (const mod of dependencyTree[i]) {
        const version = manifest[mod.path];
        if (version === undefined) {
          log(`WARNING: no version in manifest for "${mod.path}", skipping`);
          continue;
        }
        // During a major-version rollout, some modules still have older releases.
        const releasedMajor = `v${version.split(".")[0]}`;
        if (mod.version && releasedMajor !== mod.version) {
          log(`"${mod.path}" latest release is v${version}, waiting for a ${mod.version} release, skipping`);
          continue;
        }
        previousModules.push({ module: mod, version });
      }
    }

    if (previousModules.length === 0) continue;

    for (const mod of dependencyTree[step]) {
      log(`--- Processing "${mod.path}" ---`);

      let goMod;
      try {
        goMod = fs.readFileSync(path.join(mod.path, "go.mod"), "utf8");
      } catch (err) {
        console.error(`[update-deps] ERROR: cannot read ${mod.path}/go.mod: ${err.message}`);
        process.exit(1);
      }

      for (const { module: dep, version } of previousModules) {
        const importPath = moduleImportPath(modulePrefix, dep);
        const found = new RegExp(`^\\s*(?:require\\s+)?${importPath.replace(/\./g, "\\.")}\\s`, "m").test(goMod);

        if (!found) {
          log(`"${importPath}" not imported in ${mod.path}, skipping`);
          continue;
        }

        const target = `${importPath}@v${version}`;
        log(`go get ${target} (in ${mod.path})`);
        try {
          const output = run(`go get ${target}`, { cwd: mod.path });
          if (output.trim()) console.log(output.trim());
        } catch (err) {
          console.error(`[update-deps] ERROR: go get ${target} in ${mod.path} failed:`);
          console.error(err.stderr || err.message);
          process.exit(1);
        }
      }
    }
  }

  const goModDirs = findGoModDirs();
  for (const dir of goModDirs) {
    log(`go mod tidy (in ${dir})`);
    try {
      const output = run("go mod tidy", { cwd: dir });
      if (output.trim()) console.log(output.trim());
    } catch (err) {
      console.error(`[update-deps] ERROR: go mod tidy in ${dir} failed:`);
      console.error(err.stderr || err.message);
      process.exit(1);
    }
  }

  // Commit updates across all steps and modules, if there are any.
  const allDirs = [...new Set([...dependencyTree.flat().map((m) => m.path), ...goModDirs])];
  const files = allDirs
    .flatMap((dir) => [`${dir}/go.mod`, `${dir}/go.sum`])
    .filter((f) => fs.existsSync(f));
  const status = git("status", "--porcelain", "--", ...files).trim();
  if (!status) {
    log("No changes, skipping commit.");
    return false;
  }

  log("Changes detected, committing...");
  git("add", "--", ...files);
  run('git commit -m "chore: upgrade dependencies"');
  return true;
}

function findGoModDirs() {
  const output = git("ls-files", "--", "go.mod", "*/go.mod").trim();
  if (!output) return [];
  return output.split(/\r?\n/).map((f) => path.dirname(f));
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8" });
}

function setOutput(name, value) {
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
  }
}

function main() {
  const branch = process.env.UPDATER_REF || git("rev-parse", "--abbrev-ref", "HEAD").trim();
  git("check-ref-format", `refs/heads/${branch}`);
  // Retrying may replace our generated commit. Never do that with user changes.
  if (git("status", "--porcelain").trim()) {
    throw new Error("Dependency updater requires a clean working tree.");
  }

  const fetchBranch = () => {
    git("fetch", "origin", `refs/heads/${branch}`);
    return git("rev-parse", "FETCH_HEAD").trim();
  };
  // Queued Actions runs check out the triggering SHA, which may already be stale.
  let base = fetchBranch();
  git("merge", "--ff-only", base);

  for (let attempt = 1; attempt <= 3; attempt++) {
    const config = loadConfig();
    if (!updateDependencies(config)) {
      setOutput("updated", "false");
      return;
    }
    try {
      git("push", "origin", `HEAD:refs/heads/${branch}`);
      log("Pushed dependency updates.");
      setOutput("updated", "true");
      return;
    } catch (err) {
      const latest = fetchBranch();
      if (latest === base || attempt === 3) throw err;
      log("Remote branch changed; regenerating dependency updates from its latest commit.");
      // The tree is clean and HEAD is our generated commit. Drop that commit
      // instead of rebasing stale go.mod/go.sum edits across a concurrent release.
      git("reset", "--keep", latest);
      base = latest;
    }
  }
}

main();
