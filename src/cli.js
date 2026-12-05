#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { validateRelease } from "./validator.js";

const usage = "用法: node src/cli.js <input.json>\n输入包含 nodes、targetVersions、compatibilityMatrix、nonRollbackable、batchSize";

const file = process.argv[2];
if (!file) {
  console.error(usage);
  process.exit(2);
}

try {
  const input = JSON.parse(await readFile(file, "utf8"));
  const report = validateRelease(input);
  console.log(JSON.stringify(report, null, 2));
  if (report.dangerousCombos.length > 0 || report.blockedNodes.length > 0) {
    process.exitCode = 1;
  }
} catch (err) {
  console.error(`验证失败: ${err.message}`);
  process.exit(2);
}
