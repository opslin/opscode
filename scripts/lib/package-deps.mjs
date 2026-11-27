import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const sorted = (deps = {}) => JSON.stringify(Object.entries(deps).sort(([a], [b]) => a.localeCompare(b)));

// npm treats every dependency as a link when node_modules itself is linked.
// Query the actual install to get its transitive and platform-specific packages.
export function productionPackages(root) {
  const modules = realpathSync(join(root, "node_modules"));
  const install = dirname(modules);
  if (install !== root) {
    const wanted = json(join(root, "package.json"));
    const available = json(join(install, "package.json"));
    for (const group of ["dependencies", "optionalDependencies", "peerDependencies"]) {
      if (sorted(wanted[group]) !== sorted(available[group])) throw new Error("The tested copy needs different dependencies from the installed ones.");
    }
  }
  const listed = execFileSync("npm", ["ls", "--omit=dev", "--all", "--parseable"], {
    cwd: install, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
  });
  const lock = json(join(root, "package-lock.json")).packages;
  return listed.split("\n").map((dir) => dir.trim()).filter((dir) => dir.startsWith(modules + sep)).map((source) => {
    const path = join("node_modules", relative(modules, source));
    if (install !== root && lock?.[path]?.version !== json(join(source, "package.json")).version) {
      throw new Error(`The installed version of ${path} differs from the tested copy.`);
    }
    return { source, path };
  });
}
