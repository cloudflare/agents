// Optional secret, so it is not declared in cloudflare.config.ts (bindings
// there are required). Set it in .env (see .env.example).
declare namespace Cloudflare {
  interface Env {
    TELNYX_CREDENTIAL_CONNECTION_ID?: string;
  }
}
