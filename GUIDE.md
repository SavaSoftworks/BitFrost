# BitFrost Guide

## Setup

### Codex

Install and sign in to the Codex CLI or the ChatGPT desktop app. Nothing else to do.

BitFrost checks the standalone CLI, the desktop app's downloaded CLI releases,
and its bundled CLI. On macOS, it looks for ChatGPT in `/Applications` and
`~/Applications`, including the signed CLI inside `Contents/Resources/codex-cli`.

### ZCode (GLM)

Sign in to ZCode's command-line tool once. On Linux (change `/opt/ZCode` if ZCode is elsewhere):

```
ELECTRON_RUN_AS_NODE=1 ZCODE_BUILTIN_PROVIDER_CONFIG_FILE=/opt/ZCode/resources/config/provider/zcode-builtin.json /opt/ZCode/zcode /opt/ZCode/resources/glm/zcode.cjs login
```

On macOS (change `/Applications/ZCode.app` if ZCode is elsewhere):

```sh
ELECTRON_RUN_AS_NODE=1 \
  ZCODE_BUILTIN_PROVIDER_CONFIG_FILE="/Applications/ZCode.app/Contents/Resources/config/provider/zcode-builtin.json" \
  "/Applications/ZCode.app/Contents/MacOS/ZCode" \
  "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs" login
```

BitFrost finds ZCode in `/Applications`, `~/Applications`, or `/opt/ZCode`, and
through a `zcode` executable on PATH. A custom `providers.zcode.dir` or
`BITFROST_ZCODE_DIR` can name the Linux install directory or the macOS `.app` bundle.

Then run `bitfrost setup zcode` once. Without it, GLM can't ask you for permission and is refused instead.

### OpenCode, Oh My Pi, Gemini CLI, Crush

Sign in to the app first (`opencode auth login`, `omp`, `gemini`, or `crush login` and Crush's own provider setup). Then open the config screen (`bitfrost config`), turn the app on and pick its models. Or do the same by hand in `~/.config/bitfrost/config.json`:

```json
{
  "providers": {
    "opencode": { "enabled": true, "models": ["deepseek/*"] },
    "omp": { "enabled": true, "models": ["deepseek/deepseek-v4-pro"] },
    "gemini": { "enabled": true },
    "crush": { "enabled": true, "models": ["opencode-go/glm-5.3"] }
  }
}
```

OpenCode, Oh My Pi and Crush need `models`: only the models listed there are offered. `*` works as a wildcard. Gemini CLI offers all its models unless you name ones to skip.

Any model they list can be offered, Claude, GPT, GLM and Gemini included. A Claude model needs a pattern that names it, like anthropic/* or its full id. A bare * doesn't turn Claude models on. Claude models get no short names, so names like sonnet keep meaning Claude Code's own models. If Codex, ZCode or Gemini CLI also offers that model, theirs keeps the short name, like glm, and the copy is named after its model id, like opencode-go-glm-5-3.

### Grok Build

Sign in to the Grok CLI (`grok login`). Then open the config screen (`bitfrost config`) and turn Grok Build on. Or do the same by hand in `~/.config/bitfrost/config.json`:

```json
{ "providers": { "grok": { "enabled": true } } }
```

It offers all its Grok models without a `models` list. No setup step. BitFrost runs it in always-approve mode and gates every action itself, so reads and edits inside the task folder run without asking; other commands and actions ask you. Its own subagents and scheduled runs are refused.

### Antigravity

Sign in to Antigravity. Personal Google accounts work, including on the free plan. Then open the config screen (`bitfrost config`) and turn Antigravity on. Or do the same by hand in `~/.config/bitfrost/config.json`:

```json
{ "providers": { "agy": { "enabled": true } } }
```

Turning it on installs a small BitFrost bridge plugin into `~/.gemini/config/plugins/bitfrost-bridge`, so there is no setup step. If BitFrost ever says the bridge is missing, run `bitfrost setup agy`. The plugin does nothing in your own `agy` sessions and is removed by `bitfrost uninstall`. Reads and edits inside the task folder run without asking; commands and other actions ask you. Its subagents, agent messaging, workflows and schedules are refused.

It offers Gemini models, for example Gemini 3.8 Flash with effort low, medium and high, and gpt-oss. Antigravity's separate per-effort model ids show as one model with efforts, and its Claude models stay off until you turn them on in the config screen, or name them in `"anthropic": [...]` under `providers.agy`. Without a current bridge, BitFrost keeps Antigravity's permission prompts on, so actions that need permission are refused.

### Why did my Antigravity models disappear?

Check that Antigravity is enabled in BitFrost and that the Antigravity CLI is signed in. Refresh the BitFrost Models page to fetch the list again and see any error. If you use an API key, set it in the environment that starts the BitFrost helper. The desktop app may start the helper without loading your shell settings.

### Custom Claude profiles

Run the installer with `CLAUDE_CONFIG_DIR` set to your profile to install the plugin there:

```sh
curl -fsSL https://github.com/SavaSoftworks/BitFrost/releases/latest/download/install.sh | CLAUDE_CONFIG_DIR="$HOME/.claude-other" sh
```

Add `"CLAUDE_CODE_ENABLE_FUNCTION_HOOKS": "1"` to the `env` block of that profile's `settings.json`.

Also list the profile on the config screen's Settings page, or in `allowedProfiles` in `~/.config/bitfrost/config.json`:

```json
{ "allowedProfiles": ["~/.claude", "~/.claude-other"] }
```

Profiles not listed get no subagents.

### Choosing settings

Use Settings in `bitfrost config` to manage Claude profiles, Auto mode, official handback, history retention and app locations. `bitfrost setup` asks about options you haven't chosen; `bitfrost setup handback` lets you change handback.

The installer and `bitfrost update` ask about new options. Updates from the TUI leave them for **Configure new settings** on Home. Use Up/Down or W/S to choose an answer, Left/Right or A/D to revisit steps, and Enter/E to continue. Review your choices and save at the final step; cancelling leaves them unanswered. You can also run `bitfrost setup` later. Unanswered settings use their defaults. Claude mentions unchosen settings once.

### How do I open the config screen?

Run `bitfrost config`, or just `bitfrost` in a terminal. Models manages providers, models and usage statistics; Settings manages configuration; Status shows sessions and daemon activity. Press Tab, or your controller's left shoulder button, to view controls. Gamepads are supported on Linux.

If the interface can't open on your platform, BitFrost prints help and tells you to edit `~/.config/bitfrost/config.json`.

### How do I turn a model on or off?

On the Models page, pick an app, then pick a model. Apps serving their own company's models, like Codex, ZCode and Gemini CLI, offer every model unless you turn them off, which adds the model to `providers.<app>.disabled`:

```json
{ "providers": { "codex": { "disabled": ["gpt-5-mini"] } } }
```

Apps serving many companies' models, like OpenCode, Oh My Pi and Crush, only offer the models you list, so turning one on adds it:

```json
{ "providers": { "opencode": { "models": ["deepseek/*"] } } }
```

`*` works as a wildcard. Configuration reloads automatically; start a new Claude session to refresh its available models.

### Why is an app dimmed on the Models page?

That app isn't installed, or BitFrost can't find it. Install and sign in to it, then open the screen again. You can also set where it lives in the screen's Settings page, or in `~/.config/bitfrost/config.json` as `providers.<app>.bin` (or `providers.zcode.dir`).

### Can I use the config screen over SSH or without animations?

Keyboard and mouse controls work over SSH. To turn off animation, set `BITFROST_NO_ANIM=1`.

### Updating, or installing a specific version

Run `bitfrost update`. It installs the latest release if it's newer than yours, and does nothing otherwise. The config screen (`bitfrost`) also checks when it opens and shows an Update button when there's a newer release; it installs it and reopens on the new version without leaving the screen.

Install and update migrate your database and process existing history before activating the new release. This also happens when reinstalling with retained history. If agents are running, installation asks you to let them finish first. A migration failure stops installation and leaves the previous version active.

Before migrating an existing database, BitFrost saves a private backup in `~/bitfrost-db-backups` (or `BITFROST_BACKUP_DIR`). Historical usage is rebuilt from the data still retained; already deleted history cannot be recovered. For a source checkout or a manually replaced installation, run `bitfrost migrate` before starting the daemon.

For a specific version, run that release's installer. It installs its own version:

```
curl -fsSL https://github.com/SavaSoftworks/BitFrost/releases/download/v0.8.1/install.sh | sh
```

### How do I update BitFrost from Claude Code?

Claude tells you when a new BitFrost version is available. Ask it to update BitFrost and it runs bitfrost update, then asks about any new settings in Claude Code and saves your choices when you confirm. Start a new Claude Code session afterward to load the new plugin. To turn off update checks, set "updateCheck": false in config.json.

### Uninstalling

Run `bitfrost uninstall`. It lists what it will remove and asks whether to remove BitFrost, your configuration, and your subagent history and usage stats. Keeping history preserves it for a reinstall.

`--yes` removes everything without prompting; add `--keep-config` or `--keep-history` to preserve either. It also removes the Antigravity bridge plugin, if installed. If a subagent is running, uninstall changes nothing and asks you to wait.

## Troubleshooting

### No BitFrost models in Claude

- Start a new Claude session. If no model can be offered, it shows a BitFrost note saying why.
- Check `CLAUDE_CODE_ENABLE_FUNCTION_HOOKS` is `"1"` in the `env` block of your Claude profile's `settings.json` (`~/.claude/settings.json` by default).
- Run `bitfrost status` to see which apps were found and how many models each offers.

### BitFrost can't find Node, Codex or ZCode

Set `BITFROST_NODE`, `BITFROST_CODEX_BIN` or `BITFROST_ZCODE_DIR`, or in `config.json`:

```json
{ "providers": { "codex": { "bin": "/path/to/codex" }, "zcode": { "dir": "/opt/ZCode" } } }
```

You can also set an app's location on the config screen's Settings page.

Node must be 23.6 or newer.

### "BitFrost is off: config.json is invalid"

Fix the file, then start a new session. `bitfrost status` shows what's wrong.

### Does an app work?

```
bitfrost selftest opencode deepseek/deepseek-v4-flash
bitfrost selftest --all
```

### Where's the log?

`$XDG_RUNTIME_DIR/bitfrost/bitfrostd.log`, or `/tmp/bitfrost-<uid>/bitfrost/bitfrostd.log`.

### Do I need to restart after changing config or updating an app?

BitFrost reloads configuration and detects app updates automatically. Changes that require restarting an app wait until its active tasks finish. Start a new Claude session to refresh its available models. To restart the daemon manually, run `bitfrost restart`.

### How do I turn an app off?

On the config screen, pick the app on the Settings page and turn it off. Or set `"enabled": false` under its name in `providers` in `~/.config/bitfrost/config.json`. Grok Build and Antigravity start off, so turn them on this way first.

## Using it

### How do I set reasoning effort?

Say it: "have sol6 on high review this".

### Can Claude see what a subagent is doing?

Yes. Ask "what is glm doing?". Claude checks BitFrost for the current step, recent tool calls, latest text, token usage and run time.

### Can I message a subagent while it works?

Yes, through Claude. Codex models take the message inside their current turn. Antigravity steers the running turn, like Codex. Grok Build has no steering, so a message waits for its next turn. GLM and OpenCode models get it when their turn ends. If it can't wait, ask Claude to interrupt: the subagent stops its current step and carries on in the same conversation with your message. Claude is told which of these happened.

### Can I resume a subagent after restarting Claude?

Yes. Reopen the conversation and ask Claude to continue it. It picks up in the same conversation inside its app. For OpenCode this only works if your OpenCode version can reopen sessions.

### Where does BitFrost keep subagent history?

In `~/.local/share/bitfrost/bitfrost.db`, or `~/Library/Application Support/BitFrost/bitfrost.db` on macOS. Raw events are kept 30 days after a session ends and messages 180 days. Change this on the config screen's Settings page, or by hand:

```json
{ "retention": { "eventsDays": 30, "messagesDays": 180 } }
```

Usage totals are kept forever, even after transcripts are deleted.

It holds the subagents' commands and tool output, so it can contain anything they read. The database is stored with owner-only file permissions. `bitfrost uninstall` asks before deleting it unless you use `--yes`.

### Where do the usage numbers come from?

From the subagent runs BitFrost has recorded. The Models page shows usage for Today, 7 days, 30 days and All time, including tokens, cache reads, sessions, turns, failures and average durations. Charts show hourly usage for Today and daily usage for the other periods. Each model also shows when it was first and last used.

### Who answers a subagent's permission requests?

In normal mode, you decide. BitFrost denies unanswered requests. In auto mode, BitFrost uses your Auto mode setting. For Grok Build and Antigravity, BitFrost allows reads and edits inside the task folder and blocks nested agents and schedules. In Review model mode, Antigravity's own tool permission setting decides other actions. If Antigravity refuses an action headless, BitFrost reports the refusal without asking.

### How do I change what Auto mode does?

Run **bitfrost setup auto-mode** (**bitfrostd setup auto-mode** if you invoke the helper directly), or open Auto mode on the TUI Settings page.

- **Review model** uses Claude to review permission requests, defaulting to Sonnet with low reasoning effort. Choose the effort on the Settings page. Codex uses its built-in reviewer and Antigravity uses its own tool permission setting.
- **YOLO mode** lets supported harnesses run without asking. The other harnesses use the review model.
- **Ask the orchestrator** pauses the subagent so the Claude session that started it can decide. Claude Code's auto mode checks that decision.

### What is official handback?

Normally BitFrost writes the step that returns a finished subagent's report to Claude. With this setting on, a Claude model writes that step instead, so auto mode's safety classifier reviews the report on its way through. BitFrost only accepts the report word for word: the model gets up to three tries, then BitFrost hands the report over itself. The extra Claude step counts toward your Claude usage.

Turn it on from the config screen's Settings page, with `bitfrost setup handback`, or in `~/.config/bitfrost/config.json`:

```json
{ "handback": { "enabled": true, "model": "sonnet", "effort": "low" } }
```

`model` is a family name (Haiku, Sonnet, Opus or Fable; Sonnet is the default) or a full model id. A family name means that family's newest model as of your BitFrost release, so updating BitFrost moves you to a newer one. `effort` is `low` unless you set it. A change applies without a restart.

### Does it use my accounts?

Yes. Your coding apps use their configured accounts. See [Accounts, terms and affiliation](README.md#accounts-terms-and-affiliation) for usage limits, responsibilities and project affiliation.
