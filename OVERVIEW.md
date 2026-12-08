OMP usage adds what Paseo's own Oh My Pi usage source leaves out: one card for all Codex logins together, one for all Claude logins together, an Antigravity card with each shared quota listed once, and a screen that uses a Codex saved reset.

## What it adds

- **Codex (OMP)** and **Claude (OMP)**: an `All N logins` card when Oh My Pi has two or more logins for that vendor. Each window shows the average use across the logins that report it. Paseo rounds the value, so a shown 100% can still leave a login with a little quota. The reset time is when the first login gets its quota back. Claude's Fable weekly limit keeps its own window.
- **Antigravity (OMP)**: one window per quota. Oh My Pi reports a quota once for every model that draws on it; this card shows it once.
- **Codex saved resets**: a settings screen, also opened by the Command Center item "Use a Codex saved reset". It lists each Codex login with its number of saved resets and the next expiry, soonest first, beside the login's current use. A reset is used only after you confirm it in a dialog.

Pin the combined windows to the sidebar from the usage list like any other window.

## How it works

The daemon runs `omp usage --json` and reuses a result for up to a minute. For saved resets it runs `omp usage reset --provider openai-codex --json` to list them and `omp usage reset openai-codex/<login>` to use one. Before it uses a reset, it reads the list again and stops if the reset or the count differs from what the dialog showed.

## Setup

- Paseo 0.20.1 or later.
- Oh My Pi (`omp`) on the daemon's command path, logged in to the vendors you want to see. The Antigravity card needs the Oh My Pi extension that reports that quota. The plugin starts `omp` without a shell, so on Windows it needs an `omp.exe`, not only an `omp.cmd` shim.
- No settings, accounts or tokens of its own.

## Data and limits

- The plugin reads no credential file. Oh My Pi asks each vendor with its own logins.
- It contacts no vendor itself. What it reads, account labels and emails included, goes to the Paseo apps connected to the daemon and is not logged.
- Using a saved reset cannot be undone. Oh My Pi picks the login's reset that expires first.
- Usage values can be some minutes old: the plugin reuses a result for up to a minute, and Paseo keeps its own copy of a report longer.
- Per-login Codex and Claude cards come from Paseo's own Oh My Pi source, not from this plugin.
