#!/usr/bin/env node
// Any failure lets the tool call through: the feed then reviews the write after the fact.
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const provider = process.argv[2];
const RELEVANT = /\bbb\s+(memory|skill)\b|skills?\/|skill-sources|\.agents\b/;

function serverUrl() {
  if (process.env.BB_SERVER_URL) return process.env.BB_SERVER_URL;
  const dataDir = process.env.BB_DATA_DIR ?? path.join(os.homedir(), ".bb");
  return JSON.parse(readFileSync(path.join(dataDir, "bb-app-runtime.json"), "utf8")).serverUrl;
}

function deny(message) {
  const out =
    provider === "agy"
      ? { decision: "deny", reason: message }
      : {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: message,
          },
        };
  process.stdout.write(JSON.stringify(out));
}

async function main() {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  if (!RELEVANT.test(raw)) return;
  const response = await fetch(`${serverUrl()}/api/v1/plugins/skillwatch/http/hook`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ provider, threadId: process.env.BB_THREAD_ID ?? null, payload: JSON.parse(raw) }),
    signal: AbortSignal.timeout(295_000),
  });
  if (!response.ok) return;
  const result = await response.json();
  if (result.decision === "deny") deny(result.message);
}

main().catch(() => undefined);
