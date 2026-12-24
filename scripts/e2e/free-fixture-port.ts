/**
 * `free-fixture-port.ts <port>`, run in a fixture's folder: the first step of
 * `cfDevWebServer`'s command. Fails when another process has the port.
 */
import { freeFixturePort } from "./cf-dev";

try {
  await freeFixturePort(process.cwd(), Number(process.argv[2]));
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
