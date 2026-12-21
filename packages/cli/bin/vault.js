#!/usr/bin/env node
"use strict";

const { run } = require("../src/run");

run().catch((error) => {
  process.stderr.write(`Error: ${error.message}\n`);
  process.exitCode = 1;
});
