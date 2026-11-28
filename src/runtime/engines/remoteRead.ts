// "Does this `ssh host '…'` only look at the server?" The one gate for commands on another machine (permissionFloor.ts):
// what is not recognised here asks the person, even with self-approval on or Full access. So it is an allow list: every
// program is named with the ways it may be used, and any shell construct it cannot follow ($, substitutions, redirects to
// files, background jobs, heredocs, loops) means no. Reading secrets (.env, keys, shadow) also means no.

interface Word { text: string; /** Has an unquoted * ? [ { , } or a leading ~: the shell will change it. */ glob: boolean }

/**
 * Words of a shell line, split into simple commands at ; && || | and new lines. undefined for anything else the shell can do.
 * `mayWrite` says which redirect targets are fine.
 */
function lex(line: string, mayWrite: (target: string) => boolean): Word[][] | undefined {
  const commands: Word[][] = [[]];
  let text = "";
  let started = false;
  let glob = false;
  let brace = false;
  let redirect = false;
  let bad = false;
  const flush = (): void => {
    if (!started) return;
    // {a,b} and {1..9} grow into more words; {{.Names}} stays as it is. A lone [ or ] is the test command.
    glob = (glob && text !== "[" && text !== "]") || (brace && /,|\.\./.test(text));
    if (redirect) { bad ||= glob || !mayWrite(text); redirect = false; }
    else commands.at(-1)!.push({ text, glob });
    text = ""; started = false; glob = false; brace = false;
  };
  const end = (): void => { flush(); bad ||= redirect; if (commands.at(-1)!.length) commands.push([]); };
  const add = (c: string): void => { text += c; started = true; };
  for (let i = 0; i < line.length && !bad; i++) {
    const c = line[i]!;
    const next = line[i + 1];
    if (c === "'") {
      const close = line.indexOf("'", i + 1);
      if (close < 0) return undefined;
      add(line.slice(i + 1, close));
      i = close;
    } else if (c === '"') {
      started = true;
      for (i++; i < line.length && line[i] !== '"'; i++) {
        const d = line[i]!;
        // A $ at the very end of a quoted word or before a space is just a dollar sign ("^ok$").
        if (d === "`" || (d === "$" && /[\w({[@*#?!$'-]/.test(line[i + 1] ?? ""))) return undefined;
        if (d === "\\" && /[\\"$`\n]/.test(line[i + 1] ?? "")) { i++; if (line[i] !== "\n") add(line[i]!); } else add(d);
      }
      if (i >= line.length) return undefined;
    } else if (c === "\\") {
      if (next === undefined) return undefined;
      i++;
      if (next !== "\n") add(next);
    } else if (c === "$" || c === "`" || c === "(" || c === ")" || c === "<") return undefined;
    else if (c === " " || c === "\t") flush();
    else if (c === "\n" || c === ";") { if (c === ";" && next === ";") return undefined; end(); }
    else if (c === "|") { if (next === "&") return undefined; if (next === "|") i++; if (!commands.at(-1)!.length && !started) return undefined; end(); }
    else if (c === "&" && next === "&") { i++; if (!commands.at(-1)!.length && !started) return undefined; end(); }
    else if (c === ">" || (c === "&" && next === ">")) {
      // 2>/dev/null, >&2, 2>&1, &>/dev/null
      if (started && /^\d$/.test(text)) { text = ""; started = false; }
      flush();
      bad ||= redirect;
      if (c === "&") i++;
      if (line[i + 1] === ">") i++;
      const dup = /^&\d(?![\w/])/.exec(line.slice(i + 1));
      if (dup) i += dup[0].length; else redirect = true;
    } else if (c === "&") return undefined;
    else if (c === "#" && !started) { while (i + 1 < line.length && line[i + 1] !== "\n") i++; }
    else { if ("*?[".includes(c) || (c === "~" && !started)) glob = true; if (c === "{") brace = true; add(c); }
  }
  end();
  if (bad) return undefined;
  if (!commands.at(-1)!.length) commands.pop();
  return commands;
}

/** Files and folders that hold secrets: looking at them asks. */
const SECRET = /(?:^|[/=])(?:\.env(?:\.[\w.-]+)?|\.ssh|\.aws|\.gnupg|\.kube|\.netrc|\.npmrc|\.pgpass|\.my\.cnf|\.git-credentials|\.\w*_history|g?shadow|environ|id_(?:rsa|ed25519|ecdsa|dsa)[\w.]*|\.docker\/config\.json|etc\/ssl\/private|[\w.-]*(?:secret|credential|password|passwd-|api[-_]?key|token|bootstrap-access)[\w.-]*|[\w.-]+\.(?:pem|key|p12|pfx|keychain))(?:$|[/:])/i;
/** Only these may take a * or ?: they list names. Elsewhere it could reach a secret (`.e*`) or turn into a switch. */
const MAY_GLOB = new Set(["ls", "du", "stat", "echo", "test", "[", "basename", "dirname", "realpath", "readlink"]);
/** Programs with no way to change anything, whatever the arguments. */
const ALWAYS_READS = new Set(["ls", "pwd", "whoami", "id", "uname", "uptime", "nproc", "df", "du", "free", "which", "whereis", "type", "stat", "wc", "cut", "tr", "head", "tail", "cat", "nl", "basename", "dirname", "realpath", "readlink", "true", "false", "echo", "printf", "test", "[", "lsb_release", "lsblk", "lscpu", "lslocks", "vmstat", "who", "w", "last", "dig", "host", "nslookup", "md5sum", "sha256sum", "shasum", "cmp", "column", "sleep", "seq", "zcat", "cd"]);

/** Every argument is a flag from the list, a flag with its value, or (when allowed) a plain word. */
function only(args: string[], o: { flags?: RegExp; values?: RegExp; plain?: RegExp | boolean }): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (o.values?.test(a)) { if (args[++i] === undefined) return false; }
    else if (a.startsWith("-") && a !== "-") { if (!o.flags?.test(a)) return false; }
    else if (!(o.plain === true || (o.plain && o.plain.test(a)))) return false;
  }
  return true;
}

const SQL_VIEW = /^\s*\\(?:d|dt|di|dv|dn|du|l|x)\+?(?:\s+[\w."*]+)?\s*$/;
const SQL_CHANGES = /\b(?:insert|update|delete|drop|alter|truncate|create|grant|revoke|vacuum|reindex|copy|merge|call|do|comment\s+on|refresh|cluster|lock|into|set|analy[sz]e|nextval|setval|set_config|load_file|outfile|dumpfile|system|pg_(?:terminate|cancel|reload|rotate|switch|create|drop|advisory|read|ls|stat_reset|logical|replication|promote)\w*|lo_\w+|dblink\w*|query_to_xml\w*)\b/i;
function readsSql(sql: string): boolean {
  if (SQL_VIEW.test(sql)) return true;
  if (sql.includes("\\")) return false; // psql's own commands can run programs
  const statements = sql.replace(/'(?:[^']|'')*'/g, "''").split(";").filter((x) => x.trim());
  return statements.length > 0 && statements.every((x) => /^\s*(?:select|with|explain|show|table|values)\b/i.test(x) && !SQL_CHANGES.test(x));
}

function readsPsql(args: string[]): boolean {
  let asked = 0;
  let names = 0;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const short = /^-([tAqxw]*)([cUdhpFP])?(.*)$/.exec(a);
    if (a.startsWith("--command=")) { if (!readsSql(a.slice(10))) return false; asked++; }
    else if (a === "--command") { if (!readsSql(args[++i] ?? "")) return false; asked++; }
    else if (short) {
      const [, , flag, attached] = short;
      if (!flag) { if (attached) return false; continue; }
      const value = attached || args[++i];
      if (value === undefined) return false;
      if (flag === "c") { if (!readsSql(value)) return false; asked++; }
    } else if (a.startsWith("-") || ++names > 1) return false;
  }
  return asked > 0;
}

function readsCurl(args: string[]): boolean {
  let urls = 0;
  const value = (flag: string, v: string): boolean => {
    if (flag === "o" || flag === "output") return v === "/dev/null";
    if (flag === "w" || flag === "write-out") return !v.startsWith("@") && !v.includes("%output");
    if (flag === "H" || flag === "header") return !v.startsWith("@");
    return true;
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith("--")) {
      if (/^--(?:head|silent|show-error|insecure|location|fail|include|compressed|ipv4|ipv6|http1\.1|http2|verbose)$/.test(a)) continue;
      const long = /^--(output|write-out|header|max-time|connect-timeout|resolve|retry)(?:=(.*))?$/.exec(a);
      if (!long) return false;
      const v = long[2] ?? args[++i];
      if (v === undefined || !value(long[1]!, v)) return false;
    } else if (a.startsWith("-") && a.length > 1) {
      for (let k = 1; k < a.length; k++) {
        const f = a[k]!;
        if ("sSIikLf46v".includes(f)) continue;
        if (!"owHm".includes(f)) return false;
        const v = a.slice(k + 1) || args[++i];
        if (v === undefined || !value(f, v)) return false;
        break;
      }
    } else {
      // Web pages only (other protocols can write; curl also guesses them from names like dict.host), and never the cloud's key service.
      if ((a.includes("://") && !/^https?:\/\//i.test(a)) || /^(?:file|gopher|dict|ftp|ftps|sftp|scp|tftp|ldaps?|smtps?|imaps?|pop3s?|telnet|mqtt)[:.]/i.test(a) || /169\.254\.|metadata\.google\.internal|\[?fd00:ec2/i.test(a)) return false;
      urls++;
    }
  }
  return urls > 0 || args.includes("--version");
}

function readsDocker(args: string[], depth: number): boolean {
  const [sub, ...rest] = args;
  if (!sub) return false;
  const inspects = (a: string[]): boolean => !a.some((x) => /\.Env\b|\{\{\s*json\s+\.(?:Config)?\s*\}\}/i.test(x));
  if (["ps", "images", "version", "info", "top", "port", "history", "logs", "diff"].includes(sub)) return true;
  if (sub === "stats") return rest.includes("--no-stream");
  if (sub === "inspect") return inspects(rest);
  if (sub === "system") return rest[0] === "df";
  if (["network", "volume", "image", "container"].includes(sub)) return rest[0] === "ls" || (rest[0] === "inspect" && inspects(rest)) || (sub === "container" && rest[0] === "logs");
  if (sub === "compose") {
    let k = 0;
    while (/^(?:-f|-p|--file|--project-name|--project-directory)$/.test(rest[k] ?? "") || /^--(?:file|project-name|project-directory)=/.test(rest[k] ?? "")) k += rest[k]!.includes("=") ? 1 : 2;
    // Not `config`: it prints the passwords the file is filled in with.
    return ["ps", "logs", "images", "top", "port", "version", "ls"].includes(rest[k] ?? "");
  }
  if (sub === "exec") {
    let k = 0;
    while (rest[k]?.startsWith("-")) {
      if (/^-[itT]+$|^--(?:interactive|tty)$/.test(rest[k]!)) k++;
      else if (/^(?:-u|-w|--user|--workdir)$/.test(rest[k]!)) k += 2;
      else return false;
    }
    // No shell here: the words after the container are the program and its arguments.
    return readsOne(rest.slice(k + 1).map((text) => ({ text, glob: false })), depth + 1);
  }
  return false;
}

/** GNU programs take shortened long switches (--outp for --output), so only the listed ones pass. */
const longOnly = (args: string[], allowed: RegExp): boolean => args.every((a) => !a.startsWith("--") || a === "--" || allowed.test(a));

/** One program on the server, with its arguments. */
function readsOne(words: Word[], depth = 0): boolean {
  if (!words.length || depth > 3 || words[0]!.glob) return false;
  const first = words[0]!.text;
  // A program given by path must be a system one: /tmp/ls is not ls.
  if (first.includes("/") && !/^\/(?:usr\/)?s?bin\/[\w.[-]+$/.test(first)) return false;
  const p = first.slice(first.lastIndexOf("/") + 1);
  const rest = words.slice(1);
  const args = rest.map((w) => w.text);
  const line = args.join(" ");
  if (args.some((a) => SECRET.test(a))) return false;
  if (!MAY_GLOB.has(p) && rest.some((w) => w.glob)) return false;
  if (p === "printf" && args[0]?.startsWith("-v")) return false; // sets a variable (PATH) for what follows
  if (ALWAYS_READS.has(p)) return true;
  switch (p) {
    case "timeout": {
      let k = 0;
      while (args[k]?.startsWith("-")) k += args[k] === "-k" || args[k] === "-s" ? 2 : 1;
      return /^\d+(?:\.\d+)?[smh]?$/.test(args[k] ?? "") && readsOne(rest.slice(k + 1), depth + 1);
    }
    case "command": return /^-[vV]$/.test(args[0] ?? "") && args.length > 1;
    case "file": return !args.some((a) => /^-[a-zA-Z]*C/.test(a)) && longOnly(args, /^--(?:brief|mime|mime-type|dereference)$/);
    case "jq": return !args.some((a) => /\benv\b|\$ENV/i.test(a)); // env prints the server's secrets
    case "getent": return !args.some((a) => /shadow/i.test(a));
    case "date": return only(args, { flags: /^(?:-[uR]|-I\w*|--utc|--iso-8601(?:=\w+)?|--rfc-\S+|--date=.*)$/, values: /^(?:-d|--date)$/, plain: /^\+/ });
    case "hostname": return only(args, { flags: /^(?:-[fiIsdAay]+|--(?:fqdn|short|ip-address|all-ip-addresses|domain))$/ });
    case "sort": return !args.some((a) => /^-[a-zA-Z]*o/.test(a)) && longOnly(args, /^--(?:reverse|unique|numeric-sort|human-numeric-sort|version-sort|key=.+|field-separator=.+)$/);
    case "uniq": return args.filter((a, i) => !a.startsWith("-") && !/^-[fsw]$/.test(args[i - 1] ?? "")).length <= 1;
    case "diff": return !args.some((a) => /^-[a-zA-Z]*r/.test(a)) && longOnly(args, /^--(?:brief|unified(?:=\d+)?|side-by-side)$/);
    case "grep": case "egrep": case "fgrep": return !args.some((a) => /^-[a-zA-Z]*[rRd]/.test(a)) && longOnly(args, /^--(?:color(?:=\w+)?|extended-regexp|fixed-strings|ignore-case|invert-match|count|line-number|only-matching|quiet|word-regexp|max-count=\d+)$/);
    case "rg": return args.filter((a) => !a.startsWith("-")).length === 1 && args.every((a) => !a.startsWith("-") || /^-[invFcowx]+$/.test(a));
    case "awk": {
      // Printing fields only: awk can also run programs and write files.
      let k = 0;
      while (/^-[Fv]/.test(args[k] ?? "")) k += args[k]!.length > 2 ? 1 : 2;
      return /^\s*(?:\/(?:\\.|[^/\\])*\/\s*)?\{\s*print(?:\s*(?:\$(?:\d+|NF)|NR|NF|"(?:[^"\\\\]|\\\\[tn])*"|,))*\s*;?\s*\}\s*$/.test(args[k] ?? "") && args.slice(k + 1).every((a) => !a.startsWith("-"));
    }
    case "sed": {
      // Printing and substituting to the screen only: no -i, no script file, none of the commands that write or run.
      const scripts: string[] = [];
      let plain = 0;
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (/^-[nEr]+$/.test(a)) continue;
        if (a === "-e") scripts.push(args[++i] ?? "");
        else if (a.startsWith("-")) return false;
        else if (!scripts.length && !plain++) scripts.push(a);
      }
      const address = "(?:\\d+|\\$|/(?:\\\\.|[^/\\\\])*/)";
      const print = new RegExp(`^(?:${address}(?:,${address})?)?p$`);
      const swap = /^s([/|@#,:])(?:\\.|(?!\1)[^\\])*\1(?:\\.|(?!\1)[^\\])*\1[gIip0-9]*$/;
      return scripts.length > 0 && scripts.every((s) => s.split(/;(?=\s*(?:\d|\$|p|s[/|@#,:]))/).every((x) => print.test(x.trim()) || swap.test(x.trim())));
    }
    case "find": return only(args, { flags: /^-(?:print|print0|ls|o|a|not|and|or|empty|readable|executable|writable|prune|L|P|H)$/, values: /^-(?:name|iname|type|maxdepth|mindepth|mtime|mmin|size|path|ipath|newer|user|group|perm|printf|regex|iregex)$/, plain: true });
    case "ps": return !args.some((a, i) => a === "-E" || (/^[a-zA-Z]+$/.test(a) && a.includes("e") && !/^(?:-[a-zA-Z]*[opuCUg]|--sort)$/.test(args[i - 1] ?? "")));
    case "top": return /(?:^| )-[a-zA-Z]*b/.test(line) && only(args, { flags: /^-[bcH]*(?:n\d*)?$|^-[bcH]+$/, values: /^-(?:[bcH]*n|o|d)$/, plain: /^\d+$/ });
    case "ss": return only(args, { flags: /^(?:-[tulnpxa46seimorHw]+|--(?:listening|tcp|udp|numeric|processes|summary|all))$/, plain: true });
    case "netstat": return only(args, { flags: /^-[tulnpaersiW46]+$/ });
    case "lsof": return !args.some((a) => a.startsWith("-D"));
    case "ip": {
      let k = 0;
      while (/^-(?:br|brief|4|6|j|json|s|d|o|c|h)$/.test(args[k] ?? "")) k++;
      return /^(?:a|addr|address|r|route|l|link|n|neigh)$/.test(args[k] ?? "") && (args[k + 1] === undefined || /^(?:show|list|ls|get)$/.test(args[k + 1]!));
    }
    case "iptables": case "ip6tables": return args.some((a) => /^(?:-S|-L|--list|--list-rules)$/.test(a)) && only(args, { flags: /^(?:-[SLnv]+|--line-numbers|--list|--list-rules)$/, values: /^-t$/, plain: /^[\w-]+$/ });
    case "ufw": return /^status(?: (?:verbose|numbered))?$/.test(line);
    case "fuser": return only(args, { flags: /^-v$/, plain: true });
    case "systemctl": {
      const verbs: string[] = [];
      const flags = /^(?:--no-pager|-l|--full|--plain|--no-legend|--all|-a|--failed|--quiet|-q|--user|--type=.+|--state=.+|--lines=\d+|-n\d+)$/;
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (/^(?:-n|-t)$/.test(a)) i++;
        else if (a.startsWith("-")) { if (!flags.test(a)) return false; }
        else verbs.push(a);
      }
      return verbs.length === 0 || /^(?:status|is-active|is-enabled|is-failed|list-units|list-unit-files|list-timers)$/.test(verbs[0]!);
    }
    case "journalctl": return only(args, { flags: /^(?:--no-pager|-[exbkrqfa]+|-n\d+|--unit=.+|--lines=\d+|--priority=.+|--since=.+|--until=.+|--output=.+|--disk-usage|--quiet|--list-boots|--utc|--no-hostname|-b-?\d+)$/, values: /^(?:-[exbkrqfa]*[unpot]|--unit|--lines|--since|--until|--priority|--output)$/, plain: /^-?\d+$/ });
    case "nginx": return args.length > 0 && only(args, { flags: /^-[tTvVq]+$/ });
    case "certbot": return line === "certificates" || line === "--version";
    case "resolvectl": return /^(?:status|query|statistics)\b/.test(line);
    case "dpkg": return /^(?:-l|-s|-L|-S|--list|--status|--listfiles|--search|--version)$/.test(args[0] ?? "") && args.slice(1).every((a) => !a.startsWith("-"));
    case "dpkg-query": return only(args, { flags: /^(?:-[WlsLS]|--show|--list|--status|-f=.*|--showformat=.*)$/, values: /^(?:-f|--showformat)$/, plain: true });
    case "apt-cache": return /^(?:policy|show|madison|depends|search)\b/.test(line) && args.every((a) => !a.startsWith("-"));
    case "apt": return args[0] === "list" && only(args.slice(1), { flags: /^--(?:installed|upgradable|all-versions)$/, plain: true });
    case "tar": return /^-?(?=[a-zA-Z]*t)[tzjJvf]+$/.test(args[0] ?? "") && args.slice(1).every((a) => !a.startsWith("-"));
    case "gzip": return /^-[lt]v?$/.test(args[0] ?? "") && args.slice(1).every((a) => !a.startsWith("-"));
    case "unzip": return /^-[lt]q?$/.test(args[0] ?? "") && args.slice(1).every((a) => !a.startsWith("-"));
    case "curl": return readsCurl(args);
    case "docker": return readsDocker(args, depth);
    case "psql": return readsPsql(args);
    case "mysql": case "mariadb": {
      const at = args.findIndex((a) => a === "-e" || a === "--execute");
      return at >= 0 && readsSql(args[at + 1] ?? "") && only(args.filter((_, i) => i !== at && i !== at + 1), { flags: /^(?:-[NBt]+|-p.+)$/, values: /^-[uhPD]$/, plain: /^\w+$/ });
    }
    case "redis-cli": return /^(?:(?:-h|-p|-n|-a) \S+ )*(?:get|mget|keys|scan|ttl|type|info|dbsize|hget|hgetall|lrange|smembers|exists|ping)(?: [^-]\S*)*$/i.test(line);
    case "kubectl": return /^(?:get|describe|logs|top)\b/.test(line) && !/secret/i.test(line);
    case "pm2": return /^(?:ls|list|status|logs)\b/.test(line);
    default: return false;
  }
}

/** Only looks: every part of the command sent to the server is on the list above. */
export function remoteReadOnly(command: string): boolean {
  const parts = lex(command, (target) => target === "/dev/null");
  return !!parts?.length && parts.every((words) => readsOne(words));
}

// ssh's own switches that change nothing here or there. Not -L -R -D -W (tunnels), -f -N -M -S (stays behind), -F -E -I -A.
const SSH_SWITCH = /^-[46qTtnCvxak]+$/;
const SSH_OPTION = /^(?:(?:BatchMode|ConnectTimeout|ConnectionAttempts|StrictHostKeyChecking|ServerAliveInterval|ServerAliveCountMax|LogLevel|IdentitiesOnly|IdentityFile|Port|User|PreferredAuthentications|PasswordAuthentication|PubkeyAuthentication|NumberOfPasswordPrompts|HostKeyAlias|AddressFamily|RequestTTY)[= ][\w.@:\/~,+-]+|UserKnownHostsFile=\/dev\/null)$/i;
/** A user, port, key file or jump host: plain characters only (ssh puts some of them into a shell line). */
const SSH_VALUE = /^[\w.@:\/~,+[\]][\w.@:\/~,+ [\]-]*$/;

/** One `ssh [options] host command` (a `timeout 20` in front is fine) whose command only looks at the server. */
export function sshReadOnly(part: string): boolean {
  // On this computer the line may only send what it prints to a scratch file or a file inside the project.
  const commands = lex(part, (t) => t === "/dev/null" || (!t.includes("..") && !t.includes("/.") && (/^\/(?:private\/)?tmp\/[\w./-]+$/.test(t) || /^\w[\w./-]*$/.test(t))));
  // ~/path (a key file) is this computer's home folder, not a pattern.
  if (commands?.length !== 1 || commands[0]!.some((w) => w.glob && !/^~\/[\w./-]+$/.test(w.text))) return false;
  const w = commands[0]!.map((x) => x.text);
  let i = 0;
  if (w[i] === "timeout") { i++; while (w[i]?.startsWith("-")) i += w[i] === "-k" || w[i] === "-s" ? 2 : 1; if (!/^\d+(?:\.\d+)?[smh]?$/.test(w[i++] ?? "")) return false; }
  if (!/^(?:\/usr\/bin\/)?ssh$/.test(w[i++] ?? "")) return false;
  let host = "";
  while (i < w.length) {
    const a = w[i]!;
    if (a === "--") { i++; if (!host) host = w[i++] ?? ""; if (w[i] === "--") i++; break; }
    if (SSH_SWITCH.test(a)) i++;
    else if (/^-[ilpJo]/.test(a)) {
      const value = a.slice(2) || w[++i];
      if (value === undefined || !(a[1] === "o" ? SSH_OPTION : SSH_VALUE).test(value)) return false;
      i++;
    } else if (a.startsWith("-")) return false;
    else if (!host) { host = a; i++; }
    else break;
  }
  if (!/^(?:ssh:\/\/)?(?:[\w.-]+@)?[\w.[\]:-]+$/.test(host) || host.startsWith("-")) return false;
  // ssh joins what is left with spaces and the server's shell reads it again.
  return remoteReadOnly(w.slice(i).join(" "));
}
