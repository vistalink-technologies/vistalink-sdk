#!/usr/bin/env node
/** Dependency-free VistaLink Developer Studio CLI for Node 22+. */
import { createHash } from "node:crypto";
import { constants as fsConstants, realpathSync } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, extname, join } from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_ORIGIN = "https://vistalink.com";
const PRODUCTION_ORIGIN = "https://vistalink.com";
const REVIEW_ORIGIN = "";
const COOKIE_NAME = "vl_dev_session";
const REDACTED = "[redacted]";

const HELP = `VistaLink Studio CLI (Node 22+, no dependencies)

Usage: node scripts/studio.mjs [global options] <command>

Global options:
  --origin URL          HTTPS site origin (default: ${DEFAULT_ORIGIN})
  --workspace ID        Pin reads and writes to the selected workspace
  --json                Emit a JSON envelope and machine-readable errors
  --yes                 Confirm a consequential write
  --show-secret         Show a full API key returned by a key operation
  --disable-refill      Clear the refill preference in the billing refill command
  --help                Show this help (use --help --json for discovery)

Authentication:
  login                         Pair this CLI through the signed-in browser
  login --code-stdin            Read the one-time pairing code from stdin
  login --email EMAIL --password-stdin
  login --email EMAIL --password-env ENV_NAME
  login --email EMAIL --password-stdin --turnstile-token-env ENV_NAME
  logout (clears the local saved cookie; it cannot revoke the stateless JWT)
  whoami

Workspace and team:
  workspace list | workspace show | workspace use WORKSPACE_ID --yes
  workspace create --name NAME --yes (creates and selects a free workspace)
  workspace rename --workspace ID --name NAME --yes
  team list | team audit [--before CURSOR]
  team logo
  team logo upload --file IMAGE --workspace ID --yes
  team logo remove --workspace ID --yes
  team invite --email EMAIL --role admin|developer|viewer --workspace ID --yes
  team invite revoke --invite-id ID --workspace ID --yes
  team member role --user-id ID --role admin|developer|viewer --workspace ID --yes
  team member remove --workspace ID --user-id ID --yes
  team transfer --workspace ID --user-id ID --yes

Inspection:
  billing | billing payment-method | credit | usage | usage by-sku | quota | logs
  usage by-sku [--period 1h|24h|7d|month] [--since ISO_8601]
    Choose either --period or --since. ISO timestamps need an explicit timezone.
  logs [--request-id TEXT] [--status CODE] [--endpoint TEXT]
  dashboard TAB (private browser steps, verify the workspace in the browser)
  webhooks list | webhooks deliveries ID
  billing preferences (staging only)
  jobs list [--cursor CURSOR] | jobs show JOB_ID | jobs result JOB_ID
  keys list

Refill preferences (staging only, no automatic charges):
  billing refill --workspace ID --threshold USD --amount USD --yes
  billing refill --workspace ID --disable-refill --yes

Writes (require --workspace ID and --yes):
  account change-password --password-stdin (secure JSON input with currentPassword and newPassword)
  credit cap --amount USD|none
  billing change-tier --tier free|build (may change charges)
  billing resume (may resume charges)
  webhooks create --url HTTPS_URL --events EVENT,EVENT --secret-file NEW_PATH
  webhooks delete ID
  keys create --label LABEL [--environment test|live] (--secret-file NEW_PATH | --show-secret)
  keys rename --prefix PREFIX --label LABEL
  keys revoke --prefix PREFIX
  keys roll --prefix PREFIX --hours 0..168 (--secret-file NEW_PATH | --show-secret)
  keys reveal --prefix PREFIX

Read-only playground calls (may incur usage charges, require --yes):
  playground call --version v1|v2|v2op --tool TOOL --arguments JSON

For public hotel API workflows that are not exposed here, install @vistalink/cli
with npm install -g @vistalink/cli and run vistalink --help. It does not
manage Studio accounts or billing. Some API operations can use credit or create bookings.

Staging HTTP Basic Auth is read from VISTALINK_STUDIO_BASIC_AUTH. Credentials
and session cookies are never printed. Sessions are stored by origin with mode
0600 under ~/.config/vistalink/studio (override with VISTALINK_STUDIO_HOME).
`;

const COMMANDS = [
  ["login", "Pair through signed-in Studio or use an email/password login"],
  ["logout", "Remove the locally saved session cookie"],
  ["whoami", "Show the signed-in person and selected workspace"],
  ["workspace list", "List workspaces available to the signed-in person"],
  ["workspace show", "Show the selected workspace profile"],
  ["workspace use ID", "Select a workspace by tenant ID"],
  ["workspace create", "Create a free workspace and select it for this session"],
  ["workspace rename", "Rename the selected workspace"],
  ["team list", "List team members and pending invites"],
  ["team audit", "Read workspace activity"],
  ["team logo", "Read the selected workspace logo"],
  ["team logo upload", "Upload a PNG, JPEG, or WebP workspace logo"],
  ["team logo remove", "Remove the selected workspace logo"],
  ["team invite", "Invite a person by email or replace a pending invitation"],
  ["team invite revoke", "Revoke a pending invitation by invite ID"],
  ["team member role", "Update the role of an existing member by user ID"],
  ["team member remove", "Remove one member from the selected workspace"],
  ["team transfer", "Transfer workspace ownership to another member"],
  ["billing", "Read invoices and usage summary"],
  ["webhooks list", "List webhook subscriptions"],
  ["webhooks deliveries ID", "Inspect recent deliveries"],
  ["webhooks create", "Subscribe and save the one-time signing secret in a new private file"],
  ["webhooks delete ID", "Delete a webhook subscription"],
  ["billing payment-method", "Read the saved payment method summary"],
  ["billing change-tier", "Switch a workspace between Free and Build with existing billing setup"],
  ["billing resume", "Resume a subscription scheduled to end"],
  ["billing preferences", "Read staging-only refill and fallback-card preferences"],
  ["billing refill", "Set or clear staging-only refill preferences without enabling automatic charges"],
  ["credit", "Read prepaid credit and monthly spend cap"],
  ["credit cap", "Set or clear the monthly spend cap"],
  ["usage", "Read detailed usage"],
  ["usage by-sku", "Read usage grouped by product code, optionally from a recent period or timestamp"],
  ["dashboard TAB", "Get a browser handoff link for an interactive step"],
  ["account change-password", "Update the signed-in account password from secure stdin"],
  ["quota", "Read hotel allowance"],
  ["logs", "Read up to 500 recent request records with optional local filters"],
  ["jobs list", "List jobs"],
  ["jobs show ID", "Inspect a job"],
  ["jobs result ID", "Read a job result"],
  ...["list", "create", "rename", "revoke", "roll", "reveal"].map(op => [`keys ${op}`, "Manage API keys"]),
  ["playground call", "Call an allowlisted read-only playground tool. Use @vistalink/cli for other public API v2 workflows"],
];

// Only accept options that affect the chosen action. A misspelled target
// must never silently become a different write.
const ACTION_OPTIONS = {
  login: "email passwordEnv passwordStdin codeStdin turnstileTokenEnv",
  "account change-password": "passwordStdin",
  "workspace create": "name", "workspace rename": "name",
  "team invite": "email role", "team invite revoke": "inviteId",
  "team member role": "userId role", "team member remove": "userId",
  "team transfer": "userId", "team logo upload": "file", "team audit": "before",
  "webhooks create": "url events secretFile", "billing change-tier": "tier",
  "billing refill": "disableRefill threshold amount", "credit cap": "amount",
  "usage by-sku": "period since", logs: "requestId status endpoint",
  "jobs list": "cursor", "keys create": "environment label showSecret secretFile",
  "keys rename": "prefix label", "keys revoke": "prefix", "keys roll": "prefix hours showSecret secretFile",
  "keys reveal": "prefix showSecret", "playground call": "version tool arguments",
};

function validateCommand(command, options) {
  const match = COMMANDS.find(([pattern]) => {
    const words = pattern.split(" ");
    return words.length === command.length && words.every((word, i) => word === "ID" || word === "TAB" || word === command[i]);
  });
  if (!match) throw new StudioError("Unknown command. Run --help for usage.", 2, "unknown_command");
  const action = match[0];
  const allowed = new Set(["origin", "json", "yes", ...(ACTION_OPTIONS[action] || "").split(" ")]);
  if (!["login", "logout", "workspace use ID", "workspace create"].includes(action)) allowed.add("workspace");
  for (const [key, value] of Object.entries(options)) {
    if (key !== "_credentials" && value !== false && !allowed.has(key)) {
      throw new StudioError("Unexpected option for this command. Check --help.", 2, "unexpected_option");
    }
  }
}

const V1_TOOLS = new Set(["search_hotels", "chat_about_hotels", "get_hotel_details", "get_call_status"]);
const V2_TOOLS = new Set(["resolve_hotel", "search_hotels", "get_hotel"]);
const V2_READ_OPS = new Set(["rates", "get_quote", "get_booking", "get_job", "get_job_result"]);
const VALUE_OPTIONS = new Set([
  "invite-id", "role", "url", "events", "secret-file", "tier",
  "origin", "workspace", "email", "password-env", "name", "label", "environment", "prefix",
  "hours", "amount", "cursor", "before", "version", "tool", "arguments", "user-id", "threshold", "turnstile-token-env", "file",
  "request-id", "status", "endpoint", "period", "since",
]);
const TABS = ["overview", "playground", "tutorials", "keys", "team", "jobs", "webhooks", "logs", "billing", "settings"];
const USAGE_PERIODS = ["1h", "24h", "7d", "month"];
const ROLES = ["admin", "developer", "viewer"];
const WEBHOOK_EVENTS = ["rates.completed", "rates.batch.completed", "rooms.reconcile.completed", "booking.updated", "quote.updated"];
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const CLI_CODE_RE = /^vl_cli_[A-Za-z0-9_-]{43}$/;

export class StudioError extends Error {
  constructor(message, status = 1, code = "studio_error") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function validateOrigin(raw) {
  let url;
  try { url = new URL(raw); } catch { throw new StudioError("Origin must be an HTTPS URL origin.", 2, "invalid_origin"); }
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash || url.origin === "null") {
    throw new StudioError("Origin must be a secure HTTPS origin with no path, credentials, query, or fragment.", 2, "invalid_origin");
  }
  return url.origin;
}

function isIsoTimestamp(value) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return false;
  if (!Number.isFinite(Date.parse(value))) return false;
  const [date, time] = value.split("T");
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute, seconds] = time.replace(/(?:Z|[+-]\d{2}:\d{2})$/, "").split(":");
  const [second] = seconds.split(".");
  const monthDays = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return month >= 1 && month <= 12 && day >= 1 && day <= monthDays &&
    Number(hour) <= 23 && Number(minute) <= 59 && Number(second) <= 59;
}

export function parseArgs(argv) {
  const options = { json: false, yes: false, showSecret: false, help: false, passwordStdin: false, codeStdin: false };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") options.json = true;
    else if (arg === "--yes") options.yes = true;
    else if (arg === "--show-secret") options.showSecret = true;
    else if (arg === "--password-stdin") options.passwordStdin = true;
    else if (arg === "--code-stdin") options.codeStdin = true;
    else if (arg === "--disable-refill") options.disableRefill = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg.startsWith("--")) {
      const equals = arg.indexOf("=");
      const key = arg.slice(2, equals < 0 ? undefined : equals);
      if (!VALUE_OPTIONS.has(key)) throw new StudioError(`Unknown option --${key}`, 2, "unknown_option");
      const value = equals < 0 ? argv[++i] : arg.slice(equals + 1);
      if (value === undefined || value.startsWith("--")) throw new StudioError(`Option --${key} needs a value`, 2, "missing_option_value");
      const optionName = key.replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase());
      if (Object.hasOwn(options, optionName)) throw new StudioError(`Option --${key} was supplied more than once`, 2, "duplicate_option");
      options[optionName] = value;
    } else positional.push(arg);
  }
  return { options, positional };
}

function originStoragePath(origin, env) {
  const root = env.VISTALINK_STUDIO_HOME || join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "vistalink", "studio");
  const id = createHash("sha256").update(origin).digest("hex").slice(0, 20);
  return { root, file: join(root, `${id}.json`) };
}

async function saveSession(origin, cookie, env) {
  const { root, file } = originStoragePath(origin, env);
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
  const handle = await open(file, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW || 0), 0o600);
  try {
    await handle.writeFile(JSON.stringify({ origin, cookie, savedAt: new Date().toISOString() }) + "\n", { mode: 0o600 });
    await handle.chmod(0o600);
  } finally { await handle.close(); }
  return file;
}

async function readStdinText(input) {
  const chunks = [];
  for await (const chunk of input) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  return Buffer.concat(chunks).toString("utf8");
}

async function readMaskedCode(input, output) {
  if (!input.isTTY || typeof input.setRawMode !== "function") {
    throw new StudioError("A terminal is required for hidden code entry. Use login --code-stdin for a pipe.", 2, "code_stdin_required");
  }
  return new Promise((resolve, reject) => {
    let value = "";
    let finished = false;
    const cleanup = () => {
      input.off("data", onData);
      try { input.setRawMode(false); } catch { /* stdin may already be closing */ }
      input.pause?.();
    };
    const finish = (error, result) => {
      if (finished) return;
      finished = true;
      cleanup();
      output.write("\n");
      if (error) reject(error);
      else resolve(result);
    };
    const onData = (chunk) => {
      const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      for (const char of text) {
        if (char === "\r" || char === "\n") { finish(null, value); return; }
        if (char === "\u0003" || char === "\u0004") { finish(new StudioError("Pairing was cancelled.", 1, "pairing_cancelled")); return; }
        if (char === "\u007f" || char === "\b") {
          if (value.length) { value = value.slice(0, -1); output.write("\b \b"); }
        } else if (char >= " " && char !== "\u007f") {
          value += char;
          output.write("•");
        }
      }
    };
    try {
      input.setRawMode(true);
      input.setEncoding?.("utf8");
      input.on("data", onData);
      input.resume?.();
      output.write("One-time code (input masked): ");
    } catch {
      cleanup();
      reject(new StudioError("Could not read the one-time code from the terminal.", 1, "terminal_input_failed"));
    }
  });
}

async function loadSession(origin, env) {
  const { file } = originStoragePath(origin, env);
  let info;
  try { info = await lstat(file); } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw new StudioError("Could not read the saved session file.", 1, "session_storage");
  }
  if (info.isSymbolicLink()) throw new StudioError("Saved session file must not be a symbolic link. Run login again.", 1, "session_storage");
  if ((info.mode & 0o077) !== 0) throw new StudioError("Saved session file permissions are too open. Run login again after restricting its permissions to 0600.", 1, "session_permissions");
  let value;
  try { value = JSON.parse(await readFile(file, "utf8")); } catch { throw new StudioError("Saved session file is invalid. Run login again.", 1, "session_storage"); }
  if (value?.origin !== origin || typeof value?.cookie !== "string" || !value.cookie.startsWith(`${COOKIE_NAME}=`)) {
    throw new StudioError("Saved session file is invalid. Run login again.", 1, "session_storage");
  }
  return value.cookie;
}

async function removeSession(origin, env) {
  const { file } = originStoragePath(origin, env);
  await rm(file, { force: true });
}

function cookieFrom(response) {
  const all = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [response.headers.get("set-cookie")].filter(Boolean);
  for (const header of all) {
    const match = header.match(new RegExp(`(?:^|[,;]\\s*)${COOKIE_NAME}=([^;]*)`));
    if (match && match[1]) return `${COOKIE_NAME}=${match[1]}`;
  }
  return null;
}

function redact(value, showKey = false, credentialValues = []) {
  if (Array.isArray(value)) return value.map((item) => redact(item, showKey, credentialValues));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => {
      if (/^(?:key|api_key)$/i.test(key) && showKey) return [key, replaceCredentials(item, credentialValues, true)];
      if (/(?:^|_)(?:key|token|secret|password|credential|authorization|cookie)$/i.test(key)) return [key, REDACTED];
      return [key, redact(item, showKey, credentialValues)];
    }));
  }
  return replaceCredentials(value, credentialValues);
}

function replaceCredentials(value, credentialValues, allowApiKey = false) {
  if (typeof value !== "string") return value;
  let result = value;
  for (const secret of credentialValues) if (secret) result = result.split(secret).join(REDACTED);
  return allowApiKey ? result : result.replace(/\b(?:vl|vlt|sk|pk)_(?:test|live)_[A-Za-z0-9._-]{8,}\b/g, REDACTED);
}

function printSuccess(data, options, command, stdout = process.stdout) {
  const mayShowKey = options.showSecret && /^(?:keys (?:create|roll|reveal))$/.test(command);
  const safeData = redact(data, mayShowKey, options._credentials || []);
  if (options.json) stdout.write(`${JSON.stringify({ ok: true, command, data: safeData })}\n`);
  else stdout.write(`${JSON.stringify(safeData, null, 2)}\n`);
}

function requireValue(options, key) {
  const value = options[key];
  if (value === undefined || value === "") throw new StudioError(`Missing required option --${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`, 2, "missing_option");
  return value;
}

function teamRole(options) {
  const role = requireValue(options, "role");
  if (!ROLES.includes(role)) throw new StudioError("Choose admin, developer or viewer. Ownership uses team transfer.", 2, "invalid_role");
  return role;
}

function workspaceName(options) {
  const name = requireValue(options, "name").replace(/[\x00-\x1f\x7f]/g, " ").trim().replace(/\s+/g, " ");
  if (!name || name.length > 100) throw new StudioError("Workspace name must be 1–100 characters.", 2, "invalid_name");
  return name;
}

// Reserve a private destination before creating a non-recoverable webhook secret.
async function subscribe(options, json) {
  const url = requireValue(options, "url");
  const target = URL.parse(url);
  if (!target || target.protocol !== "https:" || target.username || target.password || target.hash) {
    throw new StudioError("Use an HTTPS callback without credentials or a fragment.", 2, "invalid_webhook_url");
  }
  const events = requireValue(options, "events").split(",").map(event => event.trim());
  if (new Set(events).size !== events.length || events.some(event => !WEBHOOK_EVENTS.includes(event))) {
    throw new StudioError("Use distinct webhook events from --help --json.", 2, "invalid_events");
  }
  return withSecretFile(options, async handle => {
    const result = await json("/api/developers/webhooks", { method: "POST", body: JSON.stringify({ url, events }) });
    if (!result?.secret || typeof result.secret !== "string" || typeof result.webhook_id !== "string") {
      throw new StudioError("Check webhooks list before retrying. No signing secret was returned.", 1, "invalid_webhook_response");
    }
    await handle.writeFile(result.secret).catch(() => {
      throw new StudioError("Webhook created but secret storage failed. Inspect webhooks list and replace the subscription.", 1, "secret_write_failed");
    });
    return { webhook_id: result.webhook_id, secret_saved: true };
  });
}

// Reserve the destination before a write that can return a secret only once.
async function withSecretFile(options, write) {
  const file = requireValue(options, "secretFile");
  let folder;
  try { folder = realpathSync(dirname(file)); } catch {
    throw new StudioError("Choose an existing private directory.", 2, "secret_file_unavailable");
  }
  for (;;) {
    const inRepo = await lstat(join(folder, ".git")).then(() => true, error => error.code !== "ENOENT");
    if (inRepo) throw new StudioError("Choose a private destination outside Git.", 2, "secret_file_unavailable");
    if (dirname(folder) === folder) break;
    folder = dirname(folder);
  }
  const handle = await open(file, "wx", 0o600).catch(() => {
    throw new StudioError("Choose a new, writable --secret-file path outside the repository.", 2, "secret_file_unavailable");
  });
  try {
    return await write(handle);
  } catch (error) {
    await rm(file, { force: true }).catch(() => {});
    throw error;
  } finally { await handle.close(); }
}

async function issueKey(options, issue) {
  if (!options.showSecret && options.secretFile === undefined) {
    throw new StudioError("Save the one-time key with --secret-file NEW_PATH or use --show-secret in a secure pipeline.", 2, "secret_destination_required");
  }
  if (options.showSecret && options.secretFile !== undefined) {
    throw new StudioError("Choose either --secret-file or --show-secret.", 2, "conflicting_secret_options");
  }
  async function create(handle) {
    const result = await issue();
    if (typeof result?.key !== "string" || !result.key) {
      throw new StudioError("No key was returned. Check keys list before retrying.", 1, "invalid_key_response");
    }
    // Only the list endpoint reports actual storage availability for test keys.
    delete result.revealable;
    if (handle) {
      await handle.writeFile(result.key).catch(() => {
        throw new StudioError("Key issued but storage failed. Check keys list and revoke the unused key.", 1, "secret_write_failed");
      });
      return { ...result, secret_saved: true };
    }
    return result;
  }
  return options.secretFile === undefined ? create() : withSecretFile(options, create);
}

export async function run(argv = process.argv.slice(2), dependencies = {}) {
  const env = dependencies.env || process.env;
  const fetcher = dependencies.fetch || globalThis.fetch;
  const out = dependencies.stdout || process.stdout;
  const err = dependencies.stderr || process.stderr;
  const input = dependencies.stdin || process.stdin;
  let options = {};
  try {
    const parsed = parseArgs(argv);
    options = parsed.options;
    options._credentials = [];
    if (options.help || parsed.positional[0] === "help") {
      out.write(options.json ? `${JSON.stringify({
        name: "studio", node: ">=22", commands: COMMANDS,
        options: [...VALUE_OPTIONS].map(key => `--${key}`).concat(["--json", "--yes", "--show-secret", "--disable-refill", "--code-stdin", "--password-stdin", "--help"]),
        usage: HELP.split("\n").filter(line => /^  [a-z]/.test(line)).map(line => line.trim()),
        commandOptions: { "usage by-sku": ["--period", "--since"], logs: ["--request-id", "--status", "--endpoint"] },
        usagePeriods: USAGE_PERIODS,
        roles: ROLES, dashboardTabs: TABS, webhookEvents: WEBHOOK_EVENTS,
        playground: { v1: [...V1_TOOLS], v2: [...V2_TOOLS], v2op: [...V2_READ_OPS] },
        examples: ["login", "login --code-stdin", "login --email dev@example.com --password-stdin", "--json whoami", "--json workspace list", "--json logs --status 429 --endpoint /v2/search", "--json usage by-sku --period 7d", "team logo upload --file ./logo.png --workspace <id> --yes", "keys create --workspace <id> --environment test --secret-file <new-private-file> --yes", "billing refill --workspace <id> --threshold 20 --amount 50 --yes"],
        safety: { secureOrigin: "HTTPS only, production or explicitly env-pinned", sessionFileMode: "0600", writes: "--workspace and --yes required; workspace create/use select a new target with --yes", secretOutput: "full API keys redacted unless --show-secret on create/roll/reveal", basicAuth: "staging only, origin-pinned" },
      })}\n` : HELP);
      return 0;
    }
    const origin = validateOrigin(options.origin || env.VISTALINK_STUDIO_ORIGIN || DEFAULT_ORIGIN);
    options.origin = origin;
    const pinnedOrigin = env.VISTALINK_STUDIO_ORIGIN ? validateOrigin(env.VISTALINK_STUDIO_ORIGIN) : "";
    const pinnedBasicOrigin = env.VISTALINK_STUDIO_BASIC_ORIGIN ? validateOrigin(env.VISTALINK_STUDIO_BASIC_ORIGIN) : "";
    if (![DEFAULT_ORIGIN, REVIEW_ORIGIN].includes(origin) && origin !== pinnedOrigin && origin !== pinnedBasicOrigin) {
      throw new StudioError("This origin is not trusted. Use VistaLink production or pin the HTTPS origin with VISTALINK_STUDIO_ORIGIN.", 2, "untrusted_origin");
    }
    const command = parsed.positional;
    const label = command.join(" ");
    const basic = env.VISTALINK_STUDIO_BASIC_AUTH || "";
    const recognizedStaging = origin === REVIEW_ORIGIN;
    if (basic && (origin === PRODUCTION_ORIGIN || (!recognizedStaging && pinnedBasicOrigin !== origin))) {
      throw new StudioError("Staging Basic Auth requires an explicitly matching VISTALINK_STUDIO_BASIC_ORIGIN.", 2, "basic_auth_origin_mismatch");
    }
    if (basic) options._credentials.push(basic);
    const basicHeader = basic ? `Basic ${Buffer.from(basic).toString("base64")}` : null;
    if (basicHeader) options._credentials.push(basicHeader);

    if (command[0] === "login" && command.length !== 1) throw new StudioError("Pass pairing codes through hidden terminal input or --code-stdin, never as command arguments.", 2, "code_argv_forbidden");
    validateCommand(command, options);
    if (command[0] === "login") {
      if (options.email === undefined) {
        if (options.passwordStdin || options.passwordEnv || options.turnstileTokenEnv) throw new StudioError("Email login options require --email.", 2, "email_required");
        const link = `${origin}/developers/dashboard?tab=overview#workspace-cli`;
        const nextStep = options.codeStdin ? "Create a one-time CLI code in the page, then pipe it to this process." : "Create a one-time CLI code in the page, then paste it at the hidden prompt.";
        if (!options.json || !options.codeStdin) err.write(`Open the signed-in VistaLink Studio page. ${nextStep}\n${link}\n`);
        const code = options.codeStdin ? (await readStdinText(input)).trim() : await readMaskedCode(input, err);
        if (!CLI_CODE_RE.test(code)) throw new StudioError("The pairing code format was invalid or empty. Generate a new code in Studio.", 2, "invalid_pairing_code");
        options._credentials.push(code);
        const headers = { "content-type": "application/json" };
        if (basicHeader) headers.authorization = basicHeader;
        const response = await fetcher(`${origin}/api/developers/studio-cli/exchange`, {
          method: "POST", headers, body: JSON.stringify({ code }), redirect: "manual", signal: AbortSignal.timeout(30_000),
        });
        if (!response.ok) throw await apiError(response, options);
        const result = await response.json().catch(() => null);
        if (result?.ok !== true) throw new StudioError("The pairing code was rejected or expired. Generate a new code in Studio.", 1, "pairing_rejected");
        const cookie = cookieFrom(response);
        if (!cookie) throw new StudioError("Pairing succeeded but the server did not issue a session cookie.", 1, "missing_session_cookie");
        options._credentials.push(cookie);
        const file = await saveSession(origin, cookie, env);
        printSuccess({ loggedIn: true, loginMethod: "browser-pairing", sessionFile: file }, options, label, out);
        return 0;
      }
      if (options.codeStdin) throw new StudioError("Use login --code-stdin without --email, or use the email/password login options.", 2, "login_mode_conflict");
      const email = requireValue(options, "email");
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new StudioError("Enter a valid email address.", 2, "invalid_email");
      let password;
      if (options.passwordStdin) password = (await readStdinText(input)).replace(/\r?\n$/, "");
      else if (options.passwordEnv) password = env[options.passwordEnv];
      else throw new StudioError("Use --password-stdin or --password-env to keep the password out of argv.", 2, "password_input_required");
      if (!password) throw new StudioError("Password input was empty.", 2, "empty_password");
      options._credentials.push(password);
      const turnstileToken = options.turnstileTokenEnv ? env[options.turnstileTokenEnv] : undefined;
      if (options.turnstileTokenEnv && !turnstileToken) throw new StudioError("Turnstile token environment variable was empty.", 2, "empty_turnstile_token");
      if (turnstileToken) options._credentials.push(turnstileToken);
      const headers = { "content-type": "application/json" };
      if (basicHeader) headers.authorization = basicHeader;
      const loginBody = { email, password, ...(turnstileToken ? { turnstileToken } : {}) };
      const response = await fetcher(`${origin}/api/developers/login`, { method: "POST", headers, body: JSON.stringify(loginBody), redirect: "manual", signal: AbortSignal.timeout(30_000) });
      if (!response.ok) throw await apiError(response, options);
      const cookie = cookieFrom(response);
      if (!cookie) throw new StudioError("Login succeeded but the server did not issue a session cookie.", 1, "missing_session_cookie");
      options._credentials.push(cookie);
      const file = await saveSession(origin, cookie, env);
      printSuccess({ loggedIn: true, loginMethod: "email", email, sessionFile: file }, options, label, out);
      return 0;
    }

    if (command[0] === "logout") {
      const cookie = await loadSession(origin, env);
      await removeSession(origin, env);
      printSuccess({ localSessionRemoved: true, hadSavedSession: Boolean(cookie) }, options, label, out);
      return 0;
    }

    let cookie = await loadSession(origin, env);
    if (!cookie) throw new StudioError("No saved session for this origin. Run login first.", 1, "not_logged_in");

    async function send(path, request = {}, sessionCookie = cookie) {
      const headers = { ...(request.body !== undefined ? { "content-type": "application/json" } : {}), cookie: sessionCookie };
      if (basicHeader) headers.authorization = basicHeader;
      options._credentials.push(sessionCookie);
      const response = await fetcher(`${origin}${path}`, { ...request, headers: { ...headers, ...(request.headers || {}) }, redirect: "manual", signal: AbortSignal.timeout(30_000) });
      const rotated = cookieFrom(response);
      if (rotated && rotated !== sessionCookie && response.ok) {
        await saveSession(origin, rotated, env);
        cookie = rotated;
      }
      return response;
    }
    async function json(path, request = {}) {
      const response = await send(path, request);
      if (!response.ok) throw await apiError(response, options);
      const type = response.headers.get("content-type") || "";
      if (type.includes("ndjson")) {
        // Keep the JSON envelope bounded. The API CLI can stream large exports.
        const chunks = [];
        let size = 0;
        for await (const chunk of response.body) {
          size += chunk.length;
          if (size > 8 * 1024 * 1024) throw new StudioError("Use vistalink jobs result ID --out result.ndjson for exports over 8 MiB.", 1, "result_too_large");
          chunks.push(chunk);
        }
        const text = Buffer.concat(chunks).toString("utf8");
        return { lines: text.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)),
          partial: Number(response.headers.get("x-result-lines-shown")) < Number(response.headers.get("x-result-lines-total")) };
      }
      if (type.includes("json")) return response.json();
      const text = await response.text();
      return { result: text };
    }
    let checked = false;
    async function ensureWorkspace() {
      if (checked) return;
      const expected = requireValue(options, "workspace");
      const me = await json("/api/developers/me");
      if (me?.tenantId !== expected) throw new StudioError(`Selected workspace is ${me?.tenantId || "none"}, but --workspace is ${expected}. Run workspace use ${expected} first.`, 2, "workspace_mismatch");
      checked = true;
    }
    async function confirmedWrite() {
      await ensureWorkspace();
      if (!options.yes) throw new StudioError("This write requires --yes after reviewing the target workspace.", 2, "confirmation_required");
    }

    if (options.workspace !== undefined) await ensureWorkspace();
    let data;
    if (label === "usage by-sku") {
      if (options.period !== undefined && options.since !== undefined) {
        throw new StudioError("Choose either --period or --since.", 2, "invalid_usage_period");
      }
      let since = options.since;
      if (options.period !== undefined) {
        if (!USAGE_PERIODS.includes(options.period)) {
          throw new StudioError(`Choose a usage period from ${USAGE_PERIODS.join(", ")}.`, 2, "invalid_usage_period");
        }
        const now = new Date();
        if (options.period === "month") since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
        else {
          const duration = { "1h": 60 * 60_000, "24h": 24 * 60 * 60_000, "7d": 7 * 24 * 60 * 60_000 }[options.period];
          since = new Date(now.getTime() - duration).toISOString();
        }
      }
      if (since !== undefined && !isIsoTimestamp(since)) {
        throw new StudioError("--since must be an ISO 8601 timestamp with a timezone.", 2, "invalid_since");
      }
      data = await json(`/api/developers/usage/by-sku${since === undefined ? "" : `?since=${encodeURIComponent(since)}`}`);
    }
    else if (command[0] === "dashboard") {
      if (!TABS.includes(command[1])) throw new StudioError("Choose a dashboard tab from --help --json.", 2, "invalid_tab");
      await ensureWorkspace();
      const instruction = command[1] === "billing"
        ? "Open this URL in a browser signed in to VistaLink. Confirm the selected browser workspace matches the CLI workspace before changing a payment method, adding credit, or opening Manage billing. Payment details and Stripe checkout stay in the dashboard. Browser and CLI sessions are independent."
        : "Confirm the workspace in the browser before continuing. Browser and CLI sessions are independent.";
      data = { url: `${origin}/developers/dashboard?tab=${command[1]}`, workspace: options.workspace,
        instruction };
    }
    else if (label === "account change-password") {
      await confirmedWrite();
      if (!options.passwordStdin || input.isTTY) throw new StudioError("Pipe a JSON object with currentPassword and newPassword through --password-stdin.", 2, "secure_input_required");
      let credentials;
      try { credentials = JSON.parse(await readStdinText(input)); } catch { /* Do not echo input. */ }
      const { currentPassword, newPassword } = credentials || {};
      if (typeof currentPassword !== "string" || !currentPassword || typeof newPassword !== "string" || newPassword.length < 8 || newPassword.length > 200) {
        throw new StudioError("Supply the current password and a new password of 8 to 200 characters.", 2, "invalid_password_input");
      }
      options._credentials.push(currentPassword, newPassword);
      await json("/api/developers/change-password", { method: "POST", body: JSON.stringify({ currentPassword, newPassword }) });
      data = { changed: true };
    }
    else if (label === "workspace create") {
      if (!options.yes) throw new StudioError("Creating and selecting a workspace requires --yes.", 2, "confirmation_required");
      data = await json("/api/developers/teams/new", { method: "POST", body: JSON.stringify({ name: workspaceName(options) }) });
    }
    else if (label === "team invite") {
      const email = requireValue(options, "email").trim();
      if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new StudioError("Enter a valid email address.", 2, "invalid_email");
      const role = teamRole(options);
      await confirmedWrite();
      data = await json("/api/developers/team/invites", { method: "POST", body: JSON.stringify({ email, role }) });
    }
    else if (label === "team invite revoke") {
      const id = requireValue(options, "inviteId");
      if (!UUID.test(id)) throw new StudioError("Invalid invite ID.", 2, "invalid_invite_id");
      await confirmedWrite();
      data = await json(`/api/developers/team/invites/${id}`, { method: "DELETE" });
    }
    else if (label === "team member role") {
      const id = requireValue(options, "userId");
      if (!UUID.test(id)) throw new StudioError("Invalid member ID.", 2, "invalid_user_id");
      const role = teamRole(options);
      await confirmedWrite();
      data = await json(`/api/developers/team/members/${id}`, { method: "PATCH", body: JSON.stringify({ role }) });
    }
    else if (label === "webhooks list") data = await json("/api/developers/webhooks");
    else if (label === "webhooks create") {
      await confirmedWrite();
      data = await subscribe(options, json);
    }
    else if (command[0] === "webhooks" && ["deliveries", "delete"].includes(command[1]) && command.length === 3) {
      const id = command[2];
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new StudioError("Invalid webhook ID.", 2, "invalid_webhook_id");
      if (command[1] === "delete") {
        await confirmedWrite();
        data = await json(`/api/developers/webhooks/${id}`, { method: "DELETE" });
      } else data = await json(`/api/developers/webhooks/${id}/deliveries`);
    }
    else if (label === "billing payment-method") data = await json("/api/developers/payment-method");
    else if (label === "billing change-tier") {
      const tier = requireValue(options, "tier");
      if (!["free", "build"].includes(tier)) throw new StudioError("Choose free or build.", 2, "invalid_tier");
      await confirmedWrite();
      data = await json("/api/developers/change-tier", { method: "POST", body: JSON.stringify({ tier }) });
    }
    else if (label === "billing resume") {
      await confirmedWrite();
      data = await json("/api/developers/resume-subscription", { method: "POST" });
    }
    else if (command[0] === "whoami") data = await json("/api/developers/me");
    else if (command[0] === "workspace" && command[1] === "list") data = await json("/api/developers/teams");
    else if (command[0] === "workspace" && command[1] === "show") data = await json("/api/developers/team/profile");
    else if (command[0] === "workspace" && command[1] === "use") {
      const tenantId = command[2];
      if (!tenantId || !UUID.test(tenantId)) throw new StudioError("workspace use needs a workspace UUID.", 2, "invalid_workspace");
      if (!options.yes) throw new StudioError("Workspace selection requires --yes to make the scope change explicit.", 2, "confirmation_required");
      data = await json("/api/developers/teams", { method: "POST", body: JSON.stringify({ tenantId }) });
    }
    else if (command[0] === "team" && command[1] === "list") data = await json("/api/developers/team");
    else if (command[0] === "team" && command[1] === "audit") {
      const qs = options.before ? `?before=${encodeURIComponent(options.before)}` : "";
      data = await json(`/api/developers/team/audit${qs}`);
    }
    else if (command[0] === "team" && command[1] === "logo" && command.length === 2) data = await json("/api/developers/team/logo");
    else if (command[0] === "team" && command[1] === "logo" && command.length === 3 && command[2] === "upload") {
      await confirmedWrite();
      const filePath = requireValue(options, "file");
      const extension = extname(filePath).toLowerCase();
      const mime = ({ ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" })[extension];
      if (!mime) throw new StudioError("Choose a PNG, JPEG, or WebP image file.", 2, "invalid_logo_type");
      let image;
      try {
        const info = await lstat(filePath);
        if (!info.isFile() || !info.size || info.size > 1024 * 1024) {
          throw new StudioError("Choose a regular image file up to 1 MiB.", 2, "invalid_logo_size");
        }
        image = await readFile(filePath);
      } catch (error) {
        if (error instanceof StudioError) throw error;
        throw new StudioError("Could not read the workspace logo file.", 2, "logo_file_read_failed");
      }
      data = await json("/api/developers/team/logo", { method: "PUT", headers: { "content-type": mime }, body: image });
    }
    else if (command[0] === "team" && command[1] === "logo" && command.length === 3 && command[2] === "remove") {
      await confirmedWrite();
      data = await json("/api/developers/team/logo", { method: "DELETE" });
    }
    else if (command[0] === "team" && command[1] === "member" && command[2] === "remove") {
      await confirmedWrite();
      const userId = requireValue(options, "userId");
      if (!UUID.test(userId)) throw new StudioError("Invalid team member ID.", 2, "invalid_user_id");
      data = await json(`/api/developers/team/members/${encodeURIComponent(userId)}`, { method: "DELETE" });
    }
    else if (command[0] === "team" && command[1] === "transfer") {
      await confirmedWrite();
      const userId = requireValue(options, "userId");
      if (!UUID.test(userId)) throw new StudioError("Invalid team member ID.", 2, "invalid_user_id");
      data = await json("/api/developers/team/transfer", { method: "POST", body: JSON.stringify({ userId }) });
    }
    else if (command[0] === "billing" && command[1] === "preferences") data = await json("/api/developers/billing/preferences");
    else if (command[0] === "billing" && command[1] === "refill") {
      await confirmedWrite();
      if (options.disableRefill && (options.threshold !== undefined || options.amount !== undefined)) {
        throw new StudioError("Choose either --disable-refill or a threshold and amount.", 2, "invalid_refill");
      }
      if (options.disableRefill) data = await json("/api/developers/billing/preferences", { method: "POST", body: JSON.stringify({ action: "refill", refill: null }) });
      else {
        const threshold = Number(requireValue(options, "threshold"));
        const amount = Number(requireValue(options, "amount"));
        if (!Number.isInteger(threshold) || threshold < 1 || threshold > 1000 || !Number.isInteger(amount) || amount < 5 || amount > 1000) {
          throw new StudioError("Refill threshold must be 1–1000 USD and amount must be 5–1000 USD.", 2, "invalid_refill");
        }
        data = await json("/api/developers/billing/preferences", { method: "POST", body: JSON.stringify({ action: "refill", refill: { threshold_usd: threshold, amount_usd: amount } }) });
      }
    }
    else if (["billing", "credit", "usage", "quota", "logs"].includes(command[0]) && command.length === 1) {
      if (command[0] === "logs") {
        if (options.status !== undefined && !/^[1-5]\d\d$/.test(options.status)) {
          throw new StudioError("--status must be an HTTP status code from 100 to 599.", 2, "invalid_log_status");
        }
        if ([options.requestId, options.endpoint].some(value => value !== undefined && !value.trim())) {
          throw new StudioError("--request-id and --endpoint must not be empty.", 2, "invalid_log_filter");
        }
      }
      const path = { billing: "billing", credit: "credit", usage: "usage", quota: "hotel-quota", logs: "logs" }[command[0]];
      // Complete v2 IDs can search beyond the recent log window. Older sites
      // ignore this parameter, so always verify returned rows locally too.
      const trace = command[0] === "logs" ? options.requestId?.trim().toLowerCase() : undefined;
      const exact = trace && /^req_[0-9a-f]{16}$/.test(trace);
      data = await json(`/api/developers/${path}${exact ? `?request_id=${trace}` : ""}`);
      if (command[0] === "logs" && [options.requestId, options.status, options.endpoint].some(value => value !== undefined)) {
        if (!Array.isArray(data?.logs)) throw new StudioError("Request logs did not contain a logs array.", 1, "invalid_logs_response");
        const endpoint = options.endpoint?.trim().toLowerCase();
        data = {
          ...data,
          logs: data.logs.filter(log =>
            (!trace || (exact
              ? log?.request_id === trace
              : [log?.request_id, log?.id].some(id => String(id ?? "").toLowerCase().includes(trace)))) &&
            (options.status === undefined || String(log?.status) === options.status) &&
            (!endpoint || String(log?.tool ?? "").split(/[?#]/, 1)[0].trim().toLowerCase().includes(endpoint))),
        };
      }
    }
    else if (command[0] === "jobs" && command[1] === "list") {
      data = await json(`/api/developers/jobs${options.cursor ? `?cursor=${encodeURIComponent(options.cursor)}` : ""}`);
    }
    else if (command[0] === "jobs" && ["show", "result"].includes(command[1])) {
      const id = command[2];
      if (!id || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new StudioError("A valid job ID is required.", 2, "invalid_job_id");
      data = await json(`/api/developers/jobs/${encodeURIComponent(id)}${command[1] === "result" ? "/result" : ""}`);
    }
    else if (command[0] === "keys" && command[1] === "list") data = await json("/api/developers/keys");
    else if (command[0] === "workspace" && command[1] === "rename") {
      await confirmedWrite();
      const name = workspaceName(options);
      data = await json("/api/developers/team/profile", { method: "PATCH", body: JSON.stringify({ name }) });
    }
    else if (command[0] === "credit" && command[1] === "cap") {
      await confirmedWrite();
      const amount = requireValue(options, "amount");
      if (amount !== "none" && !/^\d{1,8}(?:\.\d{1,2})?$/.test(amount)) throw new StudioError("Spend cap must be a dollar amount like 250 or 250.00, or 'none'.", 2, "invalid_amount");
      data = await json("/api/developers/credit", { method: "PATCH", body: JSON.stringify({ spend_cap_usd_month: amount === "none" ? null : amount }) });
    }
    else if (command[0] === "keys" && ["create", "rename", "revoke", "roll", "reveal"].includes(command[1])) {
      await confirmedWrite();
      const op = command[1];
      if (op === "create") {
        const environment = options.environment || "test";
        if (!["test", "live"].includes(environment)) throw new StudioError("Key environment must be test or live.", 2, "invalid_environment");
        data = await issueKey(options, () => json("/api/developers/keys", { method: "POST", body: JSON.stringify({ label: options.label || "", environment }) }));
      } else {
        const prefix = requireValue(options, "prefix");
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(prefix)) throw new StudioError("Invalid key prefix.", 2, "invalid_key_prefix");
        const base = `/api/developers/keys/${encodeURIComponent(prefix)}`;
        if (op === "rename") data = await json(base, { method: "PATCH", body: JSON.stringify({ label: requireValue(options, "label") }) });
        if (op === "revoke") data = await json(base, { method: "DELETE" });
        if (op === "roll") {
          const hours = Number(requireValue(options, "hours"));
          if (!Number.isFinite(hours) || hours < 0 || hours > 168) throw new StudioError("--hours must be between 0 and 168.", 2, "invalid_hours");
          data = await issueKey(options, () => json(`${base}/roll`, { method: "POST", body: JSON.stringify({ expire_old_in_hours: hours }) }));
        }
        if (op === "reveal") data = await json(`${base}/reveal`, { method: "POST" });
      }
    }
    else if (command[0] === "playground" && command[1] === "call") {
      await confirmedWrite();
      const version = requireValue(options, "version");
      const tool = requireValue(options, "tool");
      const allowed = version === "v1" ? V1_TOOLS : version === "v2" ? V2_TOOLS : version === "v2op" ? V2_READ_OPS : null;
      if (!allowed?.has(tool)) throw new StudioError("This Studio Playground CLI allows only the documented read-only tool set. For public hotel API workflows outside it, install @vistalink/cli with npm install -g @vistalink/cli and run vistalink --help. That CLI does not manage Studio accounts or billing, and some API operations can use credit or create bookings.", 2, "playground_tool_not_allowed");
      let args;
      try { args = JSON.parse(requireValue(options, "arguments")); } catch { throw new StudioError("--arguments must be a JSON object.", 2, "invalid_arguments"); }
      if (!args || Array.isArray(args) || typeof args !== "object") throw new StudioError("--arguments must be a JSON object.", 2, "invalid_arguments");
      data = await json("/api/developers/playground", { method: "POST", body: JSON.stringify({ version, tool, arguments: args }) });
      if (data?.success === false) {
        const detail = typeof data?.data?.error === "string" ? data.data.error : "Playground call did not succeed.";
        throw new StudioError(detail, Number(data?.status) || 1, "playground_failed");
      }
    }
    else throw new StudioError(`Unknown command. Run ${"node scripts/studio.mjs --help"} for usage.`, 2, "unknown_command");

    printSuccess(data, options, label, out);
    return 0;
  } catch (error) {
    const normalized = error instanceof StudioError ? error : new StudioError("Request failed. Check connectivity and try again.", 1, "request_failed");
    const safeMessage = replaceCredentials(normalized.message, options._credentials || []);
    const result = { ok: false, error: { code: normalized.code, message: safeMessage, ...(normalized.status ? { status: normalized.status } : {}) } };
    err.write(options.json || argv.includes("--json") ? `${JSON.stringify(result)}\n` : `${safeMessage}\n`);
    return normalized.status === 2 ? 2 : 1;
  }
}

async function apiError(response, options) {
  const data = await response.json().catch(() => null);
  if (data && typeof data === "object") {
    for (const [key, value] of Object.entries(data)) {
      if (/(?:^|_)(?:key|token|secret|password|credential|cookie)$/i.test(key) && typeof value === "string") options._credentials?.push(value);
    }
  }
  const message = typeof data?.error === "string" ? data.error : typeof data?.detail === "string" ? data.detail : `Request failed with HTTP ${response.status}.`;
  const safe = redact({ message, details: data?.details }, false, options._credentials || []);
  return new StudioError(safe.message, response.status, data?.code || "api_error");
}

let invokedDirectly = false;
try {
  invokedDirectly = Boolean(process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href);
} catch { /* Imported from a test or a non-filesystem launcher. */ }
if (invokedDirectly) {
  process.exitCode = await run();
}
