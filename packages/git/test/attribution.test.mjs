import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { computeWorkingTreeAttribution, snapshotWorkingTree } from "../dist/index.js";

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  }).trim();
}

function sha256File(p) {
  return createHash("sha256").update(fs.readFileSync(p)).digest("hex");
}

function snapshotGitInternalsAndWorktree(repo) {
  const indexFile = path.join(repo, ".git", "index");
  const indexHash = fs.existsSync(indexFile) ? sha256File(indexFile) : null;
  const head = git(repo, ["rev-parse", "HEAD"]);
  const refs = git(repo, ["for-each-ref", "--format=%(refname) %(objectname)"]);
  const stash = git(repo, ["stash", "list"]);
  const lockExists = fs.existsSync(path.join(repo, ".git", "index.lock"));

  const objectsDir = path.join(repo, ".git", "objects");
  const objects = [];
  if (fs.existsSync(objectsDir)) {
    for (const entry of fs.readdirSync(objectsDir)) {
      if (entry === "info" || entry === "pack") continue;
      const sub = path.join(objectsDir, entry);
      if (fs.statSync(sub).isDirectory()) {
        for (const obj of fs.readdirSync(sub)) {
          objects.push(`${entry}/${obj}`);
        }
      }
    }
  }
  objects.sort();

  const worktreeHashes = {};
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === ".git" || e.name === ".aiwork") continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else worktreeHashes[path.relative(repo, full).replace(/\\/g, "/")] = sha256File(full);
    }
  };
  walk(repo);

  return { indexHash, head, refs, stash, lockExists, objects, worktreeHashes };
}

function initRepo(extraConfig = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiwork-attr-"));
  git(dir, ["init"]);
  git(dir, ["config", "user.email", "dev@example.com"]);
  git(dir, ["config", "user.name", "Dev"]);
  for (const [k, v] of extraConfig) {
    git(dir, ["config", k, v]);
  }
  const initialLines = Array.from({ length: 15 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
  fs.writeFileSync(path.join(dir, "app.txt"), initialLines);
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "initial"]);
  return dir;
}

function makeSnapRecord(id, taskId, runId, kind, snapRes, createdAt, eventSeq) {
  return {
    id,
    taskId,
    agentRunId: runId,
    kind,
    gitCommit: snapRes.commit,
    snapshotRef: snapRes.ref,
    treeHash: snapRes.tree,
    eventSeq,
    createdAt,
  };
}

test("Phase 1 attribution: two tasks different regions, interleaved entangled hunk, outside_agent, and read-only proof", () => {
  const repo = initRepo();
  try {
    const tA = "task_A_000001";
    const tB = "task_B_000002";
    const rA = "run_A";
    const rB = "run_B";

    // Turn 1 (Task A): edits line 2 and line 8
    const sA0 = snapshotWorkingTree(repo, { projectId: "p1", taskId: tA, runId: rA, trigger: "turn_start" });
    let lines = fs.readFileSync(path.join(repo, "app.txt"), "utf8").split("\n");
    lines[1] = "line 2 edited by A";
    lines[7] = "line 8 edited by A";
    fs.writeFileSync(path.join(repo, "app.txt"), lines.join("\n"));
    const sA1 = snapshotWorkingTree(repo, { projectId: "p1", taskId: tA, runId: rA, trigger: "turn_end" });

    // Manual edit between turns at line 14
    lines = fs.readFileSync(path.join(repo, "app.txt"), "utf8").split("\n");
    lines[13] = "line 14 manual outside edit";
    fs.writeFileSync(path.join(repo, "app.txt"), lines.join("\n"));

    // Turn 2 (Task B): edits line 9 (adjacent to A's line 8 -> entangled!) and line 11
    const sB0 = snapshotWorkingTree(repo, { projectId: "p1", taskId: tB, runId: rB, trigger: "turn_start" });
    lines = fs.readFileSync(path.join(repo, "app.txt"), "utf8").split("\n");
    lines[8] = "line 9 edited by B";
    lines[10] = "line 11 edited by B";
    fs.writeFileSync(path.join(repo, "app.txt"), lines.join("\n"));
    const sB1 = snapshotWorkingTree(repo, { projectId: "p1", taskId: tB, runId: rB, trigger: "turn_end" });

    const now = Date.now() - 60_000;
    const snapshots = [
      makeSnapRecord("cp1", tA, rA, "turn_start", sA0, now + 1000, 1),
      makeSnapRecord("cp2", tA, rA, "turn_end", sA1, now + 2000, 2),
      makeSnapRecord("cp3", tB, rB, "turn_start", sB0, now + 3000, 3),
      makeSnapRecord("cp4", tB, rB, "turn_end", sB1, now + 4000, 4),
    ];
    const events = [
      { id: "e1", taskId: tA, agentRunId: rA, type: "USER_PROMPT", ts: now + 900, payloadJson: "{}" },
      { id: "e2", taskId: tA, agentRunId: rA, type: "TASK_COMPLETED", ts: now + 1900, payloadJson: "{}" },
      { id: "e3", taskId: tB, agentRunId: rB, type: "USER_PROMPT", ts: now + 2900, payloadJson: "{}" },
      { id: "e4", taskId: tB, agentRunId: rB, type: "TASK_COMPLETED", ts: now + 3900, payloadJson: "{}" },
    ];

    const before = snapshotGitInternalsAndWorktree(repo);
    const res = computeWorkingTreeAttribution({ repoRoot: repo, snapshots, events });
    computeWorkingTreeAttribution({ repoRoot: repo, snapshots, events });
    computeWorkingTreeAttribution({ repoRoot: repo, snapshots, events });
    const after = snapshotGitInternalsAndWorktree(repo);

    // Hard rule: zero Git or working-tree mutations across repeated runs
    assert.deepEqual(after, before);
    assert.equal(after.indexHash, before.indexHash);
    assert.equal(after.lockExists, false);

    assert.equal(res.byTask[tA].addedLines, 2);
    assert.equal(res.byTask[tB].addedLines, 2);
    assert.equal(res.outsideAgent.addedLines, 1);

    // Lines 8 (A) and 9 (B) are adjacent in the same contiguous hunk -> entangled
    assert.ok(res.byTask[tA].entangledWith.includes(tB));
    assert.ok(res.byTask[tB].entangledWith.includes(tA));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("Phase 1 attribution: Task B modifies and deletes lines created by Task A -> separated owner & dependsOn", () => {
  const repo = initRepo();
  try {
    const tA = "task_A_dep";
    const tB = "task_B_dep";

    // Task A inserts 2 lines at top
    const sA0 = snapshotWorkingTree(repo, { projectId: "p1", taskId: tA, trigger: "turn_start" });
    let lines = fs.readFileSync(path.join(repo, "app.txt"), "utf8").split("\n");
    lines.unshift("created by A line 1", "created by A line 2");
    fs.writeFileSync(path.join(repo, "app.txt"), lines.join("\n"));
    const sA1 = snapshotWorkingTree(repo, { projectId: "p1", taskId: tA, trigger: "turn_end" });

    // Task B modifies A's line 1 and deletes A's line 2
    const sB0 = snapshotWorkingTree(repo, { projectId: "p1", taskId: tB, trigger: "turn_start" });
    lines = fs.readFileSync(path.join(repo, "app.txt"), "utf8").split("\n");
    lines[0] = "modified by B (was A line 1)";
    lines.splice(1, 1);
    fs.writeFileSync(path.join(repo, "app.txt"), lines.join("\n"));
    const sB1 = snapshotWorkingTree(repo, { projectId: "p1", taskId: tB, trigger: "turn_end" });

    const now = Date.now() - 60_000;
    const snapshots = [
      makeSnapRecord("cp1", tA, "r1", "turn_start", sA0, now + 1000, 1),
      makeSnapRecord("cp2", tA, "r1", "turn_end", sA1, now + 2000, 2),
      makeSnapRecord("cp3", tB, "r2", "turn_start", sB0, now + 3000, 3),
      makeSnapRecord("cp4", tB, "r2", "turn_end", sB1, now + 4000, 4),
    ];
    const events = [
      { id: "e1", taskId: tA, agentRunId: "r1", type: "USER_PROMPT", ts: now + 900, payloadJson: "{}" },
      { id: "e2", taskId: tA, agentRunId: "r1", type: "TASK_COMPLETED", ts: now + 1900, payloadJson: "{}" },
      { id: "e3", taskId: tB, agentRunId: "r2", type: "USER_PROMPT", ts: now + 2900, payloadJson: "{}" },
      { id: "e4", taskId: tB, agentRunId: "r2", type: "TASK_COMPLETED", ts: now + 3900, payloadJson: "{}" },
    ];

    const res = computeWorkingTreeAttribution({ repoRoot: repo, snapshots, events });
    assert.ok(res.byTask[tB]);
    assert.ok(res.byTask[tB].dependsOn.includes(tA));
    assert.equal(res.byTask[tB].addedLines, 1);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("Phase 1 attribution: late turn_start corroborated by FILE_EDIT, and overlapping turns stay ambiguous", () => {
  const repo = initRepo();
  try {
    const tA = "task_A_late";
    const tB = "task_B_overlap";

    // Agent A edits line 2 BEFORE turn_start snapshot finishes!
    let lines = fs.readFileSync(path.join(repo, "app.txt"), "utf8").split("\n");
    lines[1] = "line 2 edited before late turn_start";
    fs.writeFileSync(path.join(repo, "app.txt"), lines.join("\n"));
    const sALateStart = snapshotWorkingTree(repo, { projectId: "p1", taskId: tA, trigger: "turn_start" });
    const sAEnd = snapshotWorkingTree(repo, { projectId: "p1", taskId: tA, trigger: "turn_end" });

    // Overlapping turns of A and B without FILE_EDIT on line 10 -> ambiguous
    const sOverlapStart = snapshotWorkingTree(repo, { projectId: "p1", taskId: tB, trigger: "turn_start" });
    lines = fs.readFileSync(path.join(repo, "app.txt"), "utf8").split("\n");
    lines[9] = "line 10 edited during overlap";
    fs.writeFileSync(path.join(repo, "app.txt"), lines.join("\n"));
    const sOverlapEnd = snapshotWorkingTree(repo, { projectId: "p1", taskId: tB, trigger: "turn_end" });

    const now = Date.now() - 60_000;
    const snapshots = [
      makeSnapRecord("cp1", tA, "r1", "turn_start", sALateStart, now + 1500, 1),
      makeSnapRecord("cp2", tA, "r1", "turn_end", sAEnd, now + 2000, 2),
      makeSnapRecord("cp3", tB, "r2", "turn_start", sOverlapStart, now + 3000, 3),
      makeSnapRecord("cp4", tB, "r2", "turn_end", sOverlapEnd, now + 4000, 4),
    ];
    const events = [
      { id: "e1", taskId: tA, agentRunId: "r1", type: "USER_PROMPT", ts: now + 1000, payloadJson: "{}" },
      {
        id: "e2",
        taskId: tA,
        agentRunId: "r1",
        type: "FILE_EDIT",
        ts: now + 1200,
        payloadJson: JSON.stringify({
          path: "app.txt",
          edits: [{ old: "line 2", new: "line 2 edited before late turn_start" }],
        }),
      },
      { id: "e3", taskId: tA, agentRunId: "r1", type: "TASK_COMPLETED", ts: now + 3500, payloadJson: "{}" },
      { id: "e4", taskId: tB, agentRunId: "r2", type: "USER_PROMPT", ts: now + 2900, payloadJson: "{}" },
      { id: "e5", taskId: tB, agentRunId: "r2", type: "TASK_COMPLETED", ts: now + 3900, payloadJson: "{}" },
    ];

    const res = computeWorkingTreeAttribution({ repoRoot: repo, snapshots, events });
    assert.equal(res.byTask[tA].addedLines, 1);
    assert.equal(res.ambiguous.addedLines, 1);
    const hunkLine2 = res.files[0].hunks.find((h) => h.newStart === 2)?.lines.find((l) => l.kind === "add");
    assert.equal(hunkLine2?.confidence, "exact");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("Phase 1 attribution: repeated identical lines & missing snapshots preserve ambiguity, autocrlf=true has no phantom diffs", () => {
  const repo = initRepo([["core.autocrlf", "true"]]);
  try {
    const tA = "task_A_rep";
    const tB = "task_B_rep";
    fs.writeFileSync(path.join(repo, "rep.txt"), "dup\na\nb\n");
    git(repo, ["add", "rep.txt"]);
    git(repo, ["commit", "-m", "add rep"]);

    // Task A inserts a second "dup" at top
    const sA0 = snapshotWorkingTree(repo, { projectId: "p1", taskId: tA, trigger: "turn_start" });
    fs.writeFileSync(path.join(repo, "rep.txt"), "dup\ndup\na\nb\n");
    const sA1 = snapshotWorkingTree(repo, { projectId: "p1", taskId: tA, trigger: "turn_end" });

    // Task B deletes both "dup" lines at top and inserts "dup" at bottom
    // -> repeated identical line movement has >1 candidate origin, so ambiguity is preserved
    const sB0 = snapshotWorkingTree(repo, { projectId: "p1", taskId: tB, trigger: "turn_start" });
    fs.writeFileSync(path.join(repo, "rep.txt"), "a\nb\ndup\n");
    const sB1 = snapshotWorkingTree(repo, { projectId: "p1", taskId: tB, trigger: "turn_end" });

    const now = Date.now() - 60_000;
    const snapshots = [
      makeSnapRecord("cp1", tA, "r1", "turn_start", sA0, now + 1000, 1),
      makeSnapRecord("cp2", tA, "r1", "turn_end", sA1, now + 2000, 2),
      makeSnapRecord("cp3", tB, "r2", "turn_start", sB0, now + 3000, 3),
      makeSnapRecord("cp4", tB, "r2", "turn_end", sB1, now + 4000, 4),
    ];
    const events = [
      { id: "e1", taskId: tA, agentRunId: "r1", type: "USER_PROMPT", ts: now + 900, payloadJson: "{}" },
      { id: "e2", taskId: tA, agentRunId: "r1", type: "TASK_COMPLETED", ts: now + 1900, payloadJson: "{}" },
      { id: "e3", taskId: tB, agentRunId: "r2", type: "USER_PROMPT", ts: now + 2900, payloadJson: "{}" },
      { id: "e4", taskId: tB, agentRunId: "r2", type: "TASK_COMPLETED", ts: now + 3900, payloadJson: "{}" },
    ];

    const res = computeWorkingTreeAttribution({ repoRoot: repo, snapshots, events });
    // Repeated identical lines moved/re-inserted across tasks must preserve ambiguity
    assert.ok(res.ambiguous.addedLines >= 1);
    // app.txt was untouched -> no phantom CRLF diff
    assert.equal(res.files.some((f) => f.path === "app.txt"), false);

    // Missing snapshots fallback: 2 tasks with FILE_EDITs on rep.txt and no snapshots -> ambiguous
    const resNoSnaps = computeWorkingTreeAttribution({
      repoRoot: repo,
      snapshots: [],
      events: [
        ...events,
        { id: "e5", taskId: tA, agentRunId: "r1", type: "FILE_EDIT", ts: 1500, payloadJson: JSON.stringify({ path: "rep.txt", edits: [{ old: "a", new: "b" }] }) },
        { id: "e6", taskId: tB, agentRunId: "r2", type: "FILE_EDIT", ts: 3500, payloadJson: JSON.stringify({ path: "rep.txt", edits: [{ old: "b", new: "c" }] }) },
      ],
    });
    assert.ok(resNoSnaps.ambiguous.files.includes("rep.txt"));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
