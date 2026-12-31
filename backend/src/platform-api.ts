const USER_AGENT = 'ChaoticTrials/DumpViewer';

// ── CurseForge ────────────────────────────────────────────────

interface CfFileEntry {
  project: number;
  file: number;
  name: string;
  versions: string[];
}

export interface CfModEntry {
  projectID: number;
  fileID: number;
  required: true;
}

export async function lookupCurseForgeFile(cfId: number, mcVersion: string, modVersion: string, signal: AbortSignal): Promise<CfModEntry> {
  const res = await fetch(`https://curse.moddingx.org/project/${cfId}/files`, {
    headers: { 'User-Agent': USER_AGENT },
    signal,
  });
  if (!res.ok) throw new Error(`CurseForge answered with HTTP ${res.status}`);
  const entries = (await res.json()) as CfFileEntry[];
  const match = entries.find((e) => e.versions.includes(mcVersion) && e.name.includes(modVersion));
  if (!match) throw new Error(`No CurseForge file for version ${modVersion} on Minecraft ${mcVersion}`);
  return { projectID: cfId, fileID: match.file, required: true };
}

// ── Modrinth ──────────────────────────────────────────────────

interface MrVersionFile {
  url: string;
  filename: string;
  primary: boolean;
  hashes: { sha1: string; sha512: string };
  size: number;
}

interface MrVersionEntry {
  version_number: string;
  files: MrVersionFile[];
}

export interface MrModEntry {
  path: string;
  hashes: { sha1: string; sha512: string };
  env: { client: 'required'; server: 'required' };
  downloads: string[];
  fileSize: number;
}

export async function lookupModrinthVersion(
  mrId: string,
  mcVersion: string,
  modVersion: string,
  loaderName: string | null,
  signal: AbortSignal,
): Promise<MrModEntry> {
  const loaderParam = loaderName ? `&loaders=["${loaderName}"]` : '';
  const res = await fetch(`https://api.modrinth.com/v2/project/${mrId}/version?game_versions=["${mcVersion}"]${loaderParam}`, {
    headers: { 'User-Agent': USER_AGENT },
    signal,
  });
  if (!res.ok) throw new Error(`Modrinth answered with HTTP ${res.status}`);
  const entries = (await res.json()) as MrVersionEntry[];
  const match = entries.find((e) => e.version_number === modVersion || e.version_number.endsWith('-' + modVersion));
  const file = match?.files.find((f) => f.primary) ?? match?.files[0];
  if (!file) throw new Error(`No Modrinth file for version ${modVersion} on Minecraft ${mcVersion}`);
  return {
    path: `mods/${file.filename}`,
    hashes: { sha1: file.hashes.sha1, sha512: file.hashes.sha512 },
    env: { client: 'required', server: 'required' },
    downloads: [file.url],
    fileSize: file.size,
  };
}
