# Discord Rich Presence for Oh My Pi

A plugin for [omp (Oh My Pi)](https://github.com/can1357/oh-my-pi) that shows what it is doing on your
Discord profile:

    Playing OMP
    Opus 5.6 Extra・79.6K tokens
    Working・3.2K tokens

The second line is the model, effort level and tokens used by all sessions since the status came on. The third
line is one of:

| Status | Meaning |
| --- | --- |
| `Working・3.2K tokens` | Output tokens written since omp started on your prompt. Goes up as each step finishes. |
| `Working・44s` | How long omp has been working, until its first step finishes and there are tokens to count. |
| `Working・2 subagents` | How many subagents are running, including those that subagents started. |
| `Working・2 threads (3 subagents)` | How many sessions are working at once, with their subagents if there are any. |
| `Idle・10m 58s` | How long since any session was working. |

All omp sessions on your computer share one status, whether they run in several terminal windows or in an
editor. The model and effort level are those of the one you prompted last, leaving out idle ones while
another is working. The token count covers the same time as Discord's timer: sessions that have ended still
count, and what a resumed session used before does not. It starts again from zero once the status has
disappeared. The status updates every few seconds and stays, as `Idle`, for as long as a session is open. It
disappears when they all end, or after a day without activity.

## Install

You need omp and the Discord desktop app, both on the same computer. It works on macOS, Windows and Linux,
and is tested with omp 19.2.1 and 19.8.11.

1. Create an application at <https://discord.com/developers/applications>. Any name works, because the
   plugin sets the one Discord shows.
2. Copy its **Application ID** from the General Information page. It is public, not a secret.
3. Install the plugin and give it that ID:

   ```bash
   omp plugin install github:aerialascent/omp-rpc
   omp plugin config set omp-rpc client_id YOUR_APPLICATION_ID
   ```

4. Start a new omp session.

To update later, run `omp plugin upgrade omp-rpc`.

## Options

Set these with `omp plugin config set omp-rpc NAME VALUE`. They apply to sessions you start afterwards.

| Option | Values |
| --- | --- |
| `client_id` | Your Discord application ID. Required. The `OMP_RPC_CLIENT_ID` environment variable overrides it. |
| `token_count` | The number on the second line. `session` (default) counts the input, output and cache writes of all sessions, subagents included. `total` adds cache reads, so it grows quickly. `context` is what is in the context window of one session now. |
| `show_custom_models` | `true` shows the names of models omp does not know, such as your own or your company's. By default they show as "Custom model". |

To use another icon, change `ICON` in `src/daemon.js` to an https link to your image.

## Privacy

Discord gets the model, effort level, token counts, working and idle time, and number of threads and
subagents. Prompts, file names and project names are never sent.

The plugin talks only to the Discord app on your computer. It takes these numbers from omp, and
makes no network requests itself.

## If nothing shows

- Turn on activity sharing in Discord, under **Settings > Activity Privacy**.
- Run `omp plugin list` and check that `omp-rpc` is there and enabled.
- Read `daemon.log` in `~/.omp/omp-rpc/` (on Windows, `%USERPROFILE%\.omp\omp-rpc\`). "Invalid Client
  ID" means the application ID is wrong.
- omp has to run on the computer that Discord is on. It will not show for SSH, containers or WSL.
- If the status comes and goes, check your internet connection. Discord drops every app's status when it
  goes offline, and the plugin puts it back a few seconds after Discord returns.

## Development

`omp plugin link PATH` installs your own copy of this folder. Run the tests with `npm test` (Node.js 20.11
or later; the plugin itself does not need Node.js). On Windows, quit Discord first.

A small background process holds the connection to Discord. The first session starts it, and it exits a few
seconds after the last one ends.

## Uninstall

```bash
omp plugin uninstall omp-rpc
```

[MIT licensed](LICENSE). This is an unofficial project, not affiliated with Oh My Pi or Discord. The icon is
omp's own, used under [its MIT license](assets/NOTICE.txt).
