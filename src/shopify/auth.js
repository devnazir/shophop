// Runs `shopify store auth` for one store and tracks it as a job, for the Shop Manager and the in-chat picker.
// The CLI opens Shopify's own approval page in the user's browser; the user approves there, and the CLI keeps the
// token. shophop never sees the token.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { invalidateSessions } from "../core/shops.js";
import { shopifyCommand } from "./env.js";

const jobs = new Map(); // id -> job
const JOB_TIMEOUT_MS = 10 * 60_000;
const KEEP_FINISHED_MS = 60 * 60_000;

/**
 * Start a sign-in. `onDone(job)` runs once, after the CLI exits (code 0 = approved), before listeners hear "done".
 * Returns the job: { id, store, scopes, purpose, lines, done, code, approvalUrl, listeners, kill() }.
 */
export function startAuth(store, scopes, { purpose = "connect", onDone } = {}) {
  const id = randomBytes(6).toString("hex");
  const job = { id, store, scopes, purpose, lines: [], done: false, code: null, approvalUrl: null, startedAt: Date.now(), listeners: new Set() };
  jobs.set(id, job);
  const push = (type, data) => {
    const evt = { type, data };
    if (type === "line") job.lines.push(data);
    for (const fn of job.listeners) fn(evt);
  };
  const [file, args] = shopifyCommand(["store", "auth", "-s", store, "--scopes", scopes.join(","), "--no-color"]);
  const child = spawn(file, args, {
    env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let pressedEnter = false;
  const onData = (buf) => {
    for (const raw of buf.toString().split(/\r?\n/)) {
      const line = raw.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").trimEnd();
      if (!line.trim()) continue;
      // The approval page the CLI opens, in case the browser didn't open by itself.
      job.approvalUrl ||= line.match(/https:\/\/[^\s"'<>]+/)?.[0] ?? null;
      push("line", line);
      // If the CLI waits for a key press before opening the browser, press it for the user.
      if (!pressedEnter && /press (any key|enter)/i.test(line)) {
        pressedEnter = true;
        child.stdin.write("\n");
      }
    }
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  child.on("error", (e) => push("line", `Failed to start Shopify CLI: ${e.message}`));
  child.on("close", async (code) => {
    invalidateSessions();
    job.code = code;
    try { await onDone?.(job); } catch (e) { job.error = e.message; push("line", `shophop: ${e.message}`); }
    job.done = true;
    job.finishedAt = Date.now();
    push("done", { code });
    setTimeout(() => jobs.delete(id), KEEP_FINISHED_MS).unref();
  });
  job.kill = () => child.kill();
  setTimeout(() => { if (!job.done) child.kill(); }, JOB_TIMEOUT_MS).unref();
  return job;
}

export const getAuthJob = (id) => jobs.get(id);

/** The running sign-in for a store, if any, so a second click doesn't open a second approval page. */
export const runningAuthFor = (store) => [...jobs.values()].find((j) => j.store === store && !j.done);

/** Resolves once the job has printed its approval link, finished, or `ms` passed. */
export function waitForApprovalUrl(job, ms = 8_000) {
  if (job.done || job.approvalUrl) return Promise.resolve();
  return new Promise((resolve) => {
    const listener = () => { if (job.done || job.approvalUrl) finish(); };
    const timer = setTimeout(() => finish(), ms);
    function finish() { clearTimeout(timer); job.listeners.delete(listener); resolve(); }
    job.listeners.add(listener);
  });
}

/** A job as tools report it (no listeners or process handles). */
export function jobView(job) {
  return {
    jobId: job.id,
    store: job.store,
    purpose: job.purpose,
    scopes: job.scopes,
    state: !job.done ? "waiting_for_approval" : job.code === 0 && !job.error ? "approved" : "failed",
    ...(job.approvalUrl && { approvalUrl: job.approvalUrl }),
    ...(job.done && job.code !== 0 && { cliOutput: job.lines.slice(-8) }),
    ...(job.error && { error: job.error }),
  };
}
