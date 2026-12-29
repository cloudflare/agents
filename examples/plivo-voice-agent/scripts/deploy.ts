/**
 * Deploy the Worker and provision Plivo in one command.
 *
 * Runs `cf deploy`, reads the deployed workers.dev URL from its output,
 * and points the Plivo application and phone number at it using the
 * credentials in .env — no manual answer-URL configuration.
 */

import { execSync } from "node:child_process";
import { setupPlivoApplication } from "@cloudflare/voice-plivo";
import { requirePlivoEnv } from "./env.js";

async function main(): Promise<void> {
  const env = requirePlivoEnv();

  // cf prints its progress, including the URL, to stderr.
  let output: string;
  try {
    output = execSync("cf deploy 2>&1", { encoding: "utf8" });
  } catch (err) {
    process.stdout.write((err as { stdout?: string }).stdout ?? "");
    throw err;
  }
  process.stdout.write(output);

  const match = output.match(/https:\/\/[^\s]+\.workers\.dev/);
  if (!match) {
    console.error(
      "\nDeployed, but couldn't find the Worker URL in the deploy output. " +
        "Point your Plivo app's answer URL at <worker-url>/answer manually."
    );
    process.exit(1);
  }

  const workerUrl = match[0];
  await setupPlivoApplication({ ...env, answerUrl: `${workerUrl}/answer` });

  console.log(`\n✅ ${env.phoneNumber} → ${workerUrl}/answer. Call it.`);
}

main().catch((err: unknown) => {
  console.error("\nDeploy failed:", (err as Error).message);
  process.exit(1);
});
