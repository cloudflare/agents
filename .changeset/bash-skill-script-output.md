---
"agents": patch
---

Bash skill scripts no longer fail with exit code 126 and lose their output when they name `/workspace` in stderr (just-bash 3.6.5) or `read` non-ASCII input and print it (just-bash 3.2.0 and later). On just-bash 3.6.5, a script still fails this way if a command it runs through `bash`, `sh`, `xargs`, `find -exec`, `timeout` or `env` writes such a path to stderr; just-bash 3.6.4 does not have that problem. `$0` is now `bash` instead of `/skill-script.sh`, so a script that reads its own text must use its path under `/skill/scripts/`. See [Execution](https://developers.cloudflare.com/agents/skills/execution/).
