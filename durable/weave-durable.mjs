#!/usr/bin/env node
import { readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { serve } from "./acp.mjs";

const { WEAVE_DURABLE_MODEL: model, WEAVE_DURABLE_KEY_FILE: key } = process.env;
const requests = Number(process.env.WEAVE_DURABLE_REQUESTS);
const tokens = Number(process.env.WEAVE_DURABLE_OUTPUT_TOKENS);
if (
  !model ||
  !key ||
  !isAbsolute(key) ||
  !Number.isSafeInteger(requests) ||
  requests < 1 ||
  !Number.isSafeInteger(tokens) ||
  tokens / requests < 16
) {
  throw Error(
    "Configure WEAVE_DURABLE_MODEL, an absolute WEAVE_DURABLE_KEY_FILE, WEAVE_DURABLE_REQUESTS and WEAVE_DURABLE_OUTPUT_TOKENS (at least 16 per request)",
  );
}
const file = statSync(key);
if (!file.isFile() || (file.mode & 0o077) !== 0)
  throw Error("WEAVE_DURABLE_KEY_FILE must be a private file (mode 0600)");
const apiKey = readFileSync(key, "utf8").trim();
if (!apiKey) throw Error("Empty durable model API key");
serve({ provider: openaiProvider, providerId: "openai", model, apiKey, requests, tokens });
