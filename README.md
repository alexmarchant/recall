# recall

Search past Claude Code and Codex conversations from the terminal. Run a search from any directory, then copy the `recall read` command under a hit to see what was said around it.

```sh
recall search docker restart
recall search '"connection refused"' --kind all
recall sessions --harness codex --limit 5
```

**Each computer keeps its own history.** Git shares the script and documentation. Recall reads local transcripts and stores a private search index on that computer. The index can contain pasted text, commands, and tool output.

## Install on a Mac

Use a recent Node.js release with built-in SQLite and Zstandard support. Tested with Node 22.23.2. There are no packages to install. The install commands use Git.

```sh
git clone https://github.com/alexmarchant/recall.git "$HOME/recall"
cd "$HOME/recall"
mkdir -p "$HOME/.local/bin"
ln -s "$PWD/recall.mjs" "$HOME/.local/bin/recall"
export PATH="$HOME/.local/bin:$PATH"
recall sync
recall sessions --limit 5
```

If `~/.local/bin` is missing from your usual PATH, add the `export` line to `~/.zshrc`. If the link already exists, check `ls -l ~/.local/bin/recall` before changing it.

## Update another computer

After pushing changes from one computer, run this in the other computer's clone.

```sh
git pull --ff-only
recall --help
```

The symlink picks up the new code immediately. `recall sync` refreshes the local search index. It does not pull code or copy conversations between machines.

## Find a conversation

| Goal | Command |
| --- | --- |
| Find your own words | `recall search migration --kind user` |
| Search one agent | `recall search migration --harness claude` or `--harness codex` |
| Include commands, results, and notices | `recall search migration --kind all` |
| Include the calling agent's current context | `recall search migration --include-current` |
| Scan surrounding messages | `recall read <session-id> <seq> --outline --context 20` |
| Read one complete event | `recall read <session-id> <seq> --context 0 --full` |
| Inspect the command list and database schema | `recall --help` |

Search looks for all terms in one message and falls back to any term if there are no matches. Put double quotes inside shell quotes for a phrase, as in `recall search '"connection refused"'`. Each hit shows the agent, date, working directory, and a ready-to-run read command.

By default, search includes user messages, assistant replies, and compaction summaries. When the calling agent supplies its session ID, search skips the part of the conversation still in context. Earlier messages remain searchable after compaction.

For a breakdown by folder, run a read-only query.

```sh
recall sql "select cwd, harness, count(*) as sessions from sessions group by cwd, harness order by sessions desc"
```

## How indexing works

The first sync builds a SQLite full-text index across all local projects. Later queries check for changed transcripts and refresh the affected sessions. Archived Codex transcripts, including compressed `.jsonl.zst` files, are included. Worker sessions are searchable. Automated Codex review threads are skipped.

| Location | Default | Override |
| --- | --- | --- |
| Claude Code transcripts | `~/.claude/projects/` | `CLAUDE_CONFIG_DIR` sets the directory containing `projects/` |
| Codex transcripts | `~/.codex/sessions/` and `~/.codex/archived_sessions/` | `CODEX_HOME` sets their parent directory |
| Local index | `~/.local/share/recall/sessions.db` | `RECALL_DB` sets the database file path |

If a sandbox blocks writes, queries can use an existing index and print a warning. Run `recall sync` in a terminal with write access to include newer conversations. Only transcripts still available locally can be recovered in a fresh rebuild.

## Optional agent instructions

Copy this into your personal Claude Code or Codex instructions.

```markdown
## Past sessions

Before asking me to repeat a past decision or diagnosis, run `recall search <terms>`.
Follow a promising hit with the `recall read` command it prints. Check the folder
and date, then verify the conclusion against current code. Use `--kind all` for
tool output and `recall --help` for more options. Keep session history private
and out of shared files and pull requests.
```

## License

[MIT](LICENSE)
