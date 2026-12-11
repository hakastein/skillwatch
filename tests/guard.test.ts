import { test } from "node:test";
import assert from "node:assert/strict";
import { classify, isWrite, readToolCall, type Roots } from "../src/guard.ts";
import { parseVerdict } from "../src/reviewer.ts";

const roots: Roots = {
  skills: ["/home/u/.bb/skills", "/home/u/.bb/skill-sources/agent-tools/plugins/x/skills/ansible-way"],
  publisher: ["/home/u/.agents/skills"],
  home: "/home/u",
};

const claude = (tool_name: string, tool_input: object, cwd = "/home/u/work/repo") =>
  readToolCall("claude", { session_id: "s", cwd, hook_event_name: "PreToolUse", tool_name, tool_input }, "thr_1");

test("bb memory add in a Claude Bash call is a memory write", () => {
  const write = classify(
    claude("Bash", { command: "bb memory add --scope global --name x-y --summary s --details d --reason r" }),
    roots,
  );
  assert.deepEqual(write.memory, { actions: ["add"], ids: [] });
});

test("memory update and forget collect ids, even behind env assignments", () => {
  const write = classify(
    claude("Bash", { command: "BB_PROJECT_ID=p bb memory update mem_ab-1 --expected-version 2 --reason r --summary s && bb memory forget mem_c2 --expected-version 1 --reason r" }),
    roots,
  );
  assert.deepEqual(write.memory, { actions: ["update", "forget"], ids: ["mem_ab-1", "mem_c2"] });
});

test("reading memory and skills is not a write", () => {
  for (const command of [
    "ls ~/.bb/skills/ 2>&1 | head -40",
    "cat ~/.bb/skills/git/SKILL.md 2>/dev/null >&2",
    "grep -rn foo ~/.bb/skills > /tmp/out.txt",
    "bb memory search deploy --scope all --json",
    "cat ~/.bb/skills/git/SKILL.md",
    "grep -rn foo /home/u/.bb/skills",
    "bb skill show git",
  ])
    assert.equal(isWrite(classify(claude("Bash", { command }), roots)), false, command);
});

test("Claude Edit and Write under a skill root, including a symlinked skill's real dir", () => {
  assert.deepEqual(
    classify(claude("Edit", { file_path: "/home/u/.bb/skills/git/SKILL.md", old_string: "a", new_string: "b" }), roots).skillPaths,
    ["/home/u/.bb/skills/git/SKILL.md"],
  );
  assert.deepEqual(
    classify(claude("Write", { file_path: "/home/u/.bb/skill-sources/agent-tools/plugins/x/skills/ansible-way/SKILL.md", content: "x" }), roots).skillPaths,
    ["/home/u/.bb/skill-sources/agent-tools/plugins/x/skills/ansible-way/SKILL.md"],
  );
  assert.equal(isWrite(classify(claude("Write", { file_path: "/home/u/work/repo/a.ts", content: "x" }), roots)), false);
});

test("relative paths resolve against cwd", () => {
  const write = classify(claude("Edit", { file_path: "git/SKILL.md", old_string: "a", new_string: "b" }, "/home/u/.bb/skills"), roots);
  assert.deepEqual(write.skillPaths, ["/home/u/.bb/skills/git/SKILL.md"]);
});

test("shell writes into skills with ~ and $HOME", () => {
  for (const command of [
    "cat > ~/.bb/skills/git/SKILL.md <<'EOF'\nx\nEOF",
    "sed -i 's/a/b/' $HOME/.bb/skills/git/SKILL.md",
    "echo x >> ~/.bb/skills/git/SKILL.md 2>&1",
    "python3 - <<'EOF'\nopen('/home/u/.bb/skills/git/SKILL.md','w').write('x')\nEOF",
  ])
    assert.deepEqual(classify(claude("Bash", { command }), roots).skillPaths, ["/home/u/.bb/skills/git/SKILL.md"], command);
});

test("publisher skills are reported separately", () => {
  const write = classify(claude("Write", { file_path: "/home/u/.agents/skills/navigating-code/SKILL.md", content: "x" }), roots);
  assert.deepEqual(write.publisherPaths, ["/home/u/.agents/skills/navigating-code/SKILL.md"]);
  assert.deepEqual(write.skillPaths, []);
});

test("Codex apply_patch paths", () => {
  const call = readToolCall(
    "codex",
    {
      session_id: "s",
      cwd: "/home/u/.bb/skills",
      tool_name: "apply_patch",
      tool_input: { command: "*** Begin Patch\n*** Update File: git/SKILL.md\n@@\n-a\n+b\n*** Add File: /home/u/.bb/skills/new/SKILL.md\n+x\n*** End Patch" },
    },
    null,
  );
  assert.deepEqual(classify(call, roots).skillPaths, ["/home/u/.bb/skills/git/SKILL.md", "/home/u/.bb/skills/new/SKILL.md"]);
});

test("Antigravity run_command and write_file", () => {
  const run = readToolCall(
    "agy",
    { conversationId: "c", cwd: "/w", toolCall: { name: "run_command", args: { CommandLine: "bb memory add 'test note'", WaitMsBeforeAsync: 5000 } } },
    "thr_2",
  );
  assert.equal(classify(run, roots).memory?.actions[0], "add");
  const write = readToolCall(
    "agy",
    { conversationId: "c", cwd: "/w", toolCall: { name: "write_file", args: { Content: "x", Overwrite: true, Path: "/home/u/.bb/skills/git/SKILL.md" } } },
    "thr_2",
  );
  assert.deepEqual(classify(write, roots).skillPaths, ["/home/u/.bb/skills/git/SKILL.md"]);
});

test("parseVerdict takes the last verdict object from the reviewer's answer", () => {
  const text = 'Thinking {"x":1}\n```json\n{"verdict":"reject","what":"Added a rule","where":"memory › global › x","note":"n {quoted}","rule":"Chronicle"}\n```';
  const verdict = parseVerdict(text);
  assert.equal(verdict.verdict, "reject");
  assert.equal(verdict.rule, "Chronicle");
  assert.equal(verdict.note, "n {quoted}");
});
