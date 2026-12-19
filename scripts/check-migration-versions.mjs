#!/usr/bin/env node
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";

const directory = resolve(process.cwd(), "migrations");
const entries = await readdir(directory, { withFileTypes: true });
const sqlFiles = entries.filter(entry => entry.name.endsWith(".sql"));
const errors = [];
const versions = new Map();

for (const entry of sqlFiles) {
  const match = /^(\d{3,})_([a-z0-9_]+)\.sql$/.exec(entry.name);
  if (!match) {
    errors.push("Invalid migration filename: " + entry.name + " (expected NNN_lowercase_name.sql)");
    continue;
  }
  if (!entry.isFile()) {
    errors.push("Migration path is not a regular file: " + entry.name);
    continue;
  }
  const version = match[1];
  const previous = versions.get(version);
  if (previous) {
    errors.push("Duplicate migration version " + version + ": " + previous + " and " + entry.name);
  } else {
    versions.set(version, entry.name);
  }
}

if (errors.length) {
  process.stderr.write("Migration filename validation failed (" + errors.length + " error(s)):\n");
  for (const error of errors) process.stderr.write("- " + error + "\n");
  process.exitCode = 1;
} else {
  const ordered = [...versions.entries()].sort(([a], [b]) => Number(a) - Number(b));
  process.stdout.write("Migration filename validation passed: " + sqlFiles.length + " SQL file(s), " + versions.size + " unique version(s).\n");
  for (const [version, name] of ordered) process.stdout.write(" " + version + " " + name + "\n");
}
