import { hash } from './files.js';
import { open } from 'node:fs/promises';
import { extname, isAbsolute } from 'node:path';

export interface SavedNote {
  channel: number;
  tick: number;
  durationTicks: number;
  key: number;
  velocity: number;
}

interface SavedPattern {
  name?: string;
  looped?: boolean;
  lengthTicks?: number;
  notes: SavedNote[];
}

export interface ControlPoint {
  position: number;
  value: number;
  tension: number;
  shape: number;
}

interface SavedChannel {
  id: number;
  type?: number;
  name?: string;
  fallbackName?: string;
  plugin?: string;
  stateHash?: string;
  samplePath?: string;
  levelRaw?: number;
  duplicateId?: boolean;
  insert?: number;
  enabled?: boolean;
  points?: ControlPoint[];
}

export type PlaylistClip = {
  muted: boolean;
  tick: number;
  lengthTicks: number;
  track: number;
} & (
  | { pattern: number; patternOffsetTicks: number }
  | { channel: number; offsetBeats?: number; endBeats?: number }
);

interface PlaylistTrack {
  name?: string;
  enabled?: boolean;
}

interface Arrangement {
  id: number;
  name?: string;
  tracks: Map<number, PlaylistTrack>;
  clips: PlaylistClip[];
  markers: Array<{ name: string; tick: number; numerator?: number; denominator?: number }>;
}

interface MixerInsert {
  enabled?: boolean;
  effectsEnabled?: boolean;
  id: number;
  name?: string;
  routes: number[];
  effects: Array<{ slot: number; plugin: string; stateHash?: string; label?: string }>;
}

export interface SavedProject {
  sha256: string;
  path: string;
  version: string;
  ppq: number;
  title?: string;
  bpm?: number;
  numerator?: number;
  denominator?: number;
  eventAutomation?: boolean;
  channels: Map<number, SavedChannel>;
  patterns: Map<number, SavedPattern>;
  arrangement?: Arrangement;
  mixer: MixerInsert[];
  mixerValues: Map<number, number>;
  links: Map<number, number[]>;
}

const MAX_PROJECT_BYTES = 64 * 1024 * 1024;
const PATTERN_BASE = 20480;

const eventIds = {
  channelEnabled: 0,
  channelRoute: 22,
  patternLooped: 26,
  mixerInsert: 42,
  channelStart: 64,
  patternStart: 65,
  mixerSlot: 98,
  arrangementStart: 99,
  currentArrangement: 100,
  channelRouteExtended: 104,
  markerTick: 148,
  tempo: 156,
  channelDefaultName: 192,
  patternName: 193,
  title: 194,
  samplePath: 196,
  version: 199,
  pluginName: 201,
  name: 203,
  insertName: 204,
  markerName: 205,
  pluginData: 213,
  notes: 224,
  mixerValues: 225,
  link: 227,
  playlist: 233,
  automation: 234,
  mixerRoutes: 235,
  track: 238,
  trackName: 239,
  arrangementName: 241,
} as const;

export function* readEvents(file: Buffer): Generator<{ id: number; data: Buffer; raw: Buffer }> {
  let cursor = 22;
  while (cursor < file.length) {
    const start = cursor;
    const id = file[cursor++];
    let length = 1 << (id >>> 6);
    if (id >= 192) {
      length = 0;
      for (let shift = 0; ; shift += 7) {
        if (cursor >= file.length || shift > 21) throw new Error('Invalid FLP event length.');
        const byte = file[cursor++];
        length += (byte & 0x7f) * 2 ** shift;
        if (!(byte & 0x80)) break;
      }
    }
    if (length > file.length - cursor) throw new Error(`Truncated FLP event ${id}.`);
    yield { id, data: file.subarray(cursor, cursor + length), raw: file.subarray(start, cursor + length) };
    cursor += length;
  }
}

function text(data: Buffer, encoding: BufferEncoding = 'utf16le'): string | undefined {
  return data.toString(encoding).replace(/\0+$/, '') || undefined;
}

function wrappedPluginName(data: Buffer): string | undefined {
  for (let offset = 4; offset + 12 <= data.length;) {
    const id = data.readUInt32LE(offset);
    const size = data.readBigUInt64LE(offset + 4);
    const start = offset + 12;
    if (size > BigInt(data.length - start)) return undefined;
    offset = start + Number(size);
    if (id === 54) return text(data.subarray(start, Math.min(offset, start + 512)), 'utf8');
  }
  return undefined;
}

function readClips(data: Buffer): PlaylistClip[] {
  if (!data.length) return [];
  const widths = [32, 60, 80].filter((width) => {
    if (data.length % width !== 0) return false;
    for (let offset = 0; offset < data.length; offset += width) {
      if (data.readUInt16LE(offset + 4) !== PATTERN_BASE || data.readUInt16LE(offset + 12) >= 500)
        return false;
    }
    return true;
  });
  if (widths.length !== 1) throw new Error('Unsupported or ambiguous FLP playlist clip layout.');

  const clips: PlaylistClip[] = [];
  for (let offset = 0; offset < data.length; offset += widths[0]) {
    const item = data.readUInt16LE(offset + 6);
    const placement = {
      muted: Boolean(data.readUInt16LE(offset + 18) & 0x2000),
      tick: data.readUInt32LE(offset),
      lengthTicks: data.readUInt32LE(offset + 8),
      track: 500 - data.readUInt16LE(offset + 12),
    };
    if (item > PATTERN_BASE) {
      // Pattern start offsets are integer ticks; audio clips store floats here.
      clips.push({
        ...placement,
        pattern: item - PATTERN_BASE,
        patternOffsetTicks: Math.max(0, data.readInt32LE(offset + 24)),
      });
    } else {
      clips.push({
        ...placement,
        channel: item,
        offsetBeats: data.readFloatLE(offset + 24),
        endBeats: data.readFloatLE(offset + 28),
      });
    }
  }
  return clips;
}

function readNotes(data: Buffer): SavedNote[] {
  const notes: SavedNote[] = [];
  if (data.length % 24 !== 0) throw new Error('Invalid FLP note event.');
  for (let offset = 0; offset < data.length; offset += 24) {
    notes.push({
      tick: data.readUInt32LE(offset),
      channel: data.readUInt16LE(offset + 6),
      durationTicks: data.readUInt32LE(offset + 8),
      key: data.readUInt16LE(offset + 12),
      velocity: data[offset + 21],
    });
  }
  return notes;
}

function readAutomation(data: Buffer): ControlPoint[] {
  if (data.length < 21) throw new Error('Truncated FLP automation header.');
  const count = data.readUInt32LE(17);
  const end = 21 + count * 24;
  if (end > data.length) throw new Error('Truncated FLP automation points.');
  const points: ControlPoint[] = [];
  let position = 0;
  for (let offset = 21; offset < end; offset += 24) {
    position += data.readDoubleLE(offset);
    const value = data.readDoubleLE(offset + 8);
    const tension = data.readFloatLE(offset + 16);
    if (![position, value, tension].every(Number.isFinite)) throw new Error('Invalid FLP automation point.');
    points.push({ position, value, tension, shape: data.readUInt32LE(offset + 20) });
  }
  return points;
}

export function parseSavedProject(file: Buffer, path: string): SavedProject {
  if (
    file.length < 22 ||
    file.toString('ascii', 0, 4) !== 'FLhd' ||
    file.readUInt32LE(4) !== 6 ||
    file.readUInt16LE(8) !== 0 ||
    file.toString('ascii', 14, 18) !== 'FLdt'
  ) {
    throw new Error('The file does not have a supported FL Studio project header.');
  }
  if (file.readUInt32LE(18) !== file.length - 22)
    throw new Error('FLP data length does not match the file size.');
  const ppq = file.readUInt16LE(12);
  if (!ppq) throw new Error('Invalid FLP pulses per quarter note.');

  const project: SavedProject = {
    path,
    sha256: hash(file),
    version: '',
    ppq,
    channels: new Map(),
    patterns: new Map(),
    mixer: [],
    mixerValues: new Map(),
    links: new Map(),
  };
  const arrangements: Arrangement[] = [];
  let channel: SavedChannel | undefined;
  let pattern: SavedPattern | undefined;
  let arrangement: Arrangement | undefined;
  let selectedArrangement: number | undefined;
  let track: PlaylistTrack | undefined;
  let insert: MixerInsert | undefined;
  let effect: { plugin: string; stateHash?: string; label?: string } | undefined;
  let markerTick: number | undefined;
  let numerator: number | undefined, denominator: number | undefined;

  for (const { id, data } of readEvents(file)) {
    switch (id) {
      case eventIds.version:
        project.version = text(data, 'ascii') ?? '';
        break;
      case eventIds.title:
        project.title = text(data);
        break;
      case eventIds.tempo:
        project.bpm = data.readUInt32LE() / 1000;
        break;
      case eventIds.patternStart: {
        const number = data.readUInt16LE();
        pattern = project.patterns.get(number) ?? { notes: [] };
        project.patterns.set(number, pattern);
        break;
      }
      case 17:
        project.numerator = data[0];
        break;
      case 18:
        project.denominator = data[0];
        break;
      case 164:
        if (pattern) pattern.lengthTicks = data.readUInt32LE();
        break;
      case 223:
        if (data.length) project.eventAutomation = true;
        break;
      case eventIds.patternName:
        if (pattern) pattern.name = text(data);
        break;
      case eventIds.patternLooped:
        if (pattern) pattern.looped = Boolean(data[0]);
        break;
      case eventIds.notes:
        if (pattern) pattern.notes = readNotes(data);
        break;
      case eventIds.channelStart:
        channel = { id: data.readUInt16LE(), duplicateId: project.channels.has(data.readUInt16LE()) };
        project.channels.set(channel.id, channel);
        break;
      case eventIds.channelDefaultName:
        if (channel) channel.fallbackName = text(data);
        break;
      case 219:
        if (channel && data.length >= 8) channel.levelRaw = data.readInt32LE(4);
        break;
      case 21:
        if (channel) channel.type = data[0];
        break;
      case eventIds.channelEnabled:
        if (channel) channel.enabled = Boolean(data[0]);
        break;
      case eventIds.channelRoute:
        if (channel && channel.insert === undefined) channel.insert = data[0];
        break;
      case eventIds.channelRouteExtended:
        if (channel) channel.insert = data.readUInt16LE();
        break;
      case eventIds.samplePath:
        if (channel) channel.samplePath = text(data);
        break;
      case eventIds.pluginName: {
        const plugin = text(data);
        if (channel) channel.plugin = plugin;
        if (insert && plugin) effect = { plugin };
        break;
      }
      case eventIds.pluginData:
        if (channel) channel.stateHash = hash(data);
        if (effect) effect.stateHash = hash(data);
        if (channel?.plugin === 'Fruity Wrapper') channel.plugin = wrappedPluginName(data) ?? channel.plugin;
        if (effect?.plugin === 'Fruity Wrapper') effect.plugin = wrappedPluginName(data) ?? effect.plugin;
        break;
      case eventIds.name:
        if (channel) channel.name = text(data);
        if (effect) effect.label = text(data);
        break;
      case eventIds.automation:
        if (channel) channel.points = readAutomation(data);
        break;
      case eventIds.link:
        if (data.length >= 12) {
          const controller = data.readUInt32LE() >>> 16;
          const links = project.links.get(controller) ?? [];
          links.push(data.readUInt32LE(8));
          project.links.set(controller, links);
        }
        break;
      case eventIds.arrangementStart:
        channel = undefined;
        pattern = undefined;
        track = undefined;
        markerTick = undefined;
        arrangement = { id: data.readUInt16LE(), tracks: new Map(), clips: [], markers: [] };
        arrangements.push(arrangement);
        break;
      case eventIds.currentArrangement:
        selectedArrangement = data.readUInt16LE();
        break;
      case eventIds.arrangementName:
        if (arrangement) arrangement.name = text(data);
        break;
      case eventIds.playlist:
        if (arrangement) arrangement.clips = readClips(data);
        break;
      case eventIds.markerTick:
        markerTick = data.readUInt32LE() & 0xffffff;
        numerator = denominator = undefined;
        break;
      case 33:
        numerator = data[0];
        break;
      case 34:
        denominator = data[0];
        break;
      case eventIds.markerName:
        if (arrangement && markerTick !== undefined) {
          const name = text(data);
          if (name || numerator)
            arrangement.markers.push({ name: name ?? '', tick: markerTick, numerator, denominator });
          markerTick = undefined;
        }
        break;
      case eventIds.track:
        if (arrangement && data.length >= 4) {
          track = { enabled: data.length >= 13 ? Boolean(data[12]) : undefined };
          arrangement.tracks.set(data.readUInt32LE(), track);
        }
        break;
      case eventIds.trackName:
        if (track) track.name = text(data);
        break;
      case eventIds.mixerInsert:
        channel = undefined;
        effect = undefined;
        insert = { id: project.mixer.length, routes: [], effects: [] };
        project.mixer.push(insert);
        break;
      case eventIds.insertName:
        if (insert) insert.name = text(data);
        break;
      case eventIds.mixerSlot:
        if (insert && effect) insert.effects.push({ slot: data.readUInt16LE(), ...effect });
        effect = undefined;
        break;
      case 236:
        if (insert && data.length >= 8) {
          insert.enabled = Boolean(data[4] & 8);
          insert.effectsEnabled = Boolean(data[4] & 4);
        }
        break;
      case eventIds.mixerRoutes:
        if (insert) insert.routes = [...data.keys()].filter((index) => Boolean(data[index]));
        break;
      case eventIds.mixerValues:
        if (data.length % 12 !== 0) throw new Error('Invalid FLP mixer values.');
        for (let offset = 0; offset < data.length; offset += 12) {
          project.mixerValues.set(data.readUInt32LE(offset + 4), data.readInt32LE(offset + 8));
        }
        break;
    }
  }
  if (!/^\d+\.\d+/.test(project.version) || Number(project.version.split('.')[0]) < 20) {
    throw new Error('Saved-project inspection supports FL Studio 20 and newer with a recognized FLP layout.');
  }
  project.arrangement = arrangements.find((item) => item.id === selectedArrangement) ?? arrangements[0];
  return project;
}

export async function readSavedBuffer(path: string): Promise<Buffer> {
  if (!isAbsolute(path) || extname(path).toLowerCase() !== '.flp') {
    throw new Error('Provide an absolute path to a saved .flp project.');
  }

  const file = await open(path, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_PROJECT_BYTES)
      throw new Error('Expected a regular FLP file up to 64 MiB.');
    const buffer = Buffer.alloc(stat.size);
    for (let offset = 0; offset < buffer.length;) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) throw new Error('The FLP changed during inspection. Save it and try again.');
      offset += bytesRead;
    }
    const after = await file.stat();
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) {
      throw new Error('The FLP changed during inspection. Save it and try again.');
    }
    return buffer;
  } finally {
    await file.close();
  }
}

export async function readSavedProject(path: string): Promise<SavedProject> {
  return parseSavedProject(await readSavedBuffer(path), path);
}
