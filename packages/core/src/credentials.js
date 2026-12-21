"use strict";

const { TOTP_ENV_ARG } = require("./constants");

/**
 * Resolve passphrase from options, env var name, or prompt hook.
 * @param {import("./runtime").VaultRuntime} runtime
 * @param {object} options
 * @param {string} envArgName - Key on options (e.g. passphrase-env).
 * @param {string} promptText
 * @param {{ promptSecret?: (t: string) => Promise<string> }} [hooks]
 */
async function resolveSecret(runtime, options, envArgName, promptText, hooks = {}) {
  if (typeof options.passphrase === "string" && options.passphrase.length > 0) {
    return options.passphrase;
  }
  const envName = options[envArgName];
  if (envName) {
    const value = runtime.env[envName];
    if (typeof value !== "string" || value.length === 0) {
      throw new Error(`Environment variable ${envName} is empty or not set.`);
    }
    return value;
  }
  const promptFn = options.promptSecret || hooks.promptSecret;
  if (typeof promptFn === "function") {
    return promptFn(promptText);
  }
  throw new Error("Passphrase required: set passphrase, passphrase-env, or promptSecret.");
}

/**
 * Resolve TOTP code from options, env, or line prompt hook.
 * @param {import("./runtime").VaultRuntime} runtime
 * @param {object} options
 * @param {string} promptText
 * @param {{ promptLine?: (t: string) => Promise<string> }} [hooks]
 */
async function resolveCode(runtime, options, promptText, hooks = {}) {
  if (typeof options.totpCode === "string" && options.totpCode.trim().length > 0) {
    return options.totpCode.trim();
  }
  const envName = options[TOTP_ENV_ARG];
  if (envName) {
    const value = runtime.env[envName];
    if (typeof value !== "string" || value.length === 0) {
      throw new Error(`Environment variable ${envName} is empty or not set.`);
    }
    return value.trim();
  }
  if (options.promptTotp) return (await options.promptTotp(promptText)).trim();
  const stdinOk = runtime.stdinIsTTY !== false;
  if (!stdinOk) {
    throw new Error("TOTP required. Use totp-env, options.totpCode, or enable stdin TTY / promptLine.");
  }
  const promptFn = options.promptLine || hooks.promptLine;
  if (typeof promptFn === "function") {
    return promptFn(promptText);
  }
  throw new Error("TOTP required. Set totp-env, options.totpCode, or provide promptLine.");
}

module.exports = {
  resolveSecret,
  resolveCode,
};
