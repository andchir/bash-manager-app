# Bash Manager

**English** · [Русский](README.ru.md)

Bash Manager is a desktop app for editing and running Bash scripts locally or on remote Linux servers over SSH.

![Bash Manager with the English interface](docs/screenshot1_en.png)

## Features

- **Script library.** Each subfolder becomes a group. Mark scripts as favorites and search by title, filename, or tag.
- **Editor.** Write scripts with Bash syntax highlighting and line numbers.
- **Run controls.** Set arguments, environment variables, and time limits. Stop a running script at any time.
- **Output and history.** Follow live, colorized output for each script separately. Review logs and exit codes from previous runs.
- **Interface.** Switch between English and Russian or light and dark themes without restarting the app.

## Connections and security

- Configure SSH and Git for a whole group or override either setting for individual scripts.
- Connect over SSH with a password or key. The app blocks connections if the server’s host key changes.
- For trusted scripts, enable automatic authentication for Git over HTTPS or for `sudo` in SSH sessions.
- The vault encrypts SSH, Git, and `sudo` credentials using a master password and locks automatically after inactivity.

[Example scripts](examples/) · [Build instructions (Russian)](docs/BUILD.md) · [MIT license](LICENSE)
