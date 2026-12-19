import { instruments, clipEnabled } from './arrangement.js';
import { mixerValue } from './project-report.js';
import type { SavedProject } from './saved-project.js';

export function controlId(insert: number, param: number, slot = 0) {
  return ((0x7000 + 64 * insert + slot) * 65536 + param) >>> 0;
}
export function automation(project: SavedProject) {
  return (project.arrangement?.clips ?? []).flatMap((c) => {
    if (!('channel' in c) || !clipEnabled(project, c)) return [];
    const lane = project.channels.get(c.channel);
    if (!lane?.points) return [];
    const points = lane.points.map((p) => ({ ...p, tick: c.tick + Math.round(p.position * project.ppq) }));
    return (project.links.get(c.channel) ?? []).map((target) => ({
      channelId: c.channel,
      name: lane.name,
      target,
      startTick: c.tick,
      endTick: c.tick + c.lengthTicks,
      points,
    }));
  });
}

// Approximate the support of each curve, retaining both ends of a crossfade.
// Shape, mapping formulas and plug-in latency still require a print check.
function windows(lanes: ReturnType<typeof automation>) {
  const result: { startTick: number; endTick: number }[] = [];
  for (const lane of lanes) {
    const { startTick, endTick, points } = lane;
    for (let i = 0; i < points.length; i++) {
      const a = points[i],
        b = points[i + 1];
      if (a.value <= 0 && (!b || b.value <= 0)) continue;
      const start = Math.max(startTick, a.tick),
        end = Math.min(endTick, b?.tick ?? endTick);
      if (end <= start) continue;
      const last = result.at(-1);
      if (last?.endTick === start) last.endTick = end;
      else result.push({ startTick: start, endTick: end });
    }
  }
  return result;
}

export function planStems(p: SavedProject) {
  const lanes = automation(p),
    sources = [...instruments(p).values()];
  const active = sources.filter((s) => s.events.length);
  const ambiguous: string[] = [];
  const byTarget = new Map<number, typeof lanes>();
  for (const lane of lanes) {
    if (!byTarget.has(lane.target)) byTarget.set(lane.target, []);
    byTarget.get(lane.target)!.push(lane);
  }
  const curve = (i: number, k: number) => byTarget.get(controlId(i, k)) ?? [];
  const mixer = p.mixer.map((m) => {
    const fader = mixerValue(p, m.id, 0x1fc0);
    const faderAutomation = curve(m.id, 0x1fc0);
    const sends = m.routes.map((to) => {
      const levelRaw = mixerValue(p, m.id, 0x2000 + to),
        automation = curve(m.id, 0x2000 + to);
      if (automation.length > 1)
        ambiguous.push('Check multiple automation clips on send ' + m.id + ' to ' + to + '.');
      if (to >= p.mixer.length) ambiguous.push('Unknown destination ' + to + ' from ' + m.id);
      const sidechain = levelRaw === 0 && !automation.length;
      return {
        to,
        levelRaw,
        sidechain,
        automated: automation.length > 0,
        controllers: automation.map((a) => a.channelId),
        windows: windows(automation),
      };
    });
    const canPlay = m.enabled !== false && (fader !== 0 || faderAutomation.length > 0);
    return {
      id: m.id,
      name: m.name,
      fader,
      faderAutomated: !!faderAutomation.length,
      canPlay,
      sends,
      channels: active.filter((s) => s.insertId === m.id).map((s) => s.channelId),
    };
  });
  const live = new Set<number>();
  for (const s of active) {
    const m = mixer[s.insertId];
    if (!s.insertId || !m)
      ambiguous.push('Channel ' + s.channelId + ' lacks a separate routable insert. Print it individually.');
    else if (m.canPlay) live.add(m.id);
    else ambiguous.push('Check muted insert ' + m.id + ' for played channel ' + s.channelId + '.');
  }
  for (const id of live)
    for (const send of mixer[id].sends) {
      if (send.to && !send.sidechain && mixer[send.to]?.canPlay) live.add(send.to);
    }
  const inputs = (id: number) =>
    mixer.filter((m) => live.has(m.id) && m.sends.some((s) => s.to === id && !s.sidechain));
  const keys = mixer
    .filter((m) => live.has(m.id) && m.sends.length && m.sends.every((s) => s.sidechain))
    .map((m) => m.id);
  const master = (m: (typeof mixer)[number]) => m.sends.find((s) => s.to === 0 && !s.sidechain);
  const wet: number[] = [],
    alternatives: number[] = [],
    returns: number[] = [],
    buses: number[] = [];
  const passages: {
    sourceInsertId: number;
    printInsertId: number;
    windows: ReturnType<typeof windows>;
    alsoFeeds: number[];
  }[] = [];
  const visiting = new Set<number>(),
    visited = new Set<number>();
  function visit(id: number) {
    if (visiting.has(id)) {
      ambiguous.push('Routing cycle at insert ' + id);
      return;
    }
    if (visited.has(id)) return;
    visiting.add(id);
    for (const s of mixer[id].sends) if (!s.sidechain && live.has(s.to)) visit(s.to);
    visiting.delete(id);
    visited.add(id);
  }
  for (const m of mixer) {
    if (!live.has(m.id) || keys.includes(m.id)) continue;
    visit(m.id);
    const direct = master(m);
    const alsoFeeds = m.sends
      .filter((s) => s.to && !s.sidechain && live.has(s.to) && !keys.includes(s.to))
      .map((s) => s.to);
    if (direct?.automated) {
      const printInsertId = mixer.length - 1 + passages.length;
      passages.push({ sourceInsertId: m.id, printInsertId, windows: direct.windows, alsoFeeds });
      alternatives.push(m.id);
      if (!direct.windows.length) ambiguous.push('Unresolved direct-send window on ' + m.id);
    } else if (direct) {
      wet.push(m.id);
      if (direct.levelRaw !== undefined && direct.levelRaw !== 12800)
        ambiguous.push('Check master send gain on ' + m.id + ' before unity import.');
    } else {
      alternatives.push(m.id);
      if (!alsoFeeds.length) ambiguous.push('No audio destination for insert ' + m.id);
    }
  }
  for (const id of wet) {
    const members = inputs(id);
    if (!members.length) continue;
    const grouped = members.some(
      (m) =>
        (!master(m) || master(m)?.automated) &&
        m.sends.some((s) => s.to === id && (s.levelRaw === undefined || s.automated)) &&
        !m.sends.some((s) => s.to !== id && wet.includes(s.to) && s.levelRaw === undefined)
    );
    if (grouped) buses.push(id);
    else returns.push(id);
    if (mixer[id].channels.length)
      ambiguous.push('Insert ' + id + ' combines local sources and incoming sends.');
  }
  const substitutions = buses.map((id) => {
    const members = inputs(id)
      .filter((m) => alternatives.includes(m.id))
      .map((m) => m.id);
    const mute = [
      id,
      ...passages.filter((s) => members.includes(s.sourceInsertId)).map((s) => s.printInsertId),
    ];
    return { mute, replaceWith: members };
  });
  const importTogether = [...wet, ...passages.map((s) => s.printInsertId)];
  return {
    importTogether,
    alternatives,
    keys,
    returns,
    buses,
    passages,
    substitutions,
    ambiguous,
    individual: active.map((s) => ({
      channelId: s.channelId,
      name: s.name,
      insertId: s.insertId,
      plugin: s.plugin,
    })),
    inactive: sources
      .filter((s) => !s.events.length)
      .map((s) => ({ channelId: s.channelId, reason: s.written ? 'muted' : 'unused' })),
    mixer,
    automation: lanes.map(({ points, ...lane }) => ({ ...lane, points: points.length })),
    guidance:
      'Use only verified master-bound outputs together. Mute keys, alternatives and guides. Printed returns retain their inputs. Bus and return labels are inferred. Confirm automated sends with isolated prints and a native pre-master null.',
  };
}
