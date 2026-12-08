"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const vm = require("node:vm");

const source = fs.readFileSync(`${__dirname}/update-deps.js`, "utf8");

const DEFAULT_CONFIG = {
  "module-prefix": "github.com/Liphium/neoroute",
  "dependency-tree": [
    [{ path: ".", version: "v2" }],
    [{ path: "transporter/http", version: "v2" }],
  ],
};

function simulate({
  race = false,
  dirty = false,
  pushFailure = false,
  config = DEFAULT_CONFIG,
  manifest,
  goMod = "require github.com/Liphium/neoroute/v2 v2.0.0\n",
  goModFiles,
} = {}) {
  const commands = [];
  const tidyDirs = [];
  let base = "initial";
  let pushes = 0;
  let changed = false;
  const resolvedGoModFiles =
    goModFiles ||
    config["dependency-tree"]
      .flat()
      .map((m) => (m.path === "." ? "go.mod" : `${m.path}/go.mod`));
  const invoke = (cmd, opts = {}) => {
    commands.push(cmd);
    if (cmd === "git status --porcelain") return dirty ? " M user-file" : "";
    if (cmd === "git rev-parse FETCH_HEAD") return base;
    if (cmd === "git ls-files -- go.mod */go.mod") return resolvedGoModFiles.join("\n");
    if (cmd.startsWith("git status --porcelain --")) return changed ? " M go.mod" : "";
    if (cmd.startsWith("go get")) changed = true;
    if (cmd === "go mod tidy") {
      tidyDirs.push(opts.cwd);
      changed = true;
    }
    if (cmd.startsWith("git push")) {
      pushes++;
      if (pushFailure || (race && pushes === 1)) {
        if (race) base = "concurrent";
        throw new Error("push rejected");
      }
    }
    return "";
  };
  const fakeFs = {
    existsSync: () => true,
    readFileSync(file) {
      if (file.endsWith("pkg-releaser.json")) {
        return JSON.stringify(config);
      }
      if (file.endsWith(".release-please-manifest.json")) {
        commands.push(`read manifest ${base}`);
        if (manifest) return JSON.stringify(manifest);
        return JSON.stringify({ ".": base === "initial" ? "2.0.0-rc.1" : "2.0.0" });
      }
      return goMod;
    },
  };
  let error;
  try {
    vm.runInNewContext(source, {
      require(name) {
        if (name === "fs") return fakeFs;
        if (name === "child_process") {
          return {
            execSync: invoke,
            execFileSync: (file, args) => invoke([file, ...args].join(" ")),
          };
        }
        return require(name);
      },
      process: { env: { UPDATER_REF: "main" }, cwd: () => "/repo" },
      console: { log() {}, error() {} },
    });
  } catch (err) {
    error = err;
  }
  return { commands, tidyDirs, pushes, error };
}

test("syncs before reading manifest and preserves requested downgrades", () => {
  const { commands, error } = simulate();
  assert.ifError(error);
  assert(commands.indexOf("git merge --ff-only initial") < commands.indexOf("read manifest initial"));
  assert(commands.includes("go get github.com/Liphium/neoroute/v2@v2.0.0-rc.1"));
});

test("omits /v1 suffix for v1 modules and includes /v4 for v4 modules", () => {
  const { commands, error } = simulate({
    config: {
      "module-prefix": "github.com/Liphium/magic",
      "dependency-tree": [
        [
          { path: ".", version: "v4" },
          { path: "pkg/core", version: "v1" },
        ],
        [{ path: "pkg/databases/postgres", version: "v1" }],
      ],
    },
    manifest: {
      ".": "4.1.0",
      "pkg/core": "1.2.0",
      "pkg/databases/postgres": "1.1.1",
    },
    goMod: [
      "require (",
      "\tgithub.com/Liphium/magic/v4 v4.0.0",
      "\tgithub.com/Liphium/magic/pkg/core v1.1.0",
      ")",
    ].join("\n"),
  });
  assert.ifError(error);
  assert(commands.includes("go get github.com/Liphium/magic/v4@v4.1.0"));
  assert(commands.includes("go get github.com/Liphium/magic/pkg/core@v1.2.0"));
});

test("regenerates using the new manifest after a concurrent push", () => {
  const { commands, pushes, error } = simulate({ race: true });
  assert.ifError(error);
  assert.equal(pushes, 2);
  assert(commands.includes("git reset --keep concurrent"));
  assert(commands.includes("read manifest concurrent"));
  assert(commands.includes("go get github.com/Liphium/neoroute/v2@v2.0.0"));
  assert(!commands.some((cmd) => cmd.includes("rebase")));
});

test("does not retry unrelated push failures", () => {
  const { commands, pushes, error } = simulate({ pushFailure: true });
  assert.match(error.message, /push rejected/);
  assert.equal(pushes, 1);
  assert(!commands.some((cmd) => cmd.startsWith("git reset")));
});

test("rejects a dirty working tree before fetching or changing files", () => {
  const { commands, error } = simulate({ dirty: true });
  assert.match(error.message, /clean working tree/);
  assert(!commands.some((cmd) => cmd.startsWith("git fetch") || cmd.startsWith("go get")));
});

test("runs go mod tidy in all go.mod directories including examples and stages them", () => {
  const { commands, tidyDirs, error } = simulate({
    goModFiles: ["go.mod", "transporter/http/go.mod", "examples/basic/go.mod"],
  });
  assert.ifError(error);
  assert.deepEqual(tidyDirs, [".", "transporter/http", "examples/basic"]);
  const goGetIdx = commands.findIndex((cmd) => cmd.startsWith("go get "));
  const firstTidyIdx = commands.indexOf("go mod tidy");
  const addCmd = commands.find((cmd) => cmd.startsWith("git add --"));
  assert(goGetIdx !== -1 && goGetIdx < firstTidyIdx);
  assert(addCmd.includes("examples/basic/go.mod"));
  assert(addCmd.includes("examples/basic/go.sum"));
});
