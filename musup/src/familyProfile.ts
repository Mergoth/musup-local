export type FamilyMemberRole = "child" | "parent";

export type FamilyActivity = {
  name: string;
  club: string;
  group: string;
  days: string;
};

export type FamilyMember = {
  name: string;
  role: FamilyMemberRole;
  age: number | null;
  school: string;
  className: string;
  activities: FamilyActivity[];
};

export type FamilyProfile = {
  members: FamilyMember[];
  notes: string;
};

export const EMPTY_FAMILY_PROFILE: FamilyProfile = {
  members: [],
  notes: "",
};

function cleanStr(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function cleanAge(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const num = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isFinite(num)) return null;
  const int = Math.floor(num);
  return int >= 0 && int <= 120 ? int : null;
}

function normalizeActivity(input: unknown): FamilyActivity | null {
  if (!input || typeof input !== "object") return null;
  const raw = input as Record<string, unknown>;
  const name = cleanStr(raw.name);
  const club = cleanStr(raw.club);
  const group = cleanStr(raw.group);
  const days = cleanStr(raw.days);
  if (!name && !club && !group && !days) return null;
  return { name, club, group, days };
}

function normalizeMember(input: unknown): FamilyMember | null {
  if (!input || typeof input !== "object") return null;
  const raw = input as Record<string, unknown>;
  const name = cleanStr(raw.name);
  if (!name) return null;
  const role: FamilyMemberRole = raw.role === "parent" ? "parent" : "child";
  const age = cleanAge(raw.age);
  const school = cleanStr(raw.school);
  const className = cleanStr(raw.className);
  const activities = Array.isArray(raw.activities)
    ? raw.activities.map(normalizeActivity).filter((a): a is FamilyActivity => Boolean(a))
    : [];
  return { name, role, age, school, className, activities };
}

export function normalizeFamilyProfile(input: unknown): FamilyProfile {
  if (!input || typeof input !== "object") {
    return { members: [], notes: "" };
  }
  const raw = input as Record<string, unknown>;
  const members = Array.isArray(raw.members)
    ? raw.members.map(normalizeMember).filter((m): m is FamilyMember => Boolean(m))
    : [];
  const notes = cleanStr(raw.notes);
  return { members, notes };
}

export function parseFamilyProfileJson(raw: string | undefined): FamilyProfile {
  if (!raw) return { members: [], notes: "" };
  try {
    return normalizeFamilyProfile(JSON.parse(raw));
  } catch {
    return { members: [], notes: "" };
  }
}

export function isFamilyProfileEmpty(profile: FamilyProfile): boolean {
  return profile.members.length === 0 && !profile.notes.trim();
}

export function getFamilyMemberNames(profile: FamilyProfile): string[] {
  return profile.members.map((m) => m.name).filter(Boolean);
}

function formatActivity(activity: FamilyActivity): string {
  const head = [activity.name, activity.club ? `at ${activity.club}` : ""]
    .filter(Boolean)
    .join(" ");
  const details = [
    activity.group ? `group: ${activity.group}` : "",
    activity.days ? `days: ${activity.days}` : "",
  ].filter(Boolean);
  if (!head) return details.join("; ");
  return details.length > 0 ? `${head} (${details.join("; ")})` : head;
}

export function formatFamilyProfileForPrompt(profile: FamilyProfile): string {
  if (isFamilyProfileEmpty(profile)) {
    return "Not described. Assume an ordinary member of each chat (a parent in school chats, a member or parent in club chats), not a teacher, coach, judge or organiser, unless the reader's own messages show otherwise.";
  }

  const lines: string[] = [
    'Family (the reader is a parent; "Me" in the data is the reader):',
  ];

  for (const member of profile.members) {
    const metaParts: string[] = [member.role];
    if (member.age !== null) metaParts.push(`age ${member.age}`);
    const header = `- ${member.name} (${metaParts.join(", ")})`;

    const schoolParts: string[] = [];
    if (member.className) schoolParts.push(`class ${member.className}`);
    if (member.school) schoolParts.push(`at ${member.school}`);
    const schoolStr = schoolParts.length > 0 ? `, ${schoolParts.join(" ")}` : "";

    const formattedActivities = member.activities.map(formatActivity).filter(Boolean);
    const activitiesStr =
      formattedActivities.length > 0 ? `. Activities: ${formattedActivities.join("; ")}` : "";

    lines.push(`${header}${schoolStr}${activitiesStr}.`);
  }

  if (profile.notes.trim()) {
    lines.push(`Household notes: ${profile.notes.trim()}`);
  }

  return lines.join("\n");
}
