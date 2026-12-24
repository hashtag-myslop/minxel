/**
 * Entry point for the dev/demo app. For now it only proves the pipeline:
 * load the Rust engine in the browser and show its version. The painter UI
 * arrives in later phases.
 */
import { loadCore } from "@minxel/core";

const status = document.getElementById("status");

loadCore()
  .then((core) => {
    if (status) status.textContent = `engine ${core.version} loaded`;
  })
  .catch((error: unknown) => {
    if (status) status.textContent = `failed to load engine: ${String(error)}`;
    console.error(error);
  });
