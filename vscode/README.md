# Doroko for VS Code

Your Doroko agents, chats and channels in the side bar, beside your code. Works in VS Code, Cursor, Windsurf and VSCodium.

- Chat with an agent in the folder you have open, and watch it work
- Select code and press `Ctrl+Alt+D` (`Cmd+Alt+D` on a Mac) to ask about it
- Click a file an agent mentions to open it at that line
- Get told when an agent needs an answer
- Press `Ctrl+Alt+Space` for a suggestion at the cursor, or let it suggest while you type
- Let it write the commit message, from your changes and the way earlier messages are written

## Set up

It needs [Doroko](https://github.com/Jaysmito101/doroko) running on this computer. In a terminal:

```sh
doroko vscode
```

That installs or updates the extension, and asks you to approve the editor by comparing a code. Doroko keeps the extension up to date from then on.

## Suggestions and commit messages

They are written by the coding agents you already have in Doroko, on their plan. No other key or model is needed. Click **Suggest** in the status bar to turn them on or off. *Model, context, and what was sent…* there lets you choose the agent, model and thinking, the most lines (up to 300), and what it may see: other open files, your last edits, errors, and the chat that is open.

**Behind the scenes** on that page lists each request: what it saw, what was left out, the exact text sent and the answer, the time, tokens and cost. It is not saved.

It also suggests changes in lines that are already there, for example where a name you just changed is used. What goes is red, what comes is green: `Tab` takes it and shows the next one, `Escape` drops them. If it is out of sight, the first `Tab` goes there.

Suggestions while you type are off until you choose them. They stop at a daily limit, and when most of the plan is used. Files with secrets and files Git ignores are never sent.

The button for commit messages is above the message box in Source Control. It describes what is staged, or everything if nothing is.

## How it connects

Over a private pipe to Doroko on the same computer, never over the network. The editor has its own key, which you can remove any time with `doroko vscode remove` or on the device's page in Doroko. It can use your chats, channels and boards, ask for suggestions and commit messages, and not your account, settings, terminal or screen.
