import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";

const scenario = process.env.BENCH_SCENARIO ?? "";
const repeat = process.env.BENCH_REPEAT ?? "";
const outDir = "bench-results";
const id = `${scenario}-${repeat}`;

const commands = [
  { name: "build", args: ["exec", "vp", "run", "--filter", "{packages/*}", "build"] },
  { name: "bundle", args: ["exec", "vp", "run", "bundle"] },
];

const run = (args: ReadonlyArray<string>) =>
  new Promise<{ code: number; output: string; seconds: number }>((resolve, reject) => {
    const start = performance.now();
    const child = spawn("pnpm", args, { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const collect = (chunk: Buffer) => {
      output += chunk.toString();
      process.stdout.write(chunk);
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.on("error", reject);
    child.on("close", (code) =>
      resolve({ code: code ?? 1, output, seconds: (performance.now() - start) / 1000 }),
    );
  });

const plain = (text: string) => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");

const parse = (output: string) => {
  const text = plain(output);
  const summary = text.match(
    /vp run: (\d+)\/(\d+) cache hit \((\d+)%(?:, (\d+) remote)?\)[^\n]*?(?:([\d.]+)s saved)?\.?\s*$/m,
  );
  const lines = text.split("\n");
  return {
    summaryLine: summary?.[0]?.trim() ?? null,
    hits: summary ? Number(summary[1]) : null,
    total: summary ? Number(summary[2]) : null,
    remoteHits: summary ? Number(summary[4] ?? 0) : null,
    savedSeconds: summary?.[5] ? Number(summary[5]) : null,
    missLines: lines.filter((line) => line.includes("cache miss")).map((line) => line.trim()),
    hitLines: lines.filter((line) => line.includes("cache hit,")).length,
  };
};

mkdirSync(outDir, { recursive: true });
const results: Array<Record<string, unknown>> = [];
let failed = false;

for (const command of commands) {
  const result = await run(command.args);
  const details = await run(["exec", "vp", "run", "--last-details"]);
  writeFileSync(`${outDir}/${id}-${command.name}.log`, plain(result.output));
  writeFileSync(`${outDir}/${id}-${command.name}-last-details.log`, plain(details.output));
  const parsed = parse(result.output);
  const detailsParsed = parse(details.output);
  results.push({
    command: command.name,
    exitCode: result.code,
    seconds: Number(result.seconds.toFixed(2)),
    ...parsed,
    summaryLine: parsed.summaryLine ?? detailsParsed.summaryLine,
    hits: parsed.hits ?? detailsParsed.hits,
    total: parsed.total ?? detailsParsed.total,
    remoteHits: parsed.remoteHits ?? detailsParsed.remoteHits,
    savedSeconds: parsed.savedSeconds ?? detailsParsed.savedSeconds,
  });
  if (result.code !== 0) {
    failed = true;
    break;
  }
}

const record = {
  scenario,
  repeat: Number(repeat),
  remoteCacheMode: process.env.VP_REMOTE_CACHE,
  runId: process.env.GITHUB_RUN_ID,
  runAttempt: process.env.GITHUB_RUN_ATTEMPT,
  job: process.env.GITHUB_JOB,
  results,
};
writeFileSync(`${outDir}/${id}.json`, `${JSON.stringify(record, null, 2)}\n`);

const summaryFile = process.env.GITHUB_STEP_SUMMARY;
if (summaryFile) {
  const rows = results
    .map(
      (r) =>
        `| ${r.command} | ${r.seconds} | ${r.hits}/${r.total} (${r.remoteHits} remote) | ${r.summaryLine ?? ""} |`,
    )
    .join("\n");
  appendFileSync(
    summaryFile,
    `### ${id}\n\n| command | seconds | hits | summary |\n| --- | --- | --- | --- |\n${rows}\n\n\`\`\`json\n${JSON.stringify(record, null, 2)}\n\`\`\`\n`,
  );
}

if (failed) process.exitCode = 1;
