---
"agents": patch
---

Bash skill scripts no longer fail with exit code 126 and lose their output when they name `/workspace` in stderr (just-bash 3.6.5) or `read` non-ASCII input and print it (just-bash 3.2.0 and later). **On just-bash 3.6.5, some scripts still fail:** if a script runs a command through `bash x.sh`, `bash -c`, `sh`, `xargs`, `find -exec`, `timeout` or `env`, and that command writes a path such as `/workspace/...` to stderr, the script stops there with exit code 126 and that command's output is lost. just-bash 3.6.4 does not have this problem. See [Execution](https://developers.cloudflare.com/agents/skills/execution/).
