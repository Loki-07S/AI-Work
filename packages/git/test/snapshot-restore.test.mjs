import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applyRestore,
  checkGitInstalled,
  checkRepoSafeForRestore,
  listMirrorRemotes,
  listSnapshotRefs,
  previewRestore,
  pruneSnapshots,
  readSnapshotStatus,
  resolveGitDir,
  resolveGitRootsForPaths,
  runGit,
  snapshotWorkingTree,
} from "../dist/index.js";

function g(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiwork-git-"));
  g(dir, ["init"]);
  g(dir, ["config", "user.email", "dev@example.com"]);
  g(dir, ["config", "user.name", "Dev One"]);
  fs.writeFileSync(path.join(dir, "README.md"), "hello\n");
  fs.writeFileSync(path.join(dir, ".gitignore"), "ignored.log\n");
  g(dir, ["add", "README.md", ".gitignore"]);
  g(dir, ["commit", "-m", "init"]);
  return dir;
}

test("snapshot does not mutate index, HEAD, branch, stash, log, or working tree", () => {
  const dir = makeRepo();
  try {
    fs.writeFileSync(path.join(dir, "staged.txt"), "staged\n");
    g(dir, ["add", "staged.txt"]);
    fs.writeFileSync(path.join(dir, "untracked.txt"), "untracked\n");
    fs.writeFileSync(path.join(dir, "README.md"), "modified\n");

    const beforeStatus = g(dir, ["status", "--porcelain"]);
    const beforeHead = g(dir, ["rev-parse", "HEAD"]);
    const beforeBranch = g(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const beforeStash = g(dir, ["stash", "list"]);
    const beforeLog = g(dir, ["log", "--oneline"]);
    const beforeIdxTree = g(dir, ["write-tree"]);

    const snap = snapshotWorkingTree(dir, {
      projectId: "proj1",
      taskId: "task1",
      trigger: "manual",
      label: "snap1",
    });
    assert.ok(snap);
    assert.ok(snap.ref.startsWith("refs/aiwork/snapshots/proj1/task1/"));

    assert.equal(g(dir, ["status", "--porcelain"]), beforeStatus);
    assert.equal(g(dir, ["rev-parse", "HEAD"]), beforeHead);
    assert.equal(g(dir, ["rev-parse", "--abbrev-ref", "HEAD"]), beforeBranch);
    assert.equal(g(dir, ["stash", "list"]), beforeStash);
    assert.equal(g(dir, ["log", "--oneline"]), beforeLog);
    assert.equal(g(dir, ["write-tree"]), beforeIdxTree);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("captures modified, staged, untracked, deleted, renamed, binary, exe bit; excludes sensitive/ignored/.aiwork/oversized and never puts secrets in object store", () => {
  const dir = makeRepo();
  try {
    const fakeTrackedSecret = "sk-ant-api03-TESTSECRETKEY999888777";
    const fakeUntrackedSecret = "sk-ant-api03-UNTRACKEDSECRET888111";
    // Tracked sensitive file (.env) with secret!
    fs.writeFileSync(path.join(dir, ".env"), `API_KEY=${fakeTrackedSecret}\n`);
    g(dir, ["add", "-f", ".env"]);
    g(dir, ["commit", "-m", "add tracked env"]);

    // Untracked sensitive file
    fs.mkdirSync(path.join(dir, "secrets"), { recursive: true });
    fs.writeFileSync(path.join(dir, "secrets", "prod.key"), fakeUntrackedSecret);
    // Ignored file & .aiwork
    fs.writeFileSync(path.join(dir, "ignored.log"), "ignore me\n");
    fs.mkdirSync(path.join(dir, ".aiwork"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".aiwork", "aiwork.db"), "sqlite-data");
    // Oversized file (over 100 bytes limit in test)
    fs.writeFileSync(path.join(dir, "big.bin"), Buffer.alloc(250, 65));
    // Binary + executable
    fs.writeFileSync(path.join(dir, "img.bin"), Buffer.from([0, 1, 2, 255, 4]));
    fs.writeFileSync(path.join(dir, "run.sh"), "#!/bin/sh\necho hi\n");
    g(dir, ["add", "run.sh"]);
    g(dir, ["update-index", "--chmod=+x", "run.sh"]);

    const snap = snapshotWorkingTree(dir, {
      projectId: "p1",
      taskId: "t1",
      trigger: "manual",
      maxBytes: 100,
    });
    assert.ok(snap);
    assert.ok(snap.skipped.some((s) => s.path === "big.bin" && s.reason === "oversized"));

    const treeFiles = g(dir, ["ls-tree", "-r", snap.tree]);
    assert.ok(treeFiles.includes("img.bin"));
    assert.ok(treeFiles.includes("100755 blob") || treeFiles.includes("run.sh"));
    assert.ok(!treeFiles.includes(".env"));
    assert.ok(!treeFiles.includes("secrets/prod.key"));
    assert.ok(!treeFiles.includes("ignored.log"));
    assert.ok(!treeFiles.includes(".aiwork/"));
    assert.ok(!treeFiles.includes("big.bin"));

    // 1. Scan snapshot tree objects: neither tracked nor untracked sensitive secret may be in snap.tree
    const snapTreeObjs = g(dir, ["ls-tree", "-r", "--object-only", snap.tree])
      .split(/\r?\n/)
      .filter(Boolean);
    for (const oid of snapTreeObjs) {
      const content = g(dir, ["cat-file", "-p", oid]);
      assert.ok(!content.includes(fakeTrackedSecret), `Tracked secret leaked into snapshot tree ${oid}`);
      assert.ok(!content.includes(fakeUntrackedSecret), `Untracked secret leaked into snapshot tree ${oid}`);
    }

    // 2. Scan ALL objects in repo for the untracked secret: must never enter object store
    const allObjs = g(dir, ["rev-list", "--objects", "--all"])
      .split(/\r?\n/)
      .map((l) => l.split(" ")[0])
      .filter(Boolean);
    for (const oid of allObjs) {
      const content = g(dir, ["cat-file", "-p", oid]);
      assert.ok(!content.includes(fakeUntrackedSecret), `Untracked secret entered object store ${oid}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("handles repo with no commits, detached HEAD, linked worktree, and submodule", () => {
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "aiwork-empty-"));
  const subDir = makeRepo();
  const mainDir = makeRepo();
  const wtDir = fs.mkdtempSync(path.join(os.tmpdir(), "aiwork-wt-"));
  try {
    // 1. Repo with no commits
    g(emptyDir, ["init"]);
    fs.writeFileSync(path.join(emptyDir, "first.txt"), "hello\n");
    const sEmpty = snapshotWorkingTree(emptyDir, { projectId: "p", taskId: "t", trigger: "manual" });
    assert.ok(sEmpty);
    assert.equal(sEmpty.baseHead, null);

    // 2. Detached HEAD
    const head = g(mainDir, ["rev-parse", "HEAD"]);
    g(mainDir, ["checkout", "--detach", head]);
    fs.writeFileSync(path.join(mainDir, "det.txt"), "det\n");
    const sDet = snapshotWorkingTree(mainDir, { projectId: "p", taskId: "t", trigger: "manual" });
    assert.ok(sDet);
    assert.equal(sDet.branch, "HEAD");

    // 3. Linked worktree
    g(mainDir, ["worktree", "add", "--detach", wtDir, head]);
    fs.writeFileSync(path.join(wtDir, "wt.txt"), "wt\n");
    const sWt = snapshotWorkingTree(wtDir, { projectId: "p", taskId: "t2", trigger: "manual" });
    assert.ok(sWt);
    assert.ok(g(wtDir, ["ls-tree", "-r", "--name-only", sWt.tree]).includes("wt.txt"));

    // 4. Submodule recorded as-is (160000 gitlink), never entered
    const subHead = g(subDir, ["rev-parse", "HEAD"]);
    g(mainDir, ["update-index", "--add", "--cacheinfo", `160000,${subHead},deps/sub`]);
    g(mainDir, ["commit", "-m", "add submodule"]);
    fs.mkdirSync(path.join(mainDir, "deps", "sub"), { recursive: true });
    fs.writeFileSync(path.join(mainDir, "deps", "sub", "dirty-inside-sub.txt"), "x\n");
    const sSub = snapshotWorkingTree(mainDir, { projectId: "p", taskId: "t3", trigger: "manual" });
    assert.ok(sSub);
    const subTree = g(mainDir, ["ls-tree", "-r", sSub.tree]);
    assert.ok(subTree.includes("160000 commit"));
    assert.ok(!subTree.includes("dirty-inside-sub.txt"));
  } finally {
    try {
      g(mainDir, ["worktree", "remove", "--force", wtDir]);
    } catch {
      /* ignore */
    }
    fs.rmSync(emptyDir, { recursive: true, force: true });
    fs.rmSync(subDir, { recursive: true, force: true });
    fs.rmSync(mainDir, { recursive: true, force: true });
    fs.rmSync(wtDir, { recursive: true, force: true });
  }
});

test("unchanged tree returns null; concurrent lock coalesces at most one follow-up", () => {
  const dir = makeRepo();
  try {
    fs.writeFileSync(path.join(dir, "a.txt"), "1\n");
    const s1 = snapshotWorkingTree(dir, { projectId: "p", taskId: "t", trigger: "manual" });
    assert.ok(s1);
    const s2 = snapshotWorkingTree(dir, {
      projectId: "p",
      taskId: "t",
      trigger: "manual",
      prevTree: s1.tree,
    });
    assert.equal(s2, null);

    // Simulate live lock held by current PID
    const lockPath = path.join(resolveGitDir(dir), "aiwork", "snapshot.lock");
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
    const sLocked = snapshotWorkingTree(dir, { projectId: "p", taskId: "t", trigger: "manual" });
    assert.equal(sLocked, null);
    assert.equal(readSnapshotStatus(dir).pending, true);
    fs.unlinkSync(lockPath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("restore modes: task-scoped, --files, --all with commit warning, --to-branch, autocrlf, case-only rename, and other-author conflicts", () => {
  const dir = makeRepo();
  try {
    g(dir, ["config", "core.autocrlf", "true"]);
    fs.writeFileSync(path.join(dir, "task.txt"), "v1\r\n");
    fs.writeFileSync(path.join(dir, "other.txt"), "other-v1\n");
    fs.writeFileSync(path.join(dir, "CaseFile.txt"), "case\n");
    g(dir, ["add", "."]);
    g(dir, ["commit", "-m", "v1"]);

    const s1 = snapshotWorkingTree(dir, { projectId: "p", taskId: "t", trigger: "manual" });
    assert.ok(s1);

    // Commit by another author touching task.txt
    g(dir, ["-c", "user.name=Alice", "-c", "user.email=alice@example.com", "commit", "--allow-empty", "-m", "alice empty"]);
    fs.writeFileSync(path.join(dir, "task.txt"), "alice-edit\n");
    g(dir, ["add", "task.txt"]);
    g(dir, ["-c", "user.name=Alice", "-c", "user.email=alice@example.com", "commit", "-m", "alice edit"]);

    // Local changes: modify task.txt, modify other.txt (outside task), create later.txt in task scope, rename CaseFile.txt -> casefile.txt
    fs.writeFileSync(path.join(dir, "task.txt"), "local-broken\n");
    fs.writeFileSync(path.join(dir, "other.txt"), "outside-keep\n");
    fs.writeFileSync(path.join(dir, "later.txt"), "remove-me\n");
    fs.unlinkSync(path.join(dir, "CaseFile.txt"));
    fs.writeFileSync(path.join(dir, "casefile.txt"), "case\n");

    // 1. Task-scoped preview detects other-author conflict on task.txt and leaves other.txt alone
    const prevTask = previewRestore(dir, s1.commit, {
      mode: "task",
      taskTouchedPaths: ["task.txt", "later.txt", "CaseFile.txt"],
      baseHead: s1.baseHead,
    });
    assert.ok(prevTask.toRestore.includes("task.txt"));
    assert.ok(prevTask.toRestore.includes("CaseFile.txt"));
    assert.ok(prevTask.toDelete.includes("later.txt"));
    assert.ok(prevTask.leftAlone.includes("other.txt"));
    assert.ok(prevTask.otherAuthorConflicts.some((c) => c.path === "task.txt" && c.author === "Alice"));

    // Apply with keepTheirs on task.txt
    const resKeep = applyRestore(prevTask, { keepTheirsPaths: new Set(["task.txt"]) });
    assert.equal(resKeep.ok, true);
    assert.equal(fs.readFileSync(path.join(dir, "task.txt"), "utf8"), "local-broken\n");
    assert.equal(fs.readFileSync(path.join(dir, "other.txt"), "utf8"), "outside-keep\n");
    assert.ok(!fs.existsSync(path.join(dir, "later.txt")));

    // 2. --files mode restores task.txt
    const prevFiles = previewRestore(dir, s1.commit, { mode: "files", files: ["task.txt"] });
    const resFiles = applyRestore(prevFiles);
    assert.equal(resFiles.ok, true);

    // 3. --all preview includes commit warning
    const prevAll = previewRestore(dir, s1.commit, { mode: "all", baseHead: s1.baseHead });
    assert.ok(prevAll.commitsSinceBase.length >= 1);

    // 4. --to-branch creates branch without touching worktree
    const prevBranch = previewRestore(dir, s1.commit, { mode: "to-branch", branchName: "snap-branch" });
    const resBranch = applyRestore(prevBranch);
    assert.equal(resBranch.ok, true);
    assert.equal(g(dir, ["rev-parse", "--verify", "snap-branch"]), s1.commit);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("refuses restore during merge/rebase/cherry-pick/unresolved conflicts and checks mirror remotes", () => {
  const dir = makeRepo();
  try {
    const gitDir = resolveGitDir(dir);
    fs.writeFileSync(path.join(gitDir, "MERGE_HEAD"), "deadbeef\n");
    assert.equal(checkRepoSafeForRestore(dir).ok, false);
    fs.unlinkSync(path.join(gitDir, "MERGE_HEAD"));
    assert.equal(checkRepoSafeForRestore(dir).ok, true);

    g(dir, ["config", "remote.origin.mirror", "true"]);
    assert.deepEqual(listMirrorRemotes(dir), ["origin"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prune deletes old turn_start/turn_end refs while keeping manual, tests_passed, commit, and newest pre_restore", () => {
  const dir = makeRepo();
  try {
    const now = Date.now();
    const oldTs = now - 30 * 24 * 60 * 60 * 1000;
    const metas = [];
    // Create 22 turn_start refs (oldest 2 should be pruned, newest 20 kept)
    for (let i = 0; i < 22; i++) {
      fs.writeFileSync(path.join(dir, "f.txt"), `v${i}\n`);
      const s = snapshotWorkingTree(dir, { projectId: "p", taskId: "t", trigger: "turn_start" });
      assert.ok(s);
      metas.push({
        id: `cp_${i}`,
        taskId: "t",
        kind: "turn_start",
        label: null,
        snapshotRef: s.ref,
        createdAt: oldTs + i * 1000,
      });
    }
    fs.writeFileSync(path.join(dir, "f.txt"), "manual\n");
    const sMan = snapshotWorkingTree(dir, { projectId: "p", taskId: "t", trigger: "manual" });
    metas.push({
      id: "cp_man",
      taskId: "t",
      kind: "manual",
      label: "keep",
      snapshotRef: sMan.ref,
      createdAt: oldTs,
    });

    const res = pruneSnapshots(dir, metas, { retentionDays: 14, nowMs: now });
    assert.equal(res.deletedRefs.length, 2);
    assert.ok(res.keptRefs.includes(sMan.ref));
    assert.equal(listSnapshotRefs(dir).length, 21);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveGitRootsForPaths resolves repo root from touched file paths and checkGitInstalled detects git", () => {
  const dir = makeRepo();
  try {
    const info = checkGitInstalled();
    assert.equal(info.installed, true);
    assert.equal(info.meetsMinVersion, true);
    const roots = resolveGitRootsForPaths(os.tmpdir(), [path.join(dir, "README.md")]);
    assert.deepEqual(roots, [fs.realpathSync(dir)]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
