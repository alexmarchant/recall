#!/usr/bin/env -S node --no-warnings=ExperimentalWarning
// recall — search local Claude Code and Codex sessions across all working directories.
//
// One private SQLite index lives at ~/.local/share/recall/sessions.db. Each session keeps
// its working directory in sessions.cwd. No project list or per-folder setup is needed.
// Sources are ~/.claude/projects and ~/.codex/{sessions,archived_sessions}, including
// compressed Codex rollouts. CLAUDE_CONFIG_DIR and CODEX_HOME override the source roots.
// RECALL_DB overrides the database path. Keep the index local. It includes pasted data.
//
// Setup from this script's directory (Node 22 with built-in SQLite and Zstandard, no packages)
//   mkdir -p ~/.local/bin
//   chmod +x recall.mjs && ln -s "$PWD/recall.mjs" ~/.local/bin/recall
//   recall sync
//   recall --help
//
// The first sync builds the index from available transcripts. Later commands refresh changed
// transcripts automatically. With read-only access, queries warn and use the last synced index.
// Run recall sync with write access to catch up. Help does not open the database.
//
// Optional guidance to copy into personal Claude Code or Codex instructions
//
//   ## Past sessions
//   Before asking me to repeat a past decision or diagnosis, run `recall search <terms>`.
//   Follow a promising hit with the `recall read …` command it prints. Search spans all
//   folders and both agents. Check the folder and date, then verify against current code.
//   Use `--harness claude` or `--harness codex` to narrow results. Use `--kind all` to
//   include tool calls and output. See `recall --help` for the full command list and schema.
//   Keep session history private and out of shared files and pull requests.

import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { zstdDecompressSync } from 'node:zlib';

process.umask(0o077);
const DATABASE_PATH = process.env.RECALL_DB ?? join(homedir(), '.local/share/recall/sessions.db');
const CLAUDE_CODE_TRANSCRIPTS = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects');
const CODEX_HOME = process.env.CODEX_HOME ?? join(homedir(), '.codex');

const EVENT_KINDS = ['user', 'assistant', 'summary', 'notice', 'tool_call', 'tool_result'];
const CONVERSATION_KINDS = ['user', 'assistant', 'summary'];
const HARNESS_MESSAGE =
  /^<(bash-input|side-sessions-event|task-notification|cross-session-message|command-name|command-message|local-command-stdout|scheduled-task)[ >]/;
const SCHEMA_VERSION = 3;
const OWN_COMMAND = /\brecall(\.mjs)?\s+(search|read|sessions|sql|sync)\b/;
const READ_TEXT_LIMIT = 2000;
const HITS_PER_SESSION = 2;
const OUTLINE_TEXT_LIMIT = 110;

const HELP = `recall — search local Claude Code and Codex sessions across all folders

  recall search <terms> [--kind all] [--harness claude|codex] [--limit 10] [--include-current]
      Ranked full-text search of what was said. Every term must appear in one event, in any
      order. For an exact phrase, keep the double quotes past the shell: recall search '"purge clock"'
      At most ${HITS_PER_SESSION} hits per session. Codex progress updates rank below equally relevant answers.
      --kind all also searches tool calls and their output; or list kinds, e.g. --kind tool_result.
      Your own session is searched only up to its last compaction, since you still hold the rest;
      --include-current searches all of it.
  recall read <session-id> [seq] [--context 5] [--kind all] [--full] [--outline]
      Show the conversation around one position in a session: the event at seq plus --context
      messages either side. --kind all includes tool calls and output.
      Long texts are cut. Read one event whole with --context 0 --full; --full on a wide window is huge.
      --outline prints one line per event instead, e.g. --outline --context 40 to find your way around.
  recall sessions [--harness claude|codex] [--limit 30]
      Most recently active sessions with working directories. Both harnesses are included by default.
  recall sql "<select statement>"
      Read-only SQL, one JSON object per row.
  recall sync
      Index new transcript content and report what changed. Other commands do this implicitly.
      With read-only access, searches use the last synced index and print a warning.

Tables
  sessions(id, harness, parent_session_id, title, cwd, started_at, ended_at, last_compaction)
      A subagent run is its own session whose parent_session_id is the session that spawned it.
  events(id, session_id, seq, ts, kind, tool_name, git_branch, text, is_progress)
      kind is one of: ${EVENT_KINDS.join(', ')}. seq orders events within a session.
      user = typed by the person. summary = a compaction summary. notice = text the harness put
      in the user role: subagent results, messages from other sessions, slash-command output.
      A forked session holds only what was said after the fork; earlier history stays with its parent.
  events_fts(text)
      FTS5 index over events.text; join on events_fts.rowid = events.id.

Examples
  recall search purge clock
  recall search "ERR_FILE_NOT_FOUND" --kind all
  recall read <session-id> 76 --outline
  recall sql "select kind, count(*) from events where git_branch = 'main' group by kind"
`;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    harness TEXT NOT NULL,
    parent_session_id TEXT,
    title TEXT,
    cwd TEXT,
    started_at TEXT,
    ended_at TEXT,
    last_compaction TEXT
  );

  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    seq INTEGER NOT NULL,
    ts TEXT,
    kind TEXT NOT NULL,
    tool_name TEXT,
    git_branch TEXT,
    text TEXT NOT NULL,
    is_progress INTEGER NOT NULL DEFAULT 0,
    UNIQUE (session_id, seq)
  );

  CREATE TABLE IF NOT EXISTS message_owners (
    source_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS transcript_files (
    path TEXT PRIMARY KEY,
    size INTEGER NOT NULL,
    mtime REAL NOT NULL
  );

  CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
    text, content='events', content_rowid='id', tokenize='porter unicode61'
  );

  CREATE TRIGGER IF NOT EXISTS events_after_insert AFTER INSERT ON events BEGIN
    INSERT INTO events_fts(rowid, text) VALUES (new.id, new.text);
  END;

  CREATE TRIGGER IF NOT EXISTS events_after_delete AFTER DELETE ON events BEGIN
    INSERT INTO events_fts(events_fts, rowid, text) VALUES ('delete', old.id, old.text);
  END;
`;

function initializeDatabase(database) {
  // A sandboxed reader can't create SQLite's WAL sidecar files in the global index directory.
  database.exec('PRAGMA busy_timeout = 30000; PRAGMA journal_mode = DELETE;');

  const storedVersion = database.prepare('PRAGMA user_version').get().user_version;
  if (storedVersion !== SCHEMA_VERSION) {
    database.exec(`
      BEGIN IMMEDIATE;
      DROP TABLE IF EXISTS events_fts;
      DROP TABLE IF EXISTS events;
      DROP TABLE IF EXISTS sessions;
      DROP TABLE IF EXISTS transcript_files;
      DROP TABLE IF EXISTS message_owners;
      PRAGMA user_version = ${SCHEMA_VERSION};
      COMMIT;
    `);
  }
  database.exec(SCHEMA);
}

function openIndex(command) {
  let database;
  try {
    mkdirSync(dirname(DATABASE_PATH), { recursive: true });
    database = new DatabaseSync(DATABASE_PATH);
    initializeDatabase(database);
    return { database, syncStats: sync(database) };
  } catch (error) {
    database?.close();
    const denied = ['EACCES', 'EPERM', 'EROFS'].includes(error.code) || [8, 14].includes(error.errcode);
    if (!denied || command === 'sync' || !existsSync(DATABASE_PATH)) throw error;
    database = new DatabaseSync(DATABASE_PATH, { readOnly: true });
    database.exec('PRAGMA busy_timeout = 30000');
    if (database.prepare('PRAGMA user_version').get().user_version !== SCHEMA_VERSION) throw error;
    console.warn(
      'recall: index is read-only. Using the last sync. Run recall sync with write access for newer sessions.',
    );
    return { database };
  }
}

// ---- Claude Code transcripts ----

function readJsonLines(filePath) {
  const data = readFileSync(filePath);
  const rawLines = (filePath.endsWith('.zst') ? zstdDecompressSync(data) : data).toString('utf8').split('\n');
  const parsedLines = [];
  for (const rawLine of rawLines) {
    if (rawLine.trim() === '') continue;
    try {
      parsedLines.push(JSON.parse(rawLine));
    } catch {
      // A live session's last line can be half-written.
    }
  }
  return parsedLines;
}

function claudeCodeSessionId(transcriptPath) {
  const fileName = basename(transcriptPath, '.jsonl');
  const parentDirectory = dirname(transcriptPath);
  if (basename(parentDirectory) !== 'subagents') return fileName;

  const parentSessionId = basename(dirname(parentDirectory));
  const agentId = fileName.replace(/^agent-/, '');
  return `${parentSessionId}:${agentId}`;
}

function stripSystemReminders(text) {
  return text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
}

function flattenToolResultContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = content.map((block) => {
    if (block.type === 'text') return block.text;
    if (block.type === 'image') return '[image]';
    if (block.type === 'tool_reference') return block.tool_name;
    return JSON.stringify(block);
  });
  return parts.join('\n');
}

// The user role also carries text nobody typed: compaction summaries, subagent results,
// messages from other sessions and slash-command plumbing.
function userTextToEvent(line, rawText) {
  const text = stripSystemReminders(rawText).replace(
    /^<artifact-view-context\b[^>]*>[\s\S]*?<\/artifact-view-context>\s*/,
    '',
  );
  const isFromHarness =
    (line.origin !== undefined && line.origin.kind !== 'human') ||
    HARNESS_MESSAGE.test(text) ||
    /^\[Request interrupted by user( for tool use)?\]$/.test(text);

  let kind = 'user';
  if (isFromHarness) kind = 'notice';
  if (line.isCompactSummary) kind = 'summary';
  return { kind, toolName: null, text };
}

function userLineToEvents(line, toolCalls) {
  const content = line.message.content;
  if (typeof content === 'string') {
    return [userTextToEvent(line, content)];
  }

  const events = [];
  for (const block of content) {
    if (block.type === 'text') {
      events.push(userTextToEvent(line, block.text));
    }
    if (block.type === 'tool_result' && !toolCalls.ownCommandIds.has(block.tool_use_id)) {
      const toolName = toolCalls.namesById.get(block.tool_use_id) ?? null;
      events.push({ kind: 'tool_result', toolName, text: flattenToolResultContent(block.content) });
    }
  }
  return events;
}

function assistantLineToEvents(line, toolCalls) {
  const events = [];
  for (const block of line.message.content) {
    if (block.type === 'text') {
      events.push({ kind: 'assistant', toolName: null, text: block.text });
    }
    if (block.type === 'tool_use') {
      const isOwnCommand = block.name === 'Bash' && OWN_COMMAND.test(block.input.command ?? '');
      if (isOwnCommand) {
        toolCalls.ownCommandIds.add(block.id);
        continue;
      }
      toolCalls.namesById.set(block.id, block.name);
      events.push({ kind: 'tool_call', toolName: block.name, text: JSON.stringify(block.input) });
    }
  }
  return events;
}

function readSubagentDescription(transcriptPath) {
  const metaPath = transcriptPath.replace(/\.jsonl$/, '.meta.json');
  if (!existsSync(metaPath)) return null;
  const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
  return `${meta.agentType}: ${meta.description}`;
}

// A session moved between the root checkout and a worktree leaves overlapping copies of its
// transcript in both project folders, so one session can have several files.
function parseClaudeCodeSession(sessionId, transcriptPaths) {
  const isSubagent = sessionId.includes(':');
  const allLines = transcriptPaths.flatMap(readJsonLines);

  const messageLinesByUuid = new Map();
  for (const line of allLines) {
    const isMessage = line.type === 'user' || line.type === 'assistant';
    if (!isMessage || line.isMeta || messageLinesByUuid.has(line.uuid)) continue;
    messageLinesByUuid.set(line.uuid, line);
  }
  const messageLines = [...messageLinesByUuid.values()].sort((first, second) =>
    first.timestamp.localeCompare(second.timestamp),
  );

  const toolCalls = { namesById: new Map(), ownCommandIds: new Set() };
  const events = [];
  for (const line of messageLines) {
    const lineEvents =
      line.type === 'user' ? userLineToEvents(line, toolCalls) : assistantLineToEvents(line, toolCalls);

    for (const lineEvent of lineEvents) {
      if (lineEvent.text === '') continue;
      events.push({
        ...lineEvent,
        kind: isSubagent && lineEvent.kind === 'user' ? 'notice' : lineEvent.kind,
        seq: events.length,
        ts: line.timestamp,
        gitBranch: line.gitBranch ?? null,
        sourceId: line.uuid,
      });
    }
  }

  const customTitle = allLines.findLast((line) => line.type === 'custom-title')?.customTitle;
  const subagentTitle = isSubagent ? readSubagentDescription(transcriptPaths[0]) : null;
  const firstUserText = events.find((event) => event.kind === 'user')?.text.slice(0, 80);

  const session = {
    id: sessionId,
    harness: 'claude-code',
    parentSessionId: isSubagent ? sessionId.split(':')[0] : null,
    title: subagentTitle ?? customTitle ?? firstUserText ?? null,
    cwd: messageLines[0]?.cwd ?? null,
    startedAt: messageLines[0]?.timestamp ?? null,
    endedAt: messageLines.at(-1)?.timestamp ?? null,
    lastCompaction: events.findLast((event) => event.kind === 'summary')?.ts ?? null,
  };

  return { session, events };
}

// ---- Codex transcripts ----

function codexTitles() {
  const indexPath = join(CODEX_HOME, 'session_index.jsonl');
  const titles = new Map();
  if (existsSync(indexPath)) {
    for (const entry of readJsonLines(indexPath)) {
      if (entry.thread_name) titles.set(entry.id, entry.thread_name);
    }
  }
  return titles;
}

function codexText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (['input_text', 'output_text', 'text'].includes(block.type)) return block.text;
      if (['input_image', 'image'].includes(block.type)) return '[image]';
      return '';
    })
    .filter(Boolean)
    .join('\n')
    .trim();
}

function codexUserEvent(content) {
  let text = codexText(content);
  if (
    /^(# AGENTS\.md instructions\b|<(recommended_plugins|environment_context|turn_aborted|external_codex_apps_open_page)\b)/.test(
      text,
    )
  )
    return null;
  if (/^<(subagent_notification|task)\b/.test(text)) return { kind: 'notice', text };
  if (
    /^(# Context from my IDE|# Files mentioned by the user:|# Chrome tabs:|## Code review guidelines|# Review findings:|<in-app-browser-context\b)/.test(
      text,
    )
  ) {
    text = text.replace(/^[\s\S]*?^## My request(?: for Codex)?:\s*/m, '');
  }
  if (text.startsWith('# Diff comments:')) {
    text = text
      .replace(/^# Diff comments:\s*/, '')
      .replace(/\s*## My request for Codex:\s*/, '\n\n')
      .trim();
  }
  if (text.startsWith('<send_user_message_question_reply>')) {
    try {
      const replies = JSON.parse(text.replace(/<\/?send_user_message_question_reply>/g, ''));
      text = replies.map(({ question, answer }) => question + '\n' + answer).join('\n');
    } catch {
      return { kind: 'notice', text };
    }
  }
  text = text
    .replace(/^<in-app-browser-context\b[^>]*>[\s\S]*?<\/in-app-browser-context>\s*/, '')
    .replace(/<\/?image(?: name=[^>]*)?>/g, '')
    .trim();
  const voice = text.match(/^<realtime_delegation\b[\s\S]*?<transcript_delta>([\s\S]*?)<\/transcript_delta>/);
  if (voice) text = voice[1].trim();
  return { kind: 'user', text };
}

function codexResponseEvent(item, toolCalls) {
  if (item.type === 'message') {
    if (item.role === 'user') return codexUserEvent(item.content);
    if (item.role === 'assistant')
      return { kind: 'assistant', text: codexText(item.content), isProgress: item.phase === 'commentary' };
  }
  if (item.type === 'agent_message') return { kind: 'notice', text: codexText(item.content) };
  if (item.type === 'function_call' || item.type === 'custom_tool_call') {
    const text = item.arguments ?? item.input ?? '';
    if (item.call_id && OWN_COMMAND.test(text)) {
      toolCalls.ownCommandIds.add(item.call_id);
      return null;
    }
    if (item.call_id) toolCalls.namesById.set(item.call_id, item.name);
    return { kind: 'tool_call', toolName: item.name, text };
  }
  if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
    if (toolCalls.ownCommandIds.has(item.call_id)) return null;
    const toolName = toolCalls.namesById.get(item.call_id) ?? item.name ?? null;
    return { kind: 'tool_result', toolName, text: codexText(item.output) };
  }
  return null;
}

// A resumed thread can have several rollouts. Archive copies can also repeat the same rows.
function codexLines(files) {
  if (files.length === 1) return readJsonLines(files[0].path);
  const byLine = new Map();
  for (const file of files) {
    for (const line of readJsonLines(file.path)) byLine.set(JSON.stringify(line), line);
  }
  return [...byLine.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

function parseCodexSession(files, filesBySessionId, titles) {
  const lines = codexLines(files);
  const meta = lines.find((line) => line.type === 'session_meta')?.payload;
  if (!meta?.id || meta.source?.subagent?.other === 'guardian' || meta.thread_source?.guardian_review) return null;

  // Forks replay the parent's turns with new timestamps. Older messages have no individual IDs.
  const inheritedTurns = new Set();
  if (meta.forked_from_id) {
    for (const line of codexLines(filesBySessionId.get(meta.forked_from_id) ?? [])) {
      if (line.payload?.turn_id) inheritedTurns.add(line.payload.turn_id);
    }
  }

  const parentSessionId = meta.parent_thread_id ?? meta.source?.subagent?.thread_spawn?.parent_thread_id ?? null;
  const toolCalls = { namesById: new Map(), ownCommandIds: new Set() };
  const events = [];
  let lastCompaction = null;
  let inherited = false;
  for (const { type, payload, timestamp } of lines) {
    if (type === 'turn_context' || (type === 'event_msg' && payload.type === 'task_started')) {
      inherited = inheritedTurns.has(payload.turn_id);
    }
    if (inherited) continue;
    let event;
    if (type === 'compacted') {
      lastCompaction = timestamp;
      event = { kind: 'summary', text: payload.message };
    } else if (type === 'response_item') {
      event = codexResponseEvent(payload, toolCalls);
    }
    if (!event?.text) continue;
    if (parentSessionId && event.kind === 'user') event.kind = 'notice';
    events.push({
      ...event,
      seq: events.length,
      ts: timestamp,
      toolName: event.toolName ?? null,
      gitBranch: meta.git?.branch ?? null,
    });
  }
  const firstPrompt = events.find((event) => event.kind === 'user') ?? events.find((event) => event.kind === 'notice');
  const fallbackTitle = firstPrompt?.text.replace(/^[\s\S]*?\nPayload:\s*/, '').slice(0, 80);
  const session = {
    id: meta.id,
    harness: 'codex',
    parentSessionId,
    title: titles.get(meta.id) ?? fallbackTitle ?? null,
    cwd: meta.cwd ?? null,
    startedAt: meta.timestamp ?? lines[0].timestamp,
    endedAt: events.at(-1)?.ts ?? meta.timestamp,
    lastCompaction,
  };
  return { session, events };
}

function listTranscripts() {
  const filesBySessionId = new Map();
  for (const root of [CLAUDE_CODE_TRANSCRIPTS, join(CODEX_HOME, 'sessions'), join(CODEX_HOME, 'archived_sessions')]) {
    if (!existsSync(root)) continue;
    const isCodex = root !== CLAUDE_CODE_TRANSCRIPTS;
    for (const entry of readdirSync(root, { recursive: true })) {
      const path = join(root, entry);
      if (!entry.endsWith('.jsonl') && !(isCodex && entry.endsWith('.jsonl.zst'))) continue;
      const sessionId = isCodex
        ? (basename(entry).match(/([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})(?:_[\da-f-]+)?\.jsonl(?:\.zst)?$/i)?.[1] ??
          path)
        : claudeCodeSessionId(path);
      const stats = statSync(path, { throwIfNoEntry: false });
      if (!stats?.isFile()) continue;
      const file = { path, isCodex, size: stats.size, mtime: stats.mtimeMs, createdAt: stats.birthtimeMs };
      filesBySessionId.set(sessionId, [...(filesBySessionId.get(sessionId) ?? []), file]);
    }
  }
  return filesBySessionId;
}

// ---- Storing ----

function saveSession(database, { session, events }) {
  const insertEvent = database.prepare(`
    INSERT INTO events (session_id, seq, ts, kind, tool_name, git_branch, text, is_progress) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  database.prepare('DELETE FROM events WHERE session_id = ?').run(session.id);
  database.prepare('DELETE FROM sessions WHERE id = ?').run(session.id);
  database
    .prepare(
      `INSERT INTO sessions (id, harness, parent_session_id, title, cwd, started_at, ended_at, last_compaction)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      session.id,
      session.harness,
      session.parentSessionId,
      session.title,
      session.cwd,
      session.startedAt,
      session.endedAt,
      session.lastCompaction,
    );
  // A forked Claude session's transcript repeats its parent's history under the same message ids.
  // Whichever session stores a message first keeps it; sync visits older transcripts first.
  const claimMessage = database.prepare('INSERT OR IGNORE INTO message_owners (source_id, session_id) VALUES (?, ?)');
  const findOwner = database.prepare('SELECT session_id FROM message_owners WHERE source_id = ?');

  let inserted = 0;
  for (const event of events) {
    if (event.sourceId) {
      claimMessage.run(event.sourceId, session.id);
      if (findOwner.get(event.sourceId).session_id !== session.id) continue;
    }

    insertEvent.run(
      session.id,
      event.seq,
      event.ts,
      event.kind,
      event.toolName,
      event.gitBranch,
      event.text,
      Number(!!event.isProgress),
    );
    inserted++;
  }
  if (inserted === 0) database.prepare('DELETE FROM sessions WHERE id = ?').run(session.id);
  return inserted;
}

// Several agents can run recall at once, so the whole sync holds the write lock: a second
// process waits, then sees the sizes the first one recorded and has nothing left to do.
function sync(database) {
  database.exec('BEGIN IMMEDIATE');

  const knownFiles = new Map();
  for (const row of database.prepare('SELECT * FROM transcript_files').all()) {
    knownFiles.set(row.path, row);
  }
  const filesBySessionId = listTranscripts();
  const titles = codexTitles();

  const updateTitle = database.prepare(
    "UPDATE sessions SET title = ? WHERE harness = 'codex' AND id = ? AND title IS NOT ?",
  );
  for (const [id, title] of titles) updateTitle.run(title, id, title);

  const earliestFile = (files) => Math.min(...files.map((file) => file.createdAt));
  const oldestSessionsFirst = [...filesBySessionId].sort(
    ([, firstFiles], [, secondFiles]) => earliestFile(firstFiles) - earliestFile(secondFiles),
  );

  const rememberFile = database.prepare('INSERT OR REPLACE INTO transcript_files (path, size, mtime) VALUES (?, ?, ?)');
  const stats = { sessionsIndexed: 0, eventsIndexed: 0, skipped: 0 };

  for (const [sessionId, files] of oldestSessionsFirst) {
    const hasChanged = files.some((file) => {
      const known = knownFiles.get(file.path);
      return known?.size !== file.size || known.mtime !== file.mtime;
    });
    if (!hasChanged) continue;

    let parsed;
    try {
      parsed = files[0].isCodex
        ? parseCodexSession(files, filesBySessionId, titles)
        : parseClaudeCodeSession(
            sessionId,
            files.map((file) => file.path),
          );
    } catch (error) {
      // Codex can move or compress a live rollout during sync. Retry it on the next command.
      if (error.code !== 'ENOENT' && !error.code?.startsWith('ZSTD_')) throw error;
      console.warn(`recall: will retry ${files[0].path} (${error.message})`);
      stats.skipped++;
      continue;
    }

    const inserted = parsed?.events.length ? saveSession(database, parsed) : 0;
    if (inserted) stats.sessionsIndexed += 1;
    else stats.skipped += 1;
    stats.eventsIndexed += inserted;
    for (const file of files) {
      rememberFile.run(file.path, file.size, file.mtime);
    }
  }

  database.exec('COMMIT');
  return stats;
}

// ---- Commands ----

function quoteTerms(input) {
  const terms = input.match(/"[^"]+"|\S+/g) ?? [];
  return terms.map((term) => `"${term.replaceAll('"', '')}"`);
}

function formatTimestamp(timestamp) {
  return timestamp ? timestamp.slice(0, 16).replace('T', ' ') : 'unknown time';
}

function describeEvent(event) {
  return event.tool_name ? `${event.kind} ${event.tool_name}` : event.kind;
}

function resolveHarness(options) {
  if (!options.harness) return null;
  if (options.harness === 'claude' || options.harness === 'claude-code') return 'claude-code';
  if (options.harness === 'codex') return 'codex';
  throw new Error('use --harness claude or --harness codex');
}

function describeSession(session) {
  const title = (session.title ?? 'untitled').replace(/\s+/g, ' ');
  const cwd = session.cwd?.startsWith(homedir() + '/') ? '~' + session.cwd.slice(homedir().length) : session.cwd;
  return `[${session.harness}] ${title}  (${cwd ?? 'unknown folder'})`;
}

function findHits(database, ftsQuery, kinds, limit, inContext, harness) {
  const kindPlaceholders = kinds.map(() => '?').join(', ');

  // FTS5 scores are negative. A short progress update often outranks the answer to the same question.
  const score = 'bm25(events_fts) * CASE WHEN e.is_progress THEN 0.5 ELSE 1 END';

  // Both queries must see one snapshot: another process re-indexing a live session
  // between them would hand the second query ids that now belong to other events.
  database.exec('BEGIN');
  const bestEventIds = database
    .prepare(
      `WITH matches AS (
         SELECT e.id, e.session_id, ${score} AS score
         FROM events_fts
         JOIN events e ON e.id = events_fts.rowid
         JOIN sessions s ON s.id = e.session_id
         WHERE (? IS NULL OR s.harness = ?) AND events_fts MATCH ? AND e.kind IN (${kindPlaceholders})
           AND NOT ((e.session_id = ? OR s.parent_session_id IS ?) AND e.ts >= ?)
       ),
       ranked AS (
         SELECT *, row_number() OVER (PARTITION BY session_id ORDER BY score) AS rank_in_session
         FROM matches
       )
       SELECT id FROM ranked WHERE rank_in_session <= ? ORDER BY score LIMIT ?`,
    )
    .all(
      harness,
      harness,
      ftsQuery,
      ...kinds,
      inContext.sessionId,
      inContext.sessionId,
      inContext.since,
      HITS_PER_SESSION,
      limit,
    )
    .map((row) => row.id);

  // Filter on e.id, never events_fts.rowid: Node binds numbers as REAL, and FTS5 ignores a
  // single REAL rowid, pairing every matching row with one event.
  const idPlaceholders = bestEventIds.map(() => '?').join(', ');
  const hits = database
    .prepare(
      `SELECT e.session_id, e.seq, e.ts, e.kind, e.tool_name, s.title, s.harness, s.cwd,
              snippet(events_fts, 0, '', '', '…', 40) AS snippet
       FROM events_fts
       JOIN events e ON e.id = events_fts.rowid
       JOIN sessions s ON s.id = e.session_id
       WHERE events_fts MATCH ? AND e.id IN (${idPlaceholders})
       ORDER BY ${score}`,
    )
    .all(ftsQuery, ...bestEventIds);
  database.exec('COMMIT');

  return hits;
}

function resolveKinds(options) {
  if (options.kind === 'all') return EVENT_KINDS;

  if (options.kind === undefined) return CONVERSATION_KINDS;

  const kinds = options.kind.split(',');
  const unknownKind = kinds.find((kind) => !EVENT_KINDS.includes(kind));
  if (unknownKind) throw new Error(`unknown kind "${unknownKind}"; use all, ${EVENT_KINDS.join(', ')}`);
  return kinds;
}

// The calling session already holds everything since its last compaction, so search skips that
// part. What came before a compaction is gone from its context and is the most useful to find.
function findWhatCallerStillHasInContext(database, options) {
  const callingSessionId =
    process.env.CODEX_THREAD_ID || process.env.CLAUDE_CODE_SESSION_ID || process.env.CODEX_SESSION_ID;
  if (options['include-current'] || callingSessionId === undefined) return { sessionId: '', since: '' };

  const lastCompaction = database
    .prepare(`SELECT last_compaction AS ts FROM sessions WHERE id = ?`)
    .get(callingSessionId);
  return { sessionId: callingSessionId, since: lastCompaction?.ts ?? '' };
}

function search(database, query, options) {
  const kinds = resolveKinds(options);
  const harness = resolveHarness(options);
  const terms = quoteTerms(query);
  const limit = Number(options.limit ?? 10);

  const inContext = findWhatCallerStillHasInContext(database, options);

  let hits = findHits(database, terms.join(' '), kinds, limit, inContext, harness);
  if (hits.length === 0 && terms.length > 1) {
    hits = findHits(database, terms.join(' OR '), kinds, limit, inContext, harness);
    if (hits.length > 0) console.log('no event has every term; showing events with any of them\n');
  }

  if (hits.length === 0) {
    console.log('no matches');
    return;
  }
  for (const hit of hits) {
    console.log(`${formatTimestamp(hit.ts)}  ${describeEvent(hit)}  —  ${describeSession(hit)}`);
    console.log(`  ${hit.snippet.replace(/\s+/g, ' ')}`);
    console.log(`  recall read ${hit.session_id} ${hit.seq}\n`);
  }
}

function read(database, sessionId, seqArgument, options) {
  const session = database.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
  if (!session) throw new Error(`no session with id ${sessionId}`);

  const kinds = resolveKinds(options);
  const kindPlaceholders = kinds.map(() => '?').join(', ');
  const context = Number(options.context ?? 5);
  const centre = seqArgument === undefined ? 0 : Number(seqArgument);

  const events = database
    .prepare(
      `SELECT * FROM (
         SELECT * FROM events WHERE session_id = ? AND seq < ? AND kind IN (${kindPlaceholders})
         ORDER BY seq DESC LIMIT ?
       )
       UNION ALL
       SELECT * FROM events WHERE session_id = ? AND seq = ?
       UNION ALL
       SELECT * FROM (
         SELECT * FROM events WHERE session_id = ? AND seq > ? AND kind IN (${kindPlaceholders})
         ORDER BY seq LIMIT ?
       )
       ORDER BY seq`,
    )
    .all(sessionId, centre, ...kinds, context, sessionId, centre, sessionId, centre, ...kinds, context);

  console.log(`${describeSession(session)}  ${formatTimestamp(session.started_at)}\n`);
  for (const event of events) {
    const header = `#${event.seq}  ${formatTimestamp(event.ts)}  ${describeEvent(event)}  [${event.git_branch ?? ''}]`;
    if (options.outline) {
      const firstWords = event.text.slice(0, OUTLINE_TEXT_LIMIT).replace(/\s+/g, ' ');
      console.log(`${header}  ${firstWords}`);
      continue;
    }

    const isCut = !options.full && event.text.length > READ_TEXT_LIMIT;
    const text = isCut ? event.text.slice(0, READ_TEXT_LIMIT) : event.text;
    console.log(header);
    console.log(text);
    if (isCut) {
      const hiddenCharacters = event.text.length - READ_TEXT_LIMIT;
      console.log(`… (${hiddenCharacters} more characters: recall read ${sessionId} ${event.seq} --context 0 --full)`);
    }
    console.log('');
  }
}

function listSessions(database, options) {
  const harness = resolveHarness(options);
  const sessions = database
    .prepare(
      `SELECT s.id, s.title, s.harness, s.cwd, s.ended_at, count(e.id) AS event_count,
              group_concat(DISTINCT e.git_branch) AS branches
       FROM sessions s
       LEFT JOIN events e ON e.session_id = s.id
       WHERE s.parent_session_id IS NULL AND (? IS NULL OR s.harness = ?)
       GROUP BY s.id
       HAVING count(e.id) > 0
       ORDER BY s.ended_at DESC
       LIMIT ?`,
    )
    .all(harness, harness, Number(options.limit ?? 30));

  for (const session of sessions) {
    console.log(`${formatTimestamp(session.ended_at)}  ${session.id}  ${session.event_count} events`);
    console.log(`  ${describeSession(session)}  [${session.branches ?? ''}]`);
  }
}

function runSql(statement) {
  const readOnlyDatabase = new DatabaseSync(DATABASE_PATH, { readOnly: true });
  readOnlyDatabase.exec('PRAGMA busy_timeout = 30000');
  for (const row of readOnlyDatabase.prepare(statement).all()) {
    console.log(JSON.stringify(row));
  }
}

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    kind: { type: 'string' },
    harness: { type: 'string' },
    limit: { type: 'string' },
    context: { type: 'string' },
    full: { type: 'boolean' },
    'include-current': { type: 'boolean' },
    outline: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
});
const [command, ...commandArguments] = positionals;

if (options.help || command === undefined) {
  console.log(HELP);
  process.exit(0);
}

try {
  const { database, syncStats } = openIndex(command);

  if (command === 'sync') {
    console.log(
      `indexed ${syncStats.sessionsIndexed} sessions (${syncStats.eventsIndexed} events), ` +
        `skipped ${syncStats.skipped} internal, empty or duplicate sessions -> ${DATABASE_PATH}`,
    );
  } else if (command === 'search' && commandArguments.length > 0) {
    search(database, commandArguments.join(' '), options);
  } else if (command === 'read' && commandArguments.length > 0) {
    read(database, commandArguments[0], commandArguments[1], options);
  } else if (command === 'sessions') {
    listSessions(database, options);
  } else if (command === 'sql' && commandArguments.length === 1) {
    runSql(commandArguments[0]);
  } else {
    console.error(HELP);
    process.exit(1);
  }
} catch (error) {
  console.error(`recall: ${error.message}`);
  process.exit(1);
}
