import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync } from "child_process";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "musup-test-"));
const { getPromptTemplate } = await import("./promptTemplates.js");

test("an unedited pre-media default prompt is upgraded to the new default", () => {
  const previous = JSON.parse(execFileSync("git", ["show", "8f32a0f:musup/prompts/summary.json"], { encoding: "utf8" }));
  const dir = path.join(process.env.DATA_DIR!, "prompts");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "summary.json"), JSON.stringify({ ...previous, version: 3 }));

  const template = getPromptTemplate();
  assert.equal(template.version, 4);
  assert.match(template.sections.instructions, /About the reader/);
});

test("an unedited Discussed/Conclusions default prompt is upgraded to the current default", () => {
  const previous = JSON.parse(execFileSync("git", ["show", "176945b:musup/prompts/summary.json"], { encoding: "utf8" }));
  const dir = path.join(process.env.DATA_DIR!, "prompts");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "summary.json"), JSON.stringify({ ...previous, version: 7 }));

  const template = getPromptTemplate();
  assert.equal(template.version, 8);
  assert.match(template.sections.instructions, /About the reader/);
});

test("an unedited WhatsApp-only reader default prompt upgrades to the current default", () => {
  const previous = JSON.parse(execFileSync("git", ["show", "243cfc6:musup/prompts/summary.json"], { encoding: "utf8" }));
  const dir = path.join(process.env.DATA_DIR!, "prompts");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "summary.json"), JSON.stringify({ ...previous, version: 8 }));

  const template = getPromptTemplate();
  assert.equal(template.version, 9);
  assert.match(template.sections.instructions, /About the reader/);
});

test("a saved custom prompt contradicting the JSON contract is upgraded", () => {
  const dir = path.join(process.env.DATA_DIR!, "prompts");
  fs.mkdirSync(dir, { recursive: true });
  const contradicting = {
    version: 4,
    sections: {
      instructions: "You turn chats into a list.",
      outputFormat:
        "Apart from requests - output the list of topics discussed, but only if they can be of interest to reader.",
      perChatTemplate: "For each chat...",
      transcriptIntro: "Structured conversation data follows:",
    },
  };
  fs.writeFileSync(path.join(dir, "summary.json"), JSON.stringify(contradicting));

  const template = getPromptTemplate();
  assert.equal(template.version, 5);
  assert.doesNotMatch(template.sections.outputFormat, /output the list of topics discussed/i);
  assert.match(template.sections.instructions, /About the reader/);
});

test("a non-contradicting edited prompt is left alone", () => {
  const dir = path.join(process.env.DATA_DIR!, "prompts");
  const edited = { version: 9, sections: { instructions: "mine", outputFormat: "", perChatTemplate: "", transcriptIntro: "" } };
  fs.writeFileSync(path.join(dir, "summary.json"), JSON.stringify(edited));

  assert.equal(getPromptTemplate().sections.instructions, "mine");
});
