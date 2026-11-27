import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { sshReadOnly } from "./engines/remoteRead";
import { commandParts, commandWords, isMigration, riskOf } from "./engines/safety";

export interface PermissionRequest {
  tool: string;
  command?: string | undefined;
  input?: Record<string, unknown> | undefined;
  profile?: "api" | "acp" | "codex" | "claude";
  kind?: string | undefined;
  gate?: "auto" | "ask";
}

export function commandText(command: string): string {
  const shell = commandWords(command);
  if (/^(?:bash|zsh|sh)$/.test(basename(shell[0] ?? "")) && /^-[il]*c$/.test(shell[1] ?? "") && shell.length === 3) {
    return shell[2]!;
  }
  return command;
}

const SECRET_PATH = /(?:^|[\/\\\s=])(?:\.env(?:\.[\w.-]+)?|\.aws|\.gnupg|\.netrc|\.npmrc|\.pypirc|credentials(?:\.[\w.-]+)?|application_default_credentials\.json|service-account\.json|\.kube[\/\\]config|\.docker[\/\\]config\.json|secrets?\.(?:json|ya?ml|toml|txt)|id_(?:rsa|ed25519|ecdsa|dsa)|[\w.-]+\.(?:pem|key|p12|pfx|keychain))(?:$|[\/\\\s"'=:;])/i;

function within(root: string, path: string): boolean {
  const pathFromRoot = relative(root, path);
  return !!pathFromRoot && pathFromRoot !== ".." && !pathFromRoot.startsWith(".." + sep) && !isAbsolute(pathFromRoot);
}

function projectChild(path: string, root: string | undefined): boolean {
  if (!root || !path || /[~$*?\[\]{}\\]/.test(path)) return false;
  const target = resolve(root, path);
  if (!within(root, target)) return false;
  // Check the nearest existing ancestor too, so a symlinked directory cannot lead outside.
  let parent = target;
  for (;;) {
    try {
      lstatSync(parent);
      const realRoot = realpathSync(root);
      return within(realRoot, realpathSync(parent)) || parent === resolve(root);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT" || parent === resolve(root)) return false;
      parent = dirname(parent);
    }
  }
}

const SQL_DESTRUCTIVE = /\b(?:drop\s+(?:database|schema|table|view|index|role|user|function|type|sequence)|truncate\s+(?:table\s+)?[\w"'][\w.]*)/i;
const SQL_WRITE = /\b(?:insert\s+into|update\s+\S+\s+set|delete\s+from|alter\s+(?:table|role|database)|create\s+(?:table|role|database)|grant\s+|revoke\s+|merge\s+into|copy\s+\S+\s+from)\b/i;
const REMOTE_DB = /(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?):\/\/(?![^/\s@]*@?(?:localhost|127\.0\.0\.1|\[::1\])(?=[:/\s"'?]|$))|\b(?:prod(?:uction)?|live)[.-](?:db|database|sql)\b|\b(?:db|database|sql)[.-]prod(?:uction)?\b/i;
const MONEY = /\b(?:stripe|paypal|razorpay|billing|payments?|charges?|purchase|checkout_session)\b.*\b(?:create|buy|pay|charge|refund|capture|transfer|subscribe|purchase|confirm)\b|\b(?:buy|purchase|charge|pay|purchase-domain|register-domain)\b\s+(?:domain|subscription|credits)\b/i;

function shellFloor(raw: string, root: string | undefined, depth: number): boolean {
  if (depth > 5 || raw.length > 20_000) return true;
  const command = commandText(raw);
  const words = commandWords(command);
  if (/\b(?:AWS_SECRET_ACCESS_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|DATABASE_PASSWORD|SSH_PRIVATE_KEY)\b/.test(command)) return true;
  if (SQL_DESTRUCTIVE.test(command) || /\bdelete\s+from\b/i.test(command)) return true;
  if (REMOTE_DB.test(command) && (SQL_WRITE.test(command) || isMigration(command) || /\b(?:psql|mysql|mongosh?|redis-cli)\b.*(?:\s-f\s|--file|\s<)/i.test(command))) return true;
  if (MONEY.test(command) || /\b(?:curl|wget|http)\b.*(?:-X\s*(?:POST|PUT|PATCH|DELETE)|--request\s+(?:POST|PUT|PATCH|DELETE)|--data|-d\s).*\b(?:stripe|paypal|razorpay)\.com\b/i.test(command) ||
      /\b(?:terraform\s+apply|pulumi\s+up|cdk\s+deploy|vercel\s+domains\s+buy|aws\s+ec2\s+run-instances|gcloud\s+compute\s+instances\s+create|az\s+vm\s+create)\b/i.test(command)) return true;
  if ([...command.matchAll(/\$\(([^()]*)\)|`([^`]*)`/g)].some((m) => shellFloor(m[1] ?? m[2] ?? "", root, depth + 1))) return true;
  if (/\b(?:curl|wget)\b[^|]*\|\s*(?:sudo\s+)?(?:ba|z)?sh\b/.test(command)) return true;
  // A changed working directory makes destructive relative paths ambiguous.
  const parts = commandParts(command);
  if (parts.some((part) => /^(?:[({]|\b(?:if|then|else|do)\s)/.test(part) &&
      /(?:^|[\s(;{])(?:\S*\/)?(?:sudo|su|doas|ssh|rm|rmdir|unlink|trash)\s/.test(part))) return true;
  const moved = parts.length > 1 && parts.some((p) => /\b(?:cd|pushd)\s/.test(p));
  for (const part of parts) {
    const tokens = commandWords(part);
    const i = tokens.findIndex((w) => !/^[\w]+=/i.test(w));
    if (i < 0) continue;
    const program = basename(tokens[i]!);
    const args = tokens.slice(i + 1);
    // Looking at a server is not on the floor (it is an ordinary medium-risk step); everything else done over ssh is.
    const looks = (program === "ssh" || program === "timeout") && sshReadOnly(part);
    // An SSH identity is used to log in. It is separate from paths in the remote command.
    const inspected = program === "ssh" || looks ? part.replace(/\s-i\s+(?:"[^"]*"|'[^']*'|\S+)/, "") : part;
    if (SECRET_PATH.test(inspected) || commandWords(inspected).some((word) => SECRET_PATH.test(word))) return true;
    if (looks) continue;
    // ssh that cannot be read: on its own, behind another program, or fed a password.
    if (program === "ssh" || program === "sshpass" || (["env", "time", "timeout", "nice", "nohup", "exec", "xargs", "builtin", "eval", "caffeinate", "setsid", "stdbuf", "watch"].includes(program) &&
        args.some((word) => /(?:^|\/)ssh(?:pass)?(?:$|\s)/.test(word)))) return true;
    const endOfFlags = args.indexOf("--");
    const options = endOfFlags < 0 ? args : args.slice(0, endOfFlags);
    const flags = options.filter((w) => w.startsWith("-"));
    const targets = options.filter((w) => !w.startsWith("-")).concat(endOfFlags < 0 ? [] : args.slice(endOfFlags + 1));
    if (["sudo", "su", "doas", "srm", "shred", "dd", "diskutil", "mkfs"].includes(program)) return true;
    if (["env", "time", "timeout", "nice", "nohup", "command", "exec", "xargs", "builtin", "eval"].includes(program) &&
        args.length && targets.some((_, j) => shellFloor(targets.slice(j).join(" "), root, depth + 1))) return true;
    if (/^(?:bash|sh|zsh|dash|ksh)$/.test(program)) {
      const scriptAt = args.findIndex((w) => /^-[a-z]*c[a-z]*$/i.test(w));
      if (scriptAt >= 0 && shellFloor(args[scriptAt + 1] ?? "", root, depth + 1)) return true;
    }
    if (program === "git" && args.includes("push") &&
        (flags.some((w) => /^--(?:force(?:-with-lease|-if-includes)?|mirror)(?:=|$)|^-[^-]*f/.test(w)) ||
          args.some((w) => w.startsWith("+")))) {
      const refspecs = args.slice(args.indexOf("push") + 1).filter((word) => !word.startsWith("-")).slice(1);
      if (!refspecs.length || refspecs.some((w) => /(?:^|[:/+=])(?:main|master)$/.test(w) || /(?:^|:)HEAD$|\*/.test(w)) ||
          args.some((w) => /^--(?:all|mirror)$/.test(w))) return true;
    }
    if (/^(?:psql|mysql|mariadb|mongosh?|redis-cli)$/.test(program) && SQL_WRITE.test(part)) {
      const hostFlag = args.findIndex((word) => word === "-h" || word === "--host");
      const host = hostFlag >= 0 ? args[hostFlag + 1] : args.find((word) => word.startsWith("--host="))?.slice(7);
      if (host && !/^(?:localhost|127\.0\.0\.1|\[?::1\]?)$/.test(host)) return true;
    }
    if (["scp", "rsync", "sftp"].includes(program) &&
        (program === "sftp" || /^(?:[^/]+:|rsync:\/\/)/.test(targets.at(-1) ?? "") ||
          flags.some((w) => /^--(?:delete|remove-source-files)/.test(w)))) return true;
    if (program === "security" && /find-.*password|dump-keychain|export/.test(args.join(" "))) return true;
    if (["env", "printenv", "set", "export"].includes(program) && !args.length) return true;
    if (program === "rm" || program === "rmdir" || program === "unlink" || program === "trash") {
      const recursive = flags.some((w) => w === "--recursive" || /^-[^-]*[rR]/.test(w));
      if ((recursive || riskOf(part, root) === "high") && targets.some((w) => moved || !projectChild(w, root))) return true;
    }
    if (program === "find" && args.some((w) => /^-(?:delete|exec|execdir|ok|okdir)$/.test(w)) &&
        (!root || args.some((w) => w !== "." && (isAbsolute(w) || /^[.~]/.test(w)) && !projectChild(w, root)) ||
          (moved && riskOf(part, root) === "high") ||
          (args[0] === "." && (args.includes("-delete") || /\brm\b/.test(args.join(" ")))))) return true;
  }
  // A wrapped/opaque delete whose paths could not be checked needs explicit approval.
  return riskOf(command, root) === "high" && words.some((w) => /^(?:rm|rmdir|unlink|trash)$/.test(basename(w))) &&
    (moved || /\b(?:docker\s+exec|kubectl\s+exec|eval|find\b.*-exec)\b/.test(command));
}

/** A one-time human approval is required even when the project has a matching rule or task grant. */
export function hardFloor(req: PermissionRequest, root?: string): boolean {
  if (req.command !== undefined) {
    const cwd = req.input?.cwd;
    const base = typeof cwd === "string" && root && resolve(root, cwd) !== resolve(root) ? undefined : root;
    return shellFloor(req.command, base, 0);
  }
  const name = req.tool.replace(/^mcp__.+?__/, "").replace(/[_-]/g, " ");
  const values = (value: unknown): string[] => typeof value === "string" ? [value]
    : value && typeof value === "object" ? Object.values(value).flatMap(values) : [];
  const inputs = values(req.input);
  const input = inputs.join(" ");
  return SECRET_PATH.test(input) || MONEY.test(`${name} ${input}`) ||
    /\b(?:drop|truncate|purchase|charge|pay|billing|buy|spend|refund|transfer|secret|private key|ssh write)\b/i.test(name) ||
    (/\b(?:sql|database|query|migration)\b/i.test(name) &&
      (SQL_DESTRUCTIVE.test(input) || SQL_WRITE.test(input) || isMigration(input))) ||
    ((req.kind === "delete" || /\b(?:delete|remove)\s+(?:file|directory|folder)\b/i.test(name)) &&
      (!inputs.length || inputs.some((path) => !projectChild(path, root))));
}
