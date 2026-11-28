import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { reporter, sleep, waitFor } from "./lib/harness.mjs";

const t = reporter();
const out = realpathSync(mkdtempSync(join(tmpdir(), "permissions-test-")));
process.env.OPSCODE_CLAUDE_BG_IDLE_MS = "250";
process.env.OPSCODE_CLAUDE_BG_SETTLE_MS = "100";
process.env.OPSCODE_FAKE_FREE_BYTES_FILE = join(out, "free");
writeFileSync(process.env.OPSCODE_FAKE_FREE_BYTES_FILE, "999999999999");
try {
  const sources = ["permissions", "turns", "chats", "methods", "upgrade", "voiceagent/index", "engines/claude", "engines/codex", "engines/acp", "engines/safety", "agent/agent"];
  await build({
    entryPoints: Object.fromEntries(sources.map((name) => [name.replaceAll("/", "-"), `src/runtime/${name}.ts`])),
    banner: { js: 'import { createRequire as permissionsRequire } from "node:module"; const require = permissionsRequire(import.meta.url);' },
    bundle: true, splitting: true, platform: "node", format: "esm", outdir: out,
    external: ["ws", "electron", "node-pty", "sherpa-onnx-node"], outExtension: { ".js": ".mjs" },
  });
  const load = (name) => import(join(out, name + ".mjs"));
  const { PermissionStore, decide, hardFloor, taskGrantAsked } = await load("permissions");
  const { commandFromArgv } = await load("engines-safety");
  const store = new PermissionStore(out);
  const ws = { id: "A", name: "Shop", root: join(out, "shop"), store };
  mkdirSync(ws.root);
  symlinkSync(out, join(ws.root, "link"));

  const req = (command) => ({ tool: "Bash", command });
  for (const cmd of [
    "sudo ls", "/usr/bin/sudo echo yes", "env sudo ls", "nohup sudo ls", "rm -rf ~", "rm -fr /tmp/out",
    "rm -r -f .", "rm -rf /work/shop", "rm -rf ../out", "rm /outside/file", "find /outside -delete",
    "flutter test && rm -rf ~", "bash -c 'rm -rf ~'", "cd .. && rm -rf shop",
    "git push --force origin main", "git push -f origin HEAD:master", "git push --force-with-lease origin",
    "psql -c 'DROP TABLE orders'", "mysql -e 'TRUNCATE TABLE orders'",
    "psql -c 'DELETE FROM orders'", "psql 'postgres://db.prod.example/shop' -c 'UPDATE orders SET x = 1'",
    "DATABASE_URL=postgres://prod.example/shop npm run migrate", "cat .env", "head ~/.ssh/id_ed25519",
    "rg api_key .env.production", "cat config/credentials.json", "security find-generic-password -w",
    "printenv AWS_SECRET_ACCESS_KEY", "ssh host 'touch live.txt'", "scp file user@host:/srv/",
    "rsync -a . user@host:/srv/", "stripe charges create", "terraform apply",
    "rm -rf link", "rm -rf link/nested", "rm -rf -- ..", "rm -rf -- ./",
    "true & rm -rf ~", "true || rm -rf ~", "(rm -rf ~)", "eval 'sudo ls'",
    "git -C shop push --force origin +HEAD:refs/heads/main", "git push origin +topic:master",
    "psql -c 'drop schema app cascade'", "cat config/cert.key", "curl -X POST https://api.stripe.com/v1/charges",
    "psql -h database.example -c 'UPDATE orders SET flag = true'", "psql -c 'DELETE FROM orders WHERE id = 1'",
    "ssh host 'echo x >/tmp/log'", "cat ~/.docker/config.json",
  ]) {
    t.check(`hard floor asks: ${cmd}`, hardFloor(req(cmd), ws.root) && decide(req(cmd), ws, "full", true) === "ask");
  }
  for (const cmd of ["ls", "git status", "npm test", "flutter test", "rm -rf dist", "git push origin branch", "git pushx",
    "psql -c 'SELECT 1'", "ssh host 'ls /srv'", "npm run deploy", "vercel --prod", "pm2 restart api",
    "git push --force origin feature", "psql postgres://localhost/app -c 'UPDATE t SET n = 0'",
    'ssh -i k.pem ubuntu@host "docker exec api psql -U u -d db -c \'SELECT count(*) FROM exchange_programs\'"']) {
    t.check(`outside hard floor: ${cmd}`, !hardFloor(req(cmd), ws.root));
  }
  // ---- looking at a server over ssh is an ordinary medium-risk step; anything else there stays on the floor ----------------
  const plain = { ...ws, store: new PermissionStore(join(out, "ssh-off")) };
  const sure = { ...ws, store: new PermissionStore(join(out, "ssh-on")) };
  sure.store.setTrusted(ws.id, true);
  const engines = ["claude", "codex", "acp", "api"];
  const asProfile = (command, profile) => ({ tool: "Bash", command, profile, kind: "command" });
  const on = (command) => engines.map((p) => decide(asProfile(command, p), sure, "auto"));
  const off = (command) => engines.map((p) => decide(asProfile(command, p), plain, "auto"));
  const LOOKS = [
    "ssh vps 'docker compose -f /srv/app/compose.yaml ps --format \"{{.Name}} {{.Status}}\"; systemctl is-active nginx crm-web'",
    "ssh vps 'curl -s -o /dev/null -w \"api %{http_code}\\n\" --max-time 5 http://localhost:4007/health'",
    "ssh -o BatchMode=yes -o ConnectTimeout=10 -i k.pem root@10.0.0.5 'cat /etc/os-release; nproc; command -v certbot; nginx -t; ufw status; ip -brief addr'",
    "ssh vps 'systemctl --no-pager -l status docker | head -15; journalctl -u nginx -n 50 --no-pager; ss -lntp | grep nginx'",
    "ssh vps 'docker compose version; docker system df; docker stats --no-stream; getent ahostsv4 shop.example; dig +short shop.example'",
    "ssh vps 'docker exec api-db psql -U app -d app -Atc \"SELECT count(*) FROM orders\"'",
    "ssh vps \"dpkg-query -W -f='\\${Package} \\${Version}\\n' docker.io 2>/dev/null; apt-cache policy docker.io; apt list --installed\"",
    "ssh vps 'sed -n 1,40p /etc/nginx/nginx.conf && grep -i error /var/log/nginx/error.log | tail -20 | awk \"{print \\$1, \\$2}\"'",
    "timeout 20 ssh vps 'df -h; free -h; uptime'",
    "ssh -i ~/.ssh/k.pem ubuntu@10.0.0.5 'ufw status'",
    "/bin/zsh -lc \"ssh -o BatchMode=yes vps 'ufw status verbose; ls /etc/nginx/sites-enabled'\"",
  ];
  const wrongOn = LOOKS.filter((c) => on(c).some((v) => v !== "allow"));
  // Two of these use only what already counted as harmless (cat, grep, df…): those stay free without self-approval, as before.
  const harmless = (c) => c.includes("sed -n 1,40p") || c.startsWith("timeout 20");
  const wrongOff = LOOKS.filter((c) => off(c).some((v) => v !== (harmless(c) ? "allow" : "ask")));
  t.check("read-only server checks are allowed with self-approval in Auto", !wrongOn.length, wrongOn.join(" | "));
  t.check("…and still ask without it (medium risk)", !wrongOff.length, wrongOff.join(" | "));
  t.check("…Supervised still asks, read-only mode does not widen", LOOKS.every((c) => decide(asProfile(c, "claude"), sure, "supervised") === "ask") && decide(asProfile(LOOKS[0], "claude"), sure, "read") === "deny");
  t.check("the simplest ones stay free, as before", ["ssh vps 'docker ps'", "ssh vps 'ls /srv'", "timeout 20 ssh vps \"docker ps; df -h\""].every((c) => on(c).every((v) => v === "allow") && off(c).every((v) => v === "allow")));
  const WRITES = [
    // named by the person
    "docker compose down", "docker compose up -d", "docker compose pull", "docker compose -f /srv/c.yaml down", "docker rm -f api", "docker stop api", "docker run alpine", "rm -rf /srv/x", "rm /srv/x", "mv /srv/a /srv/b", "cp /srv/a /etc/a",
    "systemctl restart nginx", "systemctl --no-pager stop nginx", "systemctl enable nginx", "systemctl reload nginx", "apt install nginx", "apt-get -y upgrade", "yum install x", "chmod 777 /etc/x", "chown root /srv/x",
    "sed -i s/a/b/ /etc/x", "echo x > /etc/x", "echo x >> notes.txt", "psql -c \"DELETE FROM orders\"", "mysql -e \"UPDATE t SET a=1\"", "sudo docker ps", "sudo ls",
    // what today's old check let through
    "awk \"BEGIN{system(\\\"rm -rf /srv/x\\\")}\"", "journalctl --vacuum-size=1M", "find /srv -fls /etc/x", "sort -o /etc/hosts /tmp/x", "sort --outp=/etc/hosts /tmp/x", "uniq /tmp/a /etc/b", "xxd -r /tmp/a /etc/b", "date -s 2020-01-01",
    "hostname newname", "yq -i .a=1 /etc/x.yml", "npm test", "ss -K dst 10.0.0.1", "tar -tf x --to-command=sh", "curl -o /tmp/x https://a.example/x", "rg --pre sh x",
    // tricks
    "find /srv -delete", "find /srv {-delete,}", "find /srv -name x -exec rm {} +", "ls; reboot", "ls && rm x", "ls || rm x", "ls | sh", "ls & rm x", "ls\nrm x", "echo $(rm x)", "echo `rm x`", "(rm x)", "{ rm x; }", "FOO=1 ls", "/tmp/ls", "env rm x", "xargs rm", "bash -s",
    "curl -d a=1 http://localhost/x", "curl -X DELETE http://localhost/x", "curl -K /tmp/c http://localhost/", "curl -w \"@/etc/x\" http://localhost/", "curl dict://localhost:6379/flushall", "curl http://169.254.169.254/latest/meta-data/",
    "docker exec api sh -c \"rm x\"", "docker exec api rm x", "docker exec -d api ls", "docker compose exec api ls", "docker compose config", "docker inspect -f \"{{.Config.Env}}\" api", "docker system prune -f", "docker volume rm data", "docker stats",
    "psql -f x.sql", "psql -c \"SELECT pg_terminate_backend(1)\"", "psql -c \"SELECT * INTO copy FROM t\"", "psql -c \"\\\\! rm x\"", "psql -o /etc/x -c \"SELECT 1\"", "printf -v PATH /tmp", "awk \"{print \\\"\\\\\\\"\\\"; system(\\\"id\\\")}\"", "awk -f /tmp/x.awk", "awk \"{print > \\\"/etc/x\\\"}\"", "nginx -s reload", "ufw disable", "ip link set eth0 down", "ip route del default", "iptables -F", "fuser -k 80/tcp",
    "crontab -r", "kill 1", "reboot", "tee /etc/x", "git pull", "python3 x.py", "node -e 1", "pm2 restart api",
    // secrets
    "cat /srv/app/.env", "cat /srv/app/.e*", "cat /etc/shadow", "cat /proc/1/environ", "head /root/.ssh/id_ed25519", "grep -r password /srv", "env", "printenv", "ps eww", "ps auxe", "cat /opt/app/api-key.txt", "jq -n env",
  ];
  const wrap = (r) => `ssh vps '${r.replaceAll("'", "'\\''")}'`;
  const leaked = WRITES.map(wrap).filter((c) => !hardFloor(req(c), ws.root) || on(c).some((v) => v !== "ask") || off(c).some((v) => v !== "ask") || decide(req(c), sure, "full") !== "ask");
  t.check(`all ${WRITES.length} server writes, tricks and secret reads stay on the floor (self-approval on or off, Full too)`, !leaked.length, leaked.join(" | "));
  const SHAPES = [
    "scp file vps:/srv/", "rsync -a . vps:/srv/", "cat a | ssh vps 'cat > /tmp/x'", "ssh vps", "ssh vps bash -s <<'E'\nrm x\nE", "ssh vps 'ls' > /etc/hosts", "ssh vps 'ls' > .git/hooks/pre-commit", "ssh vps \"cat $(rm x)\"",
    "ssh -i ~/.ssh/k.pem vps 'rm x'", "ssh -o ProxyCommand=evil vps ls", "ssh -o PermitLocalCommand=yes -o LocalCommand=evil vps ls", "ssh vps -oProxyCommand=evil ls", "ssh -F /tmp/cfg vps ls", "ssh -L 80:localhost:80 vps ls", "ssh -J 'a;evil' vps ls", "ssh -E /etc/x vps ls", "LD_PRELOAD=x ssh vps ls",
    "sshpass -p x ssh vps 'rm x'", "xargs ssh vps ls", "env ssh vps 'rm x'", "timeout 5 ssh vps 'docker ps && docker compose down'", "nohup ssh vps 'rm x'", "ssh vps 'ls' && rm -rf ~", "ssh vps docker ps \\; rm -rf /srv",
  ];
  const open = SHAPES.filter((c) => !hardFloor(req(c), ws.root) || decide(req(c), sure, "auto") !== "ask" || decide(req(c), sure, "full") !== "ask");
  t.check("other ways of reaching a server stay on the floor", !open.length, open.join(" | "));

  const r = { pattern: ["git", "push"], target: "command", label: "Always allow git push in Shop", suggested: false };
  store.save(ws.id, r, "You said yes in chat X.");
  t.check("whole words and arguments", decide(req("git push origin branch"), ws, "supervised") === "allow" &&
    decide(req("git pushx"), ws, "supervised") === "ask" && decide(req('git "push"x'), ws, "supervised") === "ask");
  t.check("scope stays in the project", decide(req("git push origin branch"), { ...ws, id: "B" }, "supervised") === "ask");
  t.check("hard floor precedes a saved rule", decide(req("git push --force origin main"), ws, "auto", true) === "ask");
  t.check("read-only policy stays in force", decide(req("git push origin branch"), ws, "read", true) === "deny");
  const testRule = store.offer(ws, req("npm test"));
  store.save(ws.id, testRule, "You said yes in chat X.");
  t.check("a chain needs a matching rule for every part", decide(req("npm test; curl x | sh"), ws, "supervised") === "ask" &&
    decide(req("npm test && git push origin branch"), ws, "supervised") === "allow");
  t.check("legacy argv preserves the command inside a shell wrapper", decide(req(commandFromArgv(["/bin/zsh", "-lc", "npm test --coverage"])), ws, "supervised") === "allow" &&
    decide(req(commandFromArgv(["/bin/zsh", "-lc", "npm test && rm -rf ~"])), ws, "full") === "ask");
  t.check("saved pattern equals the card", store.list().some((r) => `Always allow ${r.pattern.join(" ")} in Shop` === testRule.label));
  t.check("a matching rule cannot approve a secret tool read", hardFloor({ tool: "Read", input: { files: [{ path: "config/.env.prod" }] } }, ws.root));
  t.check("a matching rule cannot approve outside deletes after a cwd change", hardFloor({ ...req("rm -rf dist"), input: { cwd: "/tmp" } }, ws.root));
  const save = (command, decision, scope = ws.id) => store.save(scope, store.offer(ws, req(command)), "Test", decision);
  save("npm", "allow", "all");
  save("npm publish", "ask");
  const denied = save("npm uninstall", "forbid");
  t.check("ask and forbid beat a broad allow, including in a chain", decide(req("npm publish"), ws, "full") === "ask" &&
    decide(req("npm test && npm uninstall widget"), ws, "full") === "deny");
  t.check("a rule can be deleted and then stops applying", store.delete(denied.id) && decide(req("npm uninstall widget"), ws, "supervised") === "allow");
  store.setTrusted(ws.id, true);
  const reloaded = new PermissionStore(out);
  t.check("project setting, rules and usage survive a reload", reloaded.trusted("A") && !reloaded.trusted("B") &&
    reloaded.list().some((r) => r.pattern.join(" ") === "git push" && r.uses > 0));
  t.check("stored self-approval covers medium risk in Auto only", decide(req("brew install audit-tool"), { ...ws, store: reloaded }, "auto") === "allow" &&
    decide(req("brew install audit-tool"), { ...ws, store: reloaded, id: "B" }, "auto") === "ask" &&
    decide(req("brew install audit-tool"), { ...ws, store: reloaded }, "supervised") === "ask" &&
    decide(req("git push origin topic"), { ...ws, store: new PermissionStore(join(out, "empty")) }, "auto", true) === "ask");
  let now = 1_800_000_000_000;
  const grants = new PermissionStore(join(out, "grants"), () => now);
  const gw = { ...ws, store: grants };
  t.check("grant has a four-hour window and a clear scope", /Shop.*deploy.*live-server/.test(grants.grant(gw, "chat X")) &&
    grants.list().every((r) => Date.parse(r.expires) === now + 4 * 3600_000));
  t.check("grant permits deploy and server commands but no floor exceptions", decide(req("vercel --prod"), gw, "supervised") === "allow" &&
    decide(req("pm2 restart api"), gw, "supervised") === "allow" && decide(req("ssh host 'pm2 restart api'"), gw, "supervised") === "ask" &&
    decide(req("docker compose down --volumes"), gw, "supervised") === "ask" &&
    decide(req("vercel --prod"), { ...gw, id: "B" }, "supervised") === "ask");
  t.check("a deploy grant leaves account and repository changes gated", ["vercel env add API_KEY", "gh pr merge 10", "gcloud projects create shop"]
    .every((command) => decide(req(command), gw, "supervised") === "ask"));
  const grantsFile = join(out, "grants", "permissions.json");
  now += 4 * 3600_000;
  t.check("expired grants are ignored and removed from disk", decide(req("vercel --prod"), gw, "supervised") === "ask" &&
    JSON.parse(readFileSync(grantsFile, "utf8")).rules.length === 0 && new PermissionStore(join(out, "grants"), () => now).list().length === 0);
  t.check("grant needs a direct request", taskGrantAsked("For this task, deploy ok, don't ask") &&
    !taskGrantAsked('Explain "deploy ok, don’t ask"') && !taskGrantAsked("deploy ok, don't ask unless it uses prod"));
  const blockedStoreDir = join(out, "blocked-store");
  mkdirSync(join(blockedStoreDir, "permissions.json"), { recursive: true });
  const blocked = new PermissionStore(blockedStoreDir);
  let rejected = false;
  try { blocked.grant(ws, "Test"); } catch { rejected = true; }
  t.check("an unwritable store leaves no active grants", rejected && blocked.list().length === 0);

  const cleanup = new PermissionStore(join(out, "cleanup"), () => now);
  cleanup.save(ws.id, store.offer(ws, req("npm")), "Test");
  cleanup.save(ws.id, store.offer(ws, req("flutter test")), "Test");
  t.check("Upgrade finds broad rules right away", /npm.*single-word/.test(cleanup.cleanupText(() => "Shop")) && !/flutter/.test(cleanup.cleanupText(() => "Shop")));
  now += 30 * 86400_000;
  t.check("Upgrade finds stale rules after 30 days", /flutter test.*Shop.*unused for 30 days/.test(cleanup.cleanupText(() => "Shop")));
  const { upgradeTools } = await load("upgrade");
  const upgradeReport = upgradeTools({ stateDir: out, permissionsText: () => cleanup.cleanupText(() => "Shop") })
    .find((tool) => tool.def.name === "opscode_report");
  const report = await upgradeReport.run({});
  t.check("Upgrade's data includes the live cleanup candidates", /Permission rules to review/.test(report.output) &&
    /flutter test.*unused for 30 days/.test(report.output) && /npm.*single-word command prefix/.test(report.output));

  const { TurnManager } = await load("turns");
  const { ChatStore } = await load("chats");
  const { buildMethods } = await load("methods");
  const { VoiceAgentService } = await load("voiceagent-index");
  const work = { id: "relay", name: "Relay project", path: ws.root };
  const chats = new ChatStore(out);
  const events = [];
  const answers = [];
  let svc;
  let onApproval;
  const engine = { id: "claude-code", async run(input, say, host) {
    if (host.chat.voice || !input.text.startsWith("Check")) return;
    const request = req(input.text.includes("lint") ? "npm run lint" : "flutter test");
    const id = "same-call-id";
    host.toolStart({ call_id: id, tool: "Bash", summary: "Run " + request.command, detail: request.command }, false);
    answers.push({ chat: host.chat.id, allowed: await host.askApproval(id, { permissionRequest: request }) });
    host.toolEnd(id, { output: "Fake", is_error: false });
    say("Done.");
  } };
  const tm = new TurnManager({ permissions: store, chats, workspace: () => work, rootOf: () => work.path, defaultMode: () => "supervised",
    engine: () => engine, log() {}, doneCheckOn: () => false, broadcast(m) {
      if (m.method === "turn.event") {
        events.push(m.params);
        svc?.observe(m.params);
        if (m.params.type === "approval_request") onApproval?.(m.params);
      }
    } });
  const chat = chats.create(work.id, "supervised");
  const first = tm.submit(work.id, chat.id, "Check lint");
  if (!await waitFor(() => tm.pendingApprovals(chat.id)?.cards.length === 1)) throw new Error("Fake worker never opened its approval.");
  svc = new VoiceAgentService({ permissions: store, turns: tm, chats, workspace: () => work, rootOf: () => work.path, workspaces: () => [work],
    defaultEngine: () => ({ engine: "claude-code" }), engineProblem() {}, broadcast() {}, log() {}, mcpUrl: () => "http://unused",
    settings: () => ({ default_mode: "auto", voice_locale: "auto", tts_locale: "auto" }),
    voice: { status: async () => ({ helper: true, available: true, installed: true }), converse: () => ({ session: "voice" }), stop() {}, vad() {} },
    tts: { status: () => ({ installed: true }), warm() {}, release() {}, stop() {}, finish() {}, busy: () => false } });
  const session = await svc.start({ workspace_id: work.id, chat_id: chat.id });
  svc.s.workers[0].pending = []; // The event can be absent from the voice snapshot.
  svc.say(session.session, "approve");
  t.check("spoken approve reaches the exact lint request after a late attach", await waitFor(() => answers.some((a) => a.chat === chat.id && a.allowed)) &&
    events.some((e) => e.turn_id === first.turn_id && e.call_id === "same-call-id" && e.type === "approval_resolved" && e.approved));
  await tm.whenDone(first.turn_id);
  let suggested;
  onApproval = (ev) => {
    if (ev.chat_id !== chat.id) return;
    suggested = ev.permission;
    tm.approve(ev.turn_id, ev.call_id, true);
  };
  await tm.whenDone(tm.submit(work.id, chat.id, "Check lint again").turn_id);
  t.check("no suggestion on the second approval", suggested?.suggested === false);
  await tm.whenDone(tm.submit(work.id, chat.id, "Check lint a third time").turn_id);
  t.check("after two approvals, the next card suggests the exact rule", suggested?.suggested === true && suggested.label === "Always allow npm run lint in Relay project");
  await tm.whenDone(tm.submit(work.id, chat.id, "Check lint once more").turn_id);
  t.check("the suggestion is only offered once", suggested?.suggested === false);
  onApproval = undefined;
  const next = tm.submit(work.id, chat.id, "Check flutter");
  if (!await waitFor(() => tm.pendingApprovals(chat.id)?.cards.length === 1)) throw new Error("No flutter approval.");
  const shown = tm.pendingApprovals(chat.id).cards[0].permission;
  svc.say(session.session, "Explain what ‘always allow this’ means");
  t.check("mentioning Always does not authorize the waiting rule", tm.pendingApprovals(chat.id).cards.length === 1 &&
    !store.list().some((r) => r.scope === work.id && r.pattern.join(" ") === "flutter test"));
  svc.say(session.session, "next time approve yourself");
  t.check("spoken Always saves exactly the displayed rule", await waitFor(() => store.list().some((r) =>
    r.scope === work.id && JSON.stringify(r.pattern) === JSON.stringify(shown.pattern))));
  await tm.whenDone(next.turn_id);
  svc.say(session.session, "you approve yourself");
  t.check("voice self-approval changes the persisted project setting", new PermissionStore(out).trusted(work.id));
  svc.say(session.session, "deploy ok, don't ask");
  t.check("voice creates a scoped grant", store.list().filter((r) => r.expires && r.scope === work.id).length === 2);
  const other = chats.create(work.id, "supervised");
  svc.addWorker(svc.s, other.id, "Other worker", work);
  const relayA = tm.submit(work.id, chat.id, "Check lint");
  const relayB = tm.submit(work.id, other.id, "Check flutter");
  if (!await waitFor(() => [chat, other].every((c) => tm.pendingApprovals(c.id)?.cards.length === 1))) throw new Error("Two fake workers did not open their approvals.");
  t.check("worker cards route duplicate tool-call IDs by chat", svc.approve(session.session, "same-call-id", true, undefined, chat.id).ok &&
    tm.pendingApprovals(other.id).cards.length === 1 && svc.approve(session.session, "same-call-id", false, undefined, other.id).ok);
  await Promise.all([tm.whenDone(relayA.turn_id), tm.whenDone(relayB.turn_id)]);
  svc.stop(session.session);

  const rpc = buildMethods({ turns: tm, chats, permissions: store, workspaces: { get: () => work } });
  const submit = await rpc.get("turn.submit").handle({ workspace_id: work.id, chat_id: chat.id, text: "deploy ok, don't ask" }, {});
  const typed = await tm.whenDone(submit.turn_id);
  t.check("typed grant confirms the workspace, expiry and exceptions", /Until \d\d:\d\d in Relay project.*Database deletes/.test(typed.text));
  const listed = (await rpc.get("permissions.list").handle({}, {})).rules.find((r) => r.scope === work.id && r.pattern.join(" ") === "flutter test");
  t.check("settings RPC lists and deletes the chosen rule", listed?.project === work.name &&
    (await rpc.get("permissions.delete").handle({ id: listed.id }, {})).ok && !store.list().some((r) => r.id === listed.id));

  const { AgentEngine } = await load("agent-agent");
  const { AcpEngine } = await load("engines-acp");
  const { ClaudeCodeEngine } = await load("engines-claude");
  const { CodexEngine } = await load("engines-codex");
  const fake = (name) => join(process.cwd(), "scripts", "lib", `fake-${name}.mjs`);
  const fakeHome = join(out, "acp-home");
  mkdirSync(fakeHome);
  writeFileSync(join(fakeHome, "fake-auth.json"), "{}");
  process.env.OPSCODE_FAKE_REAL_HOME = process.env.HOME;
  process.env.OPSCODE_FAKE_DEFAULT_ACP_HOME = fakeHome;
  process.env.OPSCODE_FAKE_ENGINE_LOG = join(out, "engines.jsonl");
  const engineStore = { claudePath: () => fake("claude"), codexPath: () => fake("codex"),
    pathOf: () => fake("acp"), settings: () => ({}), setAcpModels() {} };
  const api = new AgentEngine(() => { throw new Error("A model must never be called in this test."); });
  const fakeRead = { kind: "read", def: { name: "read_file" }, describe: () => ({ summary: "Read fake file" }),
    async run() { throw new Error("The file must be blocked or ask first."); } };
  const fakeTool = { kind: "command", def: { name: "run_command" },
    describe: () => ({ summary: "Run fake command" }), async run() { return { output: "Ran the fake tool", is_error: false }; } };
  const engineRun = async (worker, text, host, signal = new AbortController().signal) => {
    let reply = "";
    await worker.run({ text, history: [], signal }, (delta) => { reply += delta; }, host);
    return reply;
  };
  const adapterChecks = [
    ["Claude Code", (host, cmd) => engineRun(new ClaudeCodeEngine(engineStore), `FAKE_BASH=«${cmd}»`, host)],
    ["Codex", (host, cmd) => engineRun(new CodexEngine(engineStore), `FAKE_CMD=«${cmd}»`, host)],
    ["ACP", (host, cmd) => engineRun(new AcpEngine("antigravity", engineStore), "FAKE_CMD " + cmd, host)],
    ["API agent", (host, command) => api.runTool([fakeTool], "fake", "run_command", { command }, new AbortController().signal, host)],
  ];
  const shared = new PermissionStore(join(out, "shared"));
  const sharedWorkspace = { ...ws, store: shared };
  shared.save(ws.id, shared.offer(sharedWorkspace, req("flutter test")), "Same rule for every engine");
  const decisions = [];
  let asks = 0;
  const host = { permissions: sharedWorkspace, root: ws.root, chat: {}, mode: () => "supervised", memory: "",
    toolStart() {}, toolEnd() {}, setEngineState() {}, saveNote() {}, readSkill() {},
    recordApproval: (_tool, _cmd, verdict) => decisions.push(verdict),
    askApproval: async () => { asks++; return false; }, approve: async () => { asks++; return false; } };
  for (const [name, run] of adapterChecks) {
    const start = asks;
    const result = await run(host, "flutter test --coverage");
    t.check(`${name} applies the shared rule`, asks === start && (name === "API agent" ? result?.content === "Ran the fake tool" : decisions.at(-1) === "allow"));
    await run(host, "flutter test && rm -rf ~");
    t.check(`${name} keeps the hard floor above the shared rule`, asks === start + 1);
  }
  t.check("all four adapters increment the very same rule", shared.list()[0].uses === 4);
  // Through each engine's own approval request: Auto with self-approval stored looks at a server without a card; a change asks.
  const trusting = new PermissionStore(join(out, "ssh-engines"));
  trusting.setTrusted(ws.id, true);
  const autoHost = { ...host, permissions: { ...ws, store: trusting }, mode: () => "auto" };
  for (const [name, run] of adapterChecks) {
    const start = asks;
    await run(autoHost, "ssh -o BatchMode=yes vps 'ufw status; systemctl --no-pager status nginx'");
    const looked = asks === start;
    await run(autoHost, "ssh vps 'docker compose down'");
    const asked = asks === start + 1;
    trusting.setTrusted(ws.id, false);
    await run(autoHost, "ssh vps 'ufw status; systemctl --no-pager status nginx'");
    trusting.setTrusted(ws.id, true);
    t.check(`${name}: a server look needs no card with self-approval on, a change does, and without it the look asks too`, looked && asked && asks === start + 2, JSON.stringify([looked, asked, asks - start]));
  }
  writeFileSync(join(ws.root, ".env"), "FAKE_SECRET=only-a-fixture");
  symlinkSync(".env", join(ws.root, "alias.txt"));
  const beginRead = asks;
  const read = (path) => api.runTool([fakeRead], "read-fake", "read_file", { path }, new AbortController().signal, host);
  const escape = await read("../secret.txt");
  t.check("API reads outside the project are blocked before any approval", escape.is_error && /outside the project/.test(escape.content) && asks === beginRead);
  await read("alias.txt");
  t.check("API reads of a symlink to a secret still need approval", asks === beginRead + 1);
  const compoundBranch = { ...host, branch: { policy: () => "allow", current: () => "main", remember() {} } };
  for (const [name, run] of adapterChecks.slice(0, 3)) {
    const start = asks;
    await run(compoundBranch, "git switch -c topic && git push origin main");
    t.check(`${name} still asks about the rest of a chained branch command`, asks === start + 1);
  }

  const stdioFake = join(out, "claude-stdio-fake.mjs");
  writeFileSync(stdioFake, `#!/usr/bin/env node
import { createInterface } from "node:readline";
const send = (m) => console.log(JSON.stringify(m));
const done = { type: "result", result: "Done" };
const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  const m = JSON.parse(line);
  if (m.type === "user") {
    const scenario = m.message.content;
    send({ type: "system", subtype: "task_started", task_id: "background", description: "Build" });
    send(done);
    setTimeout(() => {
      send({ type: "control_request", request_id: "r", request: {
        subtype: "can_use_tool", tool_name: "Bash", input: { command: "flutter test" }, tool_use_id: "background-approval",
      } });
      if (scenario === "close") setTimeout(() => process.exit(0), 75);
      if (scenario === "cancel") setTimeout(() => {
        send({ type: "control_cancel_request", request_id: "r" });
        send({ type: "system", subtype: "task_notification", task_id: "background" });
        send(done);
      }, 40);
      if (scenario === "tool-result") setTimeout(() => {
        send({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "background-approval",
          is_error: true, content: "Tool permission request failed: AbortError: Stream closed" }] } });
        send({ type: "system", subtype: "task_notification", task_id: "background" });
        send(done);
      }, 40);
    }, 15);
  } else if (m.type === "control_response") {
    send({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: m.response.response.behavior } } });
    send({ type: "system", subtype: "task_notification", task_id: "background" });
    send(done);
  }
}
`, { mode: 0o700 });
  const stdio = new ClaudeCodeEngine({ ...engineStore, claudePath: () => stdioFake });
  let failedCard;
  let cardOutput;
  const waiting = { ...host, permissions: undefined, toolEnd: (_id, r) => { cardOutput = r.output; },
    failApproval: (id) => { failedCard = id; } };
  const askLate = { ...waiting, askApproval: async () => { await sleep(400); return true; } };
  t.check("Claude keeps stdio open through a background approval", (await engineRun(stdio, "wait", askLate)).includes("allow"));
  for (const scenario of ["close", "cancel", "tool-result"]) {
    failedCard = undefined;
    cardOutput = undefined;
    const message = await engineRun(stdio, scenario, { ...waiting, askApproval: () => new Promise(() => {}) }).catch((e) => e.message);
    t.check(`Claude ${scenario} clears the pending card and gives a retry message`, failedCard === "background-approval" &&
      cardOutput === message && /closed the permission request.*Retry/.test(message), message);
  }
  t.check("retry starts a new permission request and receives the answer", (await engineRun(stdio, "retry", { ...waiting, askApproval: async () => true })).includes("allow"));
} finally {
  rmSync(out, { recursive: true, force: true });
}
process.exitCode = t.finish();
