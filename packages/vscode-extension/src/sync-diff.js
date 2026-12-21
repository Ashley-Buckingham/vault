"use strict";

// Keep only key names and comparison results; never return secret values.
function compareSecrets(local, remote, provider) {
  const groups = new Map();
  for (const variable of remote) {
    const list = groups.get(variable.key) || [];
    list.push(variable);
    groups.set(variable.key, list);
  }
  const names = [...new Set([...local.keys, ...groups.keys()])].sort();
  return names.map((name) => {
    const variants = groups.get(name) || [];
    let status;
    if (variants.length > 1) status = "Multiple GitLab scopes — review before syncing";
    else if (!Object.hasOwn(local.env, name)) status = "Remote only — push leaves it unchanged";
    else if (!variants.length) status = "Vault only — push will create it";
    else if (provider === "github") status = "Exists on both — value cannot be compared";
    else if (typeof variants[0].value !== "string") status = "Remote value unavailable";
    else status = local.env[name] === variants[0].value ? "Values match" : "Values differ";
    return { name, status };
  });
}

module.exports = { compareSecrets };
