// @ts-nocheck
import { dirname, join, resolve, delimiter } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fs } from "./filesystem.ts";
import { json, assert } from "./storage.ts";
const PACKAGE = "@earendil-works/pi-coding-agent";
const missing = (e) => ["ENOENT", "ENOTDIR"].includes(e.code);
async function packageAt(input) {
  if (!input) return;
  let directory = resolve(input);
  try {
    directory = await fs.realpath(directory);
  } catch (e) {
    if (!missing(e)) throw e;
  }
  for (;;) {
    try {
      const pkg = await json(join(directory, "package.json"));
      if (pkg.name === PACKAGE) {
        const entry = join(directory, pkg.main ?? "dist/index.js");
        await fs.access(entry, fs.constants.R_OK);
        return { package_dir: directory, sdk_entry: entry };
      }
    } catch (e) {
      if (!missing(e)) throw e;
    }
    const parent = dirname(directory);
    if (parent === directory) return;
    directory = parent;
  }
}
export async function executableOnPath(name, env = process.env) {
  if (name.includes("/") || name.includes("\\")) {
    await fs.access(resolve(name), fs.constants.X_OK);
    return fs.realpath(resolve(name));
  }
  for (const directory of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
    for (const suffix of process.platform === "win32"
      ? [".exe", ".cmd", ""]
      : [""]) {
      const path = join(directory, name + suffix);
      try {
        await fs.access(path, fs.constants.X_OK);
        return await fs.realpath(path);
      } catch (e) {
        if (!missing(e) && e.code !== "EACCES") throw e;
      }
    }
  }
  throw Error(`Executable ${name} not found on PATH`);
}
export async function locatePi({
  env = process.env,
  argv = process.argv,
  packageDir,
  agentDir,
  peer = true,
} = {}) {
  const tried = [];
  const probe = async (path, source) => {
    if (!path) return;
    tried.push(`${source}: ${path}`);
    const found = await packageAt(path);
    return found && { ...found, source };
  };
  if (env.PI_SWARM_SDK_DIR) {
    const selected = await probe(env.PI_SWARM_SDK_DIR, "PI_SWARM_SDK_DIR");
    assert(
      selected,
      `PI_SWARM_SDK_DIR does not contain ${PACKAGE}: ${env.PI_SWARM_SDK_DIR}`,
    );
    return selected;
  }
  for (const [path, source] of [
    [packageDir, "active Pi package"],
    [env.PI_PACKAGE_DIR, "PI_PACKAGE_DIR"],
    [argv[1], "running Pi entry"],
  ]) {
    const found = await probe(path, source);
    if (found) return found;
  }
  if (env.PI_SWARM_PI) {
    const found = await probe(
      await executableOnPath(env.PI_SWARM_PI, env),
      "PI_SWARM_PI",
    );
    if (found) return found;
  }
  const roots = [
    ...new Set(
      [
        env.PI_MANAGED_INSTALL_ROOT,
        join(
          agentDir ??
            env.PI_CODING_AGENT_DIR ??
            join(homedir(), ".pi", "agent"),
          "install",
        ),
      ].filter(Boolean),
    ),
  ];
  for (const root of roots) {
    let versions;
    try {
      const active = (
        await fs.readFile(join(root, "current-version"), "utf8")
      ).trim();
      assert(
        /^[0-9][0-9A-Za-z.+_-]*$/.test(active),
        `Invalid managed Pi current-version at ${root}`,
      );
      versions = [active];
    } catch (e) {
      if (!missing(e)) throw e;
      try {
        versions = (await fs.readdir(join(root, "releases")))
          .filter((x) => /^[0-9][0-9A-Za-z.+_-]*$/.test(x))
          .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      } catch (e) {
        if (!missing(e)) throw e;
        versions = [];
      }
    }
    for (const version of versions) {
      const found = await probe(
        join(root, "releases", version, "node_modules", PACKAGE),
        "managed release",
      );
      if (found) return found;
    }
  }
  if (peer) {
    try {
      const found = await probe(
        fileURLToPath(import.meta.resolve(PACKAGE)),
        "peer dependency",
      );
      if (found) return found;
    } catch (e) {
      if (e.code !== "ERR_MODULE_NOT_FOUND") throw e;
    }
  }
  try {
    const found = await probe(await executableOnPath("pi", env), "PATH pi");
    if (found) return found;
  } catch (e) {
    if (!/not found on PATH/.test(e.message)) throw e;
  }
  throw Error(
    `Cannot locate Pi SDK. Checked ${tried.join("; ") || "no configured installation"}. Set PI_SWARM_SDK_DIR to the Pi package directory or PI_MANAGED_INSTALL_ROOT to its managed install root.`,
  );
}
export async function localRuntime(options = {}) {
  const pi = await locatePi(options);
  const env = options.env ?? process.env;
  const node = env.PI_SWARM_NODE
    ? await executableOnPath(env.PI_SWARM_NODE, env)
    : !process.versions.bun && process.release?.name === "node"
      ? process.execPath
      : await executableOnPath("node", env);
  await fs.access(node, fs.constants.X_OK);
  return { ...pi, node };
}
export async function loadPiSdk(options = {}) {
  const located = await locatePi(options);
  const pi = await import(pathToFileURL(located.sdk_entry).href);
  assert(
    typeof pi.createAgentSession === "function" && pi.SessionManager,
    `Pi SDK entry lacks session APIs: ${located.sdk_entry}`,
  );
  return pi;
}
