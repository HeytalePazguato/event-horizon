/**
 * The scripts that Claude Code, Cursor, Copilot and old OpenCode setups run as hooks. They run in
 * the agents' processes, so they always succeed (only a held lock blocks a
 * tool), print nothing the agent did not ask for, and give up quickly.
 *
 * A report that the server did not take is stored in `outbox` next to the
 * script (see hookOutbox.ts). That is the case when nobody answers in time or
 * the answer is 503 (not ready) or 429 (too many requests). Any other answer,
 * 401 included, comes from a program that is running and refuses the report:
 * storing would fill the disk with prompts that no later attempt makes
 * acceptable. A changed token needs no storing, because the files that contain
 * it are rewritten, and every report reads them.
 */
import * as fs from 'fs';
import * as path from 'path';
import { OUTBOX_MAX_AGE_MS, OUTBOX_MAX_BYTES } from './hookOutbox.js';
import { ensureCommonFolder, writeFileAtomic } from './session/stateStore.js';

/** Forward slashes: Git Bash eats backslashes in command strings, PowerShell accepts both. */
const fwd = (p: string): string => p.split('\\').join('/');

/** An open port on this computer accepts at once; on Windows a closed one takes two seconds to refuse. */
const CONNECT_MS = 500;
const ANSWER_MS = 1500;
/** Every n-th stored report applies the limits, for the time when no window does it. */
const PRUNE_EVERY = 50;
const REPLACE_MS = 10_000;
const MAX_AGE_DAYS = OUTBOX_MAX_AGE_MS / (24 * 60 * 60 * 1000);

/**
 * Gives curl the agents' token, because arguments are visible in the process
 * list. curl runs in the folder of this file and gets only its name: Git Bash
 * would change non-ASCII characters of a path. Older versions of curl cannot
 * read a header from a file with -H, but all know --config. The OpenCode
 * plugin reads the token from this file too.
 */
const CURL_CONFIG = 'eh-curl.conf';
export const CURL_AUTH = `--config ${CURL_CONFIG}`;

function buildCurlConfig(token: string | null): string {
  const header = token ? `header = "Authorization: Bearer ${token.replace(/["\\]/g, '\\$&')}"\n` : '';
  return `# Event Horizon. Auto-generated, do not edit.\n${header}`;
}

const curlOptions = `${CURL_AUTH} --noproxy 127.0.0.1 --connect-timeout ${CONNECT_MS / 1000} --max-time ${ANSWER_MS / 1000}`;

// ── Commands ────────────────────────────────────────────────────────────────

export function shCommand(dir: string, script: string, ...args: string[]): string {
  return [`sh "${fwd(path.join(dir, script))}"`, ...args].join(' ');
}

export function powershellCommand(dir: string, script: string, ...args: string[]): string {
  return [`powershell -NoProfile -ExecutionPolicy Bypass -File "${fwd(path.join(dir, script))}"`, ...args].join(' ');
}

/**
 * Reports to `/<route>` from an agent whose shell on Windows is not known.
 * Starting PowerShell this way works in cmd, PowerShell and Git Bash.
 */
export function reportCommand(dir: string, route: 'cursor' | 'copilot' | 'opencode', store = true, platform = process.platform): string {
  return platform === 'win32'
    ? powershellCommand(dir, 'eh-hook.ps1', '-Route', route, ...(store ? [] : ['-NoStore']))
    // Without `|| true` a deleted script could block the agent: some shells then exit with 2.
    : `${shCommand(dir, 'eh-hook.sh', `/${route}`, ...(store ? [] : ['no-store']))} > /dev/null 2>&1 || true`;
}

/** True if `command` runs one of the scripts of this file. */
export function runsHookScript(command: string): boolean {
  return /\.event-horizon[\\/]eh-(hook|lock-check)\.(sh|ps1)/.test(command);
}

// ── POSIX sh ────────────────────────────────────────────────────────────────

/**
 * Reads the payload and defines `report <route> [no-store]` and what it
 * consists of. The script works in its own folder. The time and the ID
 * come from bash variables where they exist, because starting a program takes
 * tens of milliseconds on Windows. LC_ALL: older curl versions read 0.5
 * according to the locale.
 */
function shReport(port: number): string {
  return String.raw`umask 077
case $0 in
  */*) CDPATH= cd "${'${0%/*}'}" ;;
  *\\*) CDPATH= cd "${'${0%\\\\*}'}" ;;
esac 2>/dev/null || exit 0
OUTBOX=outbox
PAYLOAD=$(cat)
NOW=$EPOCHREALTIME
if [ -n "$NOW" ]; then
  NOW=${'${NOW%[.,]*}${NOW#*[.,]}'}
  TIME=${'${NOW%???}'}
  ID=$NOW-$$-$RANDOM$RANDOM
else
  TIME=$(date +%s%N 2>/dev/null)
  case $TIME in
    # macOS has no nanoseconds in date.
    ''|*[!0-9]*) TIME=$(perl -MTime::HiRes=time -e 'printf "%.0f", time * 1000' 2>/dev/null) || TIME=$(date +%s)000 ;;
    *) TIME=${'${TIME%??????}'} ;;
  esac
  ID=
  [ -r /proc/sys/kernel/random/uuid ] && read -r ID < /proc/sys/kernel/random/uuid
  [ -n "$ID" ] || ID=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
fi

# Deletes old reports, and the oldest ones above the size limit.
prune() {
  find "$OUTBOX" -type f -mtime +${MAX_AGE_DAYS - 1} -exec rm -f {} +
  ls -lnr "$OUTBOX" | awk '/\.json$/ { sum += $5; if (sum > ${OUTBOX_MAX_BYTES}) print $NF }' |
    while read -r OLD; do rm -f "$OUTBOX/$OLD"; done
}

store() {
  [ -d "$OUTBOX" ] || mkdir -p "$OUTBOX" || return
  if printf '%s' "$PAYLOAD" > "$OUTBOX/$ID.tmp"; then
    mv -f "$OUTBOX/$ID.tmp" "$OUTBOX/$TIME-$ID.$1.json"
  else
    rm -f "$OUTBOX/$ID.tmp"
  fi
  # The leading 1 keeps 08 and 09 from being read as octal numbers.
  if [ $((1${'${TIME#"${TIME%??}"}'} % ${PRUNE_EVERY})) -eq 0 ]; then prune < /dev/null & fi
}

# send <route> <curl options>
send() {
  ROUTE=$1; shift
  printf '%s' "$PAYLOAD" | LC_ALL=C curl -q -s ${curlOptions} "$@" \
    -H "Content-Type: application/json" -H "X-EH-Report-Id: $ID" \
    --data-binary @- "http://127.0.0.1:${port}/$ROUTE"
}

# store_unless_taken <status> <route>
store_unless_taken() {
  case $1 in ''|000|1??|429|503) store "$2" ;; esac
}

report() {
  CODE=$(send "$1" -o /dev/null -w '%{http_code}')
  [ "$2" = no-store ] || store_unless_taken "$CODE" "$1"
}
`;
}

/** `eh-hook.sh /<route> [no-store]` reports; `/claude/inbox` also prints the server's notice. */
export function buildHookSh(port: number): string {
  return String.raw`#!/bin/sh
# Event Horizon hook. Auto-generated, do not edit.
${shReport(port)}
NL='
'
case $1 in
  /claude/inbox)
    # Claude Code adds this hook's output to the turn, so errors print nothing.
    REPLY=$(send claude/inbox -w '\n%{http_code}' 2>/dev/null)
    CODE=${'${REPLY##*"$NL"}'}
    [ "$CODE" = 200 ] && printf '%s' "${'${REPLY%"$NL"*}'}"
    # The notice is lost, but the prompt is an event like any other.
    store_unless_taken "$CODE" claude > /dev/null 2>&1 ;;
  /claude|/cursor|/copilot|/opencode) report "${'${1#/}'}" "$2" > /dev/null 2>&1 ;;
esac
exit 0
`;
}

/** PreToolUse lock check (POSIX sh). Exits 2 with a message when another agent holds the lock. */
export function buildLockCheckSh(port: number): string {
  return String.raw`#!/bin/sh
# Event Horizon — PreToolUse lock check. Auto-generated, do not edit.
${shReport(port)}
# At the same time as the lock request, so that two slow answers do not add up.
report claude > /dev/null 2>&1 &
TN= FP= AGENT= CWD=
# One sed for all fields and no other program: each start takes up to 100 ms on Windows.
# Without the newline, the sed of macOS prints all fields on one line.
while IFS= read -r FIELD; do
  case $FIELD in
    T*) TN=${'${TN:-${FIELD#T}}'} ;;
    F*) FP=${'${FP:-${FIELD#F}}'} ;;
    A*) AGENT=${'${AGENT:-${FIELD#A}}'} ;;
    C*) CWD=${'${CWD:-${FIELD#C}}'} ;;
  esac
done <<EOF
$(printf '%s\n' "$PAYLOAD" | sed -n \
  -e 'h;s/.*"tool_name" *: *"\([^"]*\)".*/T\1/p' -e 'g;s/.*"file_path" *: *"\([^"]*\)".*/F\1/p' \
  -e 'g;s/.*"session_id" *: *"\([^"]*\)".*/A\1/p' -e 'g;s/.*"cwd" *: *"\([^"]*\)".*/C\1/p')
EOF
if [ -n "$FP" ]; then
  FOLDER=${'${CWD##*/}'}
  FOLDER=${'${FOLDER##*\\\\}'}
  ANAME="Claude Code"
  [ -n "$FOLDER" ] && ANAME="Claude Code ($FOLDER)"
  # Write/Edit tools: acquire the lock (check + acquire)
  # Read tools: just query if locked by someone else (no acquire)
  ACTION="query"
  if [ "$TN" = "Write" ] || [ "$TN" = "Edit" ] || [ "$TN" = "MultiEdit" ] || [ "$TN" = "WriteFile" ]; then
    ACTION="check"
  fi
  # Through a pipe: Git Bash changes non-ASCII characters in arguments of curl.
  RESP=$(printf '{"action":"%s","filePath":"%s","agentId":"%s","agentName":"%s","toolName":"%s"}' "$ACTION" "$FP" "$AGENT" "$ANAME" "$TN" |
    LC_ALL=C curl -q -s ${curlOptions} -H "Content-Type: application/json" \
    --data-binary @- "http://127.0.0.1:${port}/lock" 2>/dev/null)
  case $RESP in *'"allowed":false'*)
    OWNER=$(printf '%s' "$RESP" | sed -n 's/.*"owner" *: *"\([^"]*\)".*/\1/p')
    wait
    echo "[Event Horizon file lock] BLOCKED: $FP is locked by $OWNER who is actively editing it. You MUST NOT access this file by ANY means — no Read, no Write, no Edit, no Bash commands. The lock will release automatically when $OWNER finishes (within 30 seconds of their last edit). Work on OTHER files first, then retry this file later." >&2
    exit 2 ;;
  esac
  # A Read of a file in shared knowledge may be answered with its digest: the
  # server returns the PreToolUse hook JSON and Claude Code reads it from stdout.
  case $RESP in *'"hookSpecificOutput"'*) printf '%s' "$RESP" ;; esac
fi
wait
exit 0
`;
}

// ── Windows PowerShell 5.1 ──────────────────────────────────────────────────

/** The payload stays in bytes, so no console encoding can change it. */
function ps1Report(port: number, token: string | null): string {
  const auth = token ? `\n  $req.Headers.Add('Authorization', 'Bearer ${token}')` : '';
  return String.raw`$ErrorActionPreference = 'SilentlyContinue'
$utf8 = New-Object System.Text.UTF8Encoding $false
$buffer = New-Object System.IO.MemoryStream
[Console]::OpenStandardInput().CopyTo($buffer)
$payload = $buffer.ToArray()
$time = [long][math]::Floor(([DateTime]::UtcNow.Ticks - 621355968000000000) / 10000)
$id = [guid]::NewGuid().ToString('N')
$clock = [System.Diagnostics.Stopwatch]::StartNew()

function Test-Server {
  $client = New-Object System.Net.Sockets.TcpClient
  try { return $client.ConnectAsync('127.0.0.1', ${port}).Wait(${CONNECT_MS}) } catch { return $false } finally { $client.Close() }
}

function Start-Post([string]$path, [byte[]]$body) {
  $req = [System.Net.HttpWebRequest]::Create('http://127.0.0.1:${port}' + $path)
  $req.Method = 'POST'
  $req.ContentType = 'application/json'
  $req.Proxy = $null
  $req.ServicePoint.Expect100Continue = $false
  $req.Timeout = ${ANSWER_MS}
  $req.ReadWriteTimeout = ${ANSWER_MS}${auth}
  if ($path -ne '/lock') { $req.Headers.Add('X-EH-Report-Id', $id) }
  try {
    $stream = $req.GetRequestStream(); $stream.Write($body, 0, $body.Length); $stream.Close()
    return $req.GetResponseAsync()
  } catch { return $null }
}

# Status 0: no answer in time.
function Complete-Post($task) {
  $none = @{ Status = 0; Body = '' }
  if (-not $task) { return $none }
  $resp = $null
  try {
    $left = [math]::Max(0, ${ANSWER_MS} - $clock.ElapsedMilliseconds)
    if (-not $task.Wait([int]$left)) { return $none }
    $resp = $task.Result
  } catch {
    $e = $_.Exception
    while ($e -and -not ($e -is [System.Net.WebException])) { $e = $e.InnerException }
    if ($e) { $resp = $e.Response }
  }
  if (-not $resp) { return $none }
  $text = ''
  try { $text = (New-Object System.IO.StreamReader($resp.GetResponseStream(), $utf8)).ReadToEnd() } catch {}
  $status = [int]$resp.StatusCode
  $resp.Close()
  return @{ Status = $status; Body = $text }
}

function Save-Report([string]$route) {
  try {
    $dir = [System.IO.Path]::Combine($PSScriptRoot, 'outbox')
    $null = [System.IO.Directory]::CreateDirectory($dir)
    $temporary = [System.IO.Path]::Combine($dir, "$id.tmp")
    [System.IO.File]::WriteAllBytes($temporary, $payload)
    [System.IO.File]::Move($temporary, [System.IO.Path]::Combine($dir, "$time-$id.$route.json"))
    if ($time % ${PRUNE_EVERY} -ne 0) { return }
    # Deletes old reports, and the oldest ones above the size limit.
    $sum = 0
    $files = (New-Object System.IO.DirectoryInfo $dir).GetFiles('*.json')
    [array]::Sort([string[]]($files | ForEach-Object { $_.Name }), $files)
    [array]::Reverse($files)
    foreach ($file in $files) {
      $sum += $file.Length
      if ($sum -gt ${OUTBOX_MAX_BYTES} -or $file.LastWriteTimeUtc -lt [DateTime]::UtcNow.AddDays(-${MAX_AGE_DAYS})) { $file.Delete() }
    }
  } catch {}
}

function Save-UnlessTaken([int]$status, [string]$route) {
  if (@(0, 429, 503) -contains $status) { Save-Report $route }
}

# Not [Console]::Out, which uses the code page of the console.
function Write-Utf8($stream, [string]$text) {
  $bytes = $utf8.GetBytes($text)
  $stream.Write($bytes, 0, $bytes.Length)
  $stream.Flush()
}
`;
}

/** Reports to `/<Route>`. With -Inbox it prints the prompt-submit notice instead. */
export function buildHookPs1(port: number, token: string | null): string {
  return String.raw`# Event Horizon hook (PowerShell). Auto-generated, do not edit.
param([switch]$Inbox, [ValidateSet('claude', 'cursor', 'copilot', 'opencode')][string]$Route = 'claude', [switch]$NoStore)
${ps1Report(port, token)}
$task = $null
$path = "/$Route"
if ($Inbox) { $path = '/claude/inbox' }
if (Test-Server) { $task = Start-Post $path $payload }
if ($Inbox) {
  $r = Complete-Post $task
  # Claude Code adds this hook's output to the turn, so errors print nothing.
  if ($r.Status -eq 200 -and $r.Body) { Write-Utf8 ([Console]::OpenStandardOutput()) $r.Body }
  # The notice is lost, but the prompt is an event like any other.
  Save-UnlessTaken $r.Status 'claude'
} else {
  $r = Complete-Post $task
  if (-not $NoStore) { Save-UnlessTaken $r.Status $Route }
}
exit 0
`;
}

/** PreToolUse lock check (PowerShell); same behaviour as eh-lock-check.sh. */
export function buildLockCheckPs1(port: number, token: string | null): string {
  return String.raw`# Event Horizon, PreToolUse lock check (PowerShell). Auto-generated, do not edit.
${ps1Report(port, token)}
# 2 when another agent holds the lock, else 0.
function Get-LockResult {
  try { $j = $utf8.GetString($payload).TrimStart([char]0xFEFF) | ConvertFrom-Json } catch { return 0 }
  $fp = $j.tool_input.file_path
  if (-not $fp) { return 0 }
  $tn = [string]$j.tool_name
  $folder = ''
  if ($j.cwd) { $folder = Split-Path -Leaf ([string]$j.cwd) }
  $name = 'Claude Code'
  if ($folder) { $name = "Claude Code ($folder)" }
  # Write/Edit tools acquire the lock; reads only ask whether someone else holds it.
  $action = 'query'
  if (@('Write', 'Edit', 'MultiEdit', 'WriteFile') -contains $tn) { $action = 'check' }
  $body = @{ action = $action; filePath = [string]$fp; agentId = [string]$j.session_id; agentName = $name; toolName = $tn } | ConvertTo-Json -Compress
  $r = Complete-Post (Start-Post '/lock' ($utf8.GetBytes($body)))
  if ($r.Body -match '"allowed"\s*:\s*false') {
    $owner = 'another agent'
    try { $o = ($r.Body | ConvertFrom-Json).owner; if ($o) { $owner = $o } } catch {}
    Write-Utf8 ([Console]::OpenStandardError()) "[Event Horizon file lock] BLOCKED: $fp is locked by $owner who is actively editing it. You MUST NOT access this file by ANY means. No Read, no Write, no Edit, no Bash commands. The lock will release automatically when $owner finishes (within 30 seconds of their last edit). Work on OTHER files first, then retry this file later."
    return 2
  }
  # A Read of a file in shared knowledge may be answered with its digest.
  if ($r.Body -match '"hookSpecificOutput"') { Write-Utf8 ([Console]::OpenStandardOutput()) $r.Body }
  return 0
}

$task = $null
$result = 0
if (Test-Server) {
  # The report runs at the same time as the lock request, so that two slow answers do not add up.
  $task = Start-Post '/claude' $payload
  $result = Get-LockResult
}
Save-UnlessTaken (Complete-Post $task).Status 'claude'
exit $result
`;
}

// ── Files ───────────────────────────────────────────────────────────────────

function hookScripts(port: number, token: string | null, platform: NodeJS.Platform): Record<string, string> {
  return {
    // First, because the scripts need it.
    [CURL_CONFIG]: buildCurlConfig(token),
    'eh-hook.sh': buildHookSh(port),
    'eh-lock-check.sh': buildLockCheckSh(port),
    // With a BOM: Windows PowerShell 5.1 reads a script without one as ANSI.
    ...(platform === 'win32' && {
      'eh-hook.ps1': '\uFEFF' + buildHookPs1(port, token),
      'eh-lock-check.ps1': '\uFEFF' + buildLockCheckPs1(port, token),
    }),
  };
}

async function isCurrent(file: string, content: string): Promise<boolean> {
  return (await fs.promises.readFile(file, 'utf8').catch(() => null)) === content;
}

/** False when a script is missing or was made for another version, port or token. */
export async function hookScriptsCurrent(dir: string, port: number, token: string | null): Promise<boolean> {
  for (const [name, content] of Object.entries(hookScripts(port, token, process.platform))) {
    if (!(await isCurrent(path.join(dir, name), content))) return false;
  }
  return true;
}

/**
 * Atomic, because a shell reads its script while it runs. Windows refuses to
 * replace the script until then, which takes up to a few seconds per hook.
 */
async function replaceFile(file: string, content: string): Promise<void> {
  const deadline = Date.now() + REPLACE_MS;
  for (;;) {
    try {
      return await writeFileAtomic(file, content);
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      if ((code !== 'EPERM' && code !== 'EBUSY') || Date.now() > deadline) throw err;
    }
  }
}

/** Writes the file for CURL_AUTH on its own, for a script that is not in this file. */
export async function writeCurlConfig(dir: string, token: string | null): Promise<void> {
  await writeScript(path.join(dir, CURL_CONFIG), buildCurlConfig(token));
}

/** Writes the scripts, readable only by the user because they contain the token. */
export async function writeHookScripts(dir: string, port: number, token: string | null): Promise<void> {
  await ensureCommonFolder(dir);
  for (const [name, content] of Object.entries(hookScripts(port, token, process.platform))) {
    await writeScript(path.join(dir, name), content);
  }
}

/** Writes a script that only the user can read. */
export async function writeScript(file: string, content: string): Promise<void> {
  if (!(await isCurrent(file, content))) await replaceFile(file, content);
  // Earlier versions made the scripts readable for everybody.
  else await fs.promises.chmod(file, 0o600);
}
