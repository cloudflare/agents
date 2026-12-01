---
"agents": minor
---

Your code can now watch and drive the browser alongside the model: `CdpConnection` delivers CDP events with `on()` and `waitFor()`, `send()` is typed from `devtools-protocol`, and `Browser`'s new `hostObserver` runs your code in each tab the model uses. Browser sessions also answer page dialogs that used to stall a tab. See [Browse the web](https://developers.cloudflare.com/agents/tools/browser/).
