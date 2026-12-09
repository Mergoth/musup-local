import { appLogger } from "./appLogger.js";
import { initStore } from "./store.js";
import { purgeOldMessages } from "./digest/messageStore.js";
import { purgeOldSummaries } from "./digest/summaryStore.js";
import { startDigestScheduler } from "./digest/scheduler.js";
import { ensurePromptTemplates } from "./digest/promptTemplates.js";
import { startServer } from "./server.js";
import {
  initDatabase,
  purgeOldMessageAnchors,
  recordEvent,
} from "./db/database.js";
import { setWhatsappState } from "./runtimeState.js";
import { startMediaWorker } from "./media/mediaWorker.js";
import {
  collectPolledSources,
  registerSources,
  startAllSources,
} from "./sources/registry.js";
import { whatsappSource } from "./sources/whatsapp/whatsappSource.js";
import { ipasenSource } from "./sources/ipasen/collector.js";

await initDatabase();
initStore();
ensurePromptTemplates();
purgeOldMessages();
startMediaWorker();
purgeOldSummaries();
purgeOldMessageAnchors();
recordEvent("info", "app.start", "musup-local app started");

registerSources([whatsappSource, ipasenSource]);

startAllSources()
  .then(() => {
    if (process.env.DISABLE_STARTUP_COLLECT !== "true") {
      return collectPolledSources();
    }
    return undefined;
  })
  .catch((err) => {
    setWhatsappState("error");
    recordEvent("error", "collector.fatal", "Fatal collector error", {
      message: err instanceof Error ? err.message : String(err),
    });
    appLogger.error("Fatal collector error", err);
    process.exit(1);
  });

startServer();
startDigestScheduler();
