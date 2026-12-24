import { defineWranglerConfig } from "wrangler/experimental-config";

export default defineWranglerConfig({
  // OpenCode is large: minifying leaves the object ~40 MB of its 128 MB
  // instead of ~13 MB.
  minify: true
});
