import { test } from "node:test";
import assert from "node:assert/strict";
import {
  formatFamilyProfileForPrompt,
  getFamilyMemberNames,
  normalizeFamilyProfile,
} from "./familyProfile.js";

test("normalizeFamilyProfile cleans members, ages, and activities", () => {
  const profile = normalizeFamilyProfile({
    members: [
      {
        name: "  Luka ",
        role: "child",
        age: "9",
        school: " CEIP Los Guindos ",
        className: " 4B ",
        activities: [
          { name: "Taekwondo", club: "Invictus", group: "youngest kids", days: "Tue, Thu 18:00-19:00" },
          { name: "", club: "", group: "", days: "" },
        ],
      },
      { name: "   ", role: "parent" },
    ],
    notes: " Not in AMPA. ",
  });

  assert.equal(profile.members.length, 1);
  assert.equal(profile.members[0]?.name, "Luka");
  assert.equal(profile.members[0]?.age, 9);
  assert.equal(profile.members[0]?.activities.length, 1);
  assert.equal(profile.notes, "Not in AMPA.");
  assert.deepEqual(getFamilyMemberNames(profile), ["Luka"]);

  const formatted = formatFamilyProfileForPrompt(profile);
  assert.match(formatted, /Luka \(child, age 9\), class 4B at CEIP Los Guindos/);
  assert.match(formatted, /Taekwondo at Invictus \(group: youngest kids; days: Tue, Thu 18:00-19:00\)/);
  assert.match(formatted, /Household notes: Not in AMPA\./);
});
