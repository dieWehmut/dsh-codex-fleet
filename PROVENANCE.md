# Provenance

dsh-codex-fleet is an independent implementation for DeepSeek Harness (DSH).
Its feature set (batch-dispatch agents, status, follow-up messages, record
reading) was inspired by community projects such as:

- https://github.com/asdetycv1zzc/dsh-better-subagent (MIT) — prototype of a
  better subagent dispatch plugin for DSH.
- https://github.com/omdsh-dev/dsh-better-subagent — installed variant that
  demonstrated the `codex exec --json` CLI channel.

No source files are copied from these projects. The Codex CLI invocation and
JSONL event shapes in `docs/CONTRACT.md` were verified against codex 0.174.0
on the development machine. This project is released under the MIT license.
