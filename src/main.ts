import { readConfig } from "./config.js";
import { startRelay } from "./relay.js";
import { startStun } from "./stun.js";

try {
  const config = readConfig(process.env);
  const stun = config.stun && await startStun(config.stun);
  const relay = await startRelay(config.relay);
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      void stun?.close();
      void relay.close();
    });
  }
} catch (error) {
  console.error(`tenon-relay: ${(error as Error).message}`);
  process.exit(1); // STUN 可能已在监听，只设 exitCode 退不出去。
}
