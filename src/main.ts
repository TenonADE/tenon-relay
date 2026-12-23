import { readConfig } from "./config.js";
import { startRelay } from "./relay.js";

try {
  const relay = await startRelay(readConfig(process.env));
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void relay.close());
} catch (error) {
  console.error(`tenon-relay: ${(error as Error).message}`);
  process.exitCode = 1;
}
