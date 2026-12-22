# VoxAI Call

Your AI agent calls your iPhone when it is done or needs you. You pick up and talk.

- **No subscription**, no account, no phone number to rent.
- **End-to-end encrypted.** The relay in the middle cannot read what either of you says.
- **Speech stays on the phone.** Recognition and the voice run on the iPhone; only encrypted text travels.

Needs [VoxAI for iPhone](https://apps.apple.com/app/id6826491548) (iOS 26) and Node 18 or later on the computer. Setup page: https://voxai.ethanflow.com/call

## Install

Claude Code:

```bash
claude plugin marketplace add Ethan-YS/voxai-mcp
claude plugin install voxai-call@voxai
```

Codex:

```bash
codex mcp add voxai-call -- npx -y https://github.com/Ethan-YS/voxai-mcp/releases/download/call-v0.1.0/voxai-call-0.1.0.tgz
```

Any other agent that supports MCP: add that `npx` command as a stdio MCP server named `voxai-call`.

Then ask your agent to pair: it shows a QR code on your screen; in VoxAI choose **Connect the AI on your computer** and scan it. From then on, tell it "call me when it's done".

## Tools

| Tool | |
|---|---|
| `pair_phone` | Show a QR code and wait for the phone to scan it |
| `call_user` | Ring the phone, with a short reason |
| `say` | Say something during the call, then wait for the answer |
| `listen` | Wait for what the user says |
| `hang_up` | End the call |
| `wait_for_call` | Wait for the user to call the agent from the phone |
| `call_status` | Whether a phone is paired and whether a call is going on |
| `unpair_phone` | Remove the pairing and delete its data from the relay |

Pairing keys stay in `~/.voxai-call/` on this computer. Unpairing deletes everything the relay holds for that pairing.
