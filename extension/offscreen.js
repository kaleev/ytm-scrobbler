// Hidden page used by the service worker to build the backup file: service workers can't
// create blob: URLs, so the JSON Lines file is assembled here and handed to chrome.downloads.
import { allBatches } from "./lib/backupdb.js";
import { toJsonl, verifyBackup } from "./lib/backup.js";

let lastUrl = null;

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== "offscreen") return false;
  (async () => {
    if (msg.type === "buildBackupFile") {
      const batches = await allBatches();
      const check = await verifyBackup(batches);
      if (lastUrl) URL.revokeObjectURL(lastUrl);
      // a specific type (application/x-ndjson) makes Chrome swap .jsonl for .ndjson
      lastUrl = URL.createObjectURL(new Blob([toJsonl(batches)], { type: "application/octet-stream" }));
      return { url: lastUrl, check };
    }
    if (msg.type === "releaseBackupFile") {
      if (lastUrl) URL.revokeObjectURL(lastUrl);
      lastUrl = null;
      return { ok: true };
    }
    return { error: true, message: `unknown request ${msg.type}` };
  })().then(sendResponse, (e) => sendResponse({ error: true, message: e?.message || String(e) }));
  return true;
});
