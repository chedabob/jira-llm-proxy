import { Refusal } from "./errors.ts";
import type { JiraClient, Json } from "./jira.ts";
import type { Space } from "./space.ts";

export interface Release {
  id: string;
  name: string;
  released: boolean;
  archived: boolean;
  date: string | null;
}

/** The Space's releases, unreleased first, then newest first. Always read fresh, since people add them at any time. */
export async function allReleases(jira: JiraClient, space: Space): Promise<Release[]> {
  return (await jira.versions(space.id))
    .filter((v) => String(v["projectId"]) === space.id && /^[0-9]+$/.test(String(v["id"])))
    .map((v) => ({
      id: String(v["id"]), name: String(v["name"]), released: v["released"] === true, archived: v["archived"] === true,
      date: typeof v["releaseDate"] === "string" ? v["releaseDate"] : null,
    }))
    .sort((a, b) => Number(a.released) - Number(b.released) || (b.date ?? "").localeCompare(a.date ?? ""));
}

const MAX_RELEASED = 20;

/** Every unreleased one, and the latest released ones. A long history would drown the rest. */
export function showReleases(all: Release[]): Json {
  const current = all.filter((r) => !r.archived);
  const released = current.filter((r) => r.released);
  const older = released.length - MAX_RELEASED;
  return {
    releases: [...current.filter((r) => !r.released), ...released.slice(0, MAX_RELEASED)].map(({ name, released, date }) => ({ name, released, release_date: date })),
    ...(older > 0 && { older_releases_not_shown: older }),
  };
}

export function findRelease(all: Release[], name: string): Release {
  const match = all.find((r) => r.name === name) ?? all.find((r) => r.name.toLowerCase() === name.toLowerCase());
  if (match) return match;
  const names = all.filter((r) => !r.archived).slice(0, 50).map((r) => r.name).join(", ") || "none";
  throw new Refusal(`unknown release: ${name}. This Space has: ${names}. Releases can only be created by a person, in Jira.`, "unknown release");
}
