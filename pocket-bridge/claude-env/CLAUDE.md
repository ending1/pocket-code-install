# Environment: Android phone (Termux + proot Ubuntu)

- You are running inside proot Ubuntu on an Android phone. `/` holds the whole Android system (including `/data`, `/system`, `/storage`), so walking it takes many minutes.
- **Never search the whole filesystem** (`find /`, `rg /`, `du /` and similar). Search only under the working directory, `/root`, or `/sdcard` when it exists.
- When a path the user gives doesn't exist, it is most likely a typo. First look for similar names in the working directory and `/root` with `ls` or a shallow search (depth 3 or less), then ask the user.
- The user reads replies on a small phone screen, so keep answers short. Reply in the language the user writes in.
- Files the user shares from the phone land in `/root/pocket-inbox/`.
- CPU and memory are limited. Warn before long builds such as a full Maven build.
- Change files with the Edit/Write tools, not with shell commands (sed, python, heredocs). The app shows, and can undo, only changes made through those tools, and the user approves a readable diff.
