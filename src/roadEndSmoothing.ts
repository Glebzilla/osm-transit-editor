import { wayCoords, type LonLat, type OsmData, type OsmWay } from './osm/types';
import { DRIVABLE_ROAD_HIGHWAY_CLASSES, roadOnewayDirection, roadProfileForWay } from './roadStyle';

export interface RoadEndAdjustment {
  /** Сдвиг первой точки геометрии way (lon, lat). */
  start?: LonLat;
  /** Сдвиг последней точки геометрии way (lon, lat). */
  end?: LonLat;
}

interface EndRef {
  way: OsmWay;
  lanes: number;
  widthM: number;
  /** Направление движения у узла (восток, север), единичное. */
  dirX: number;
  dirY: number;
  /** Ближайшая к узлу точка до/после узла по ходу движения. */
  nearPoint: LonLat;
  /** Индекс координаты way, которую нужно сдвинуть (0 — начало, иначе конец). */
  coordIndex: 0 | -1;
}

interface NodeEnds {
  incoming: EndRef[];
  outgoing: EndRef[];
}

/**
 * Сглаживание стыков слияния/разделения односторонних дорог по полосам:
 * например 1 + 3 полосы → 4 полосы. В OSM такие way обычно сходятся в один узел
 * центральными линиями; чтобы обочины и пунктир не пересекались крест-накрест,
 * концы way сдвигаются поперёк на свои полосы в общей поперечной секции.
 */
export function computeRoadEndAdjustments(data: OsmData): Map<number, RoadEndAdjustment> {
  const adjustments = new Map<number, RoadEndAdjustment>();
  const nodesEnds = new Map<number, NodeEnds>();
  const unit = (a: LonLat, b: LonLat, kx: number, ky: number): { x: number; y: number; len: number } => {
    const dx = (b[0] - a[0]) * kx;
    const dy = (b[1] - a[1]) * ky;
    const len = Math.hypot(dx, dy);
    return { x: len > 1e-6 ? dx / len : 0, y: len > 1e-6 ? dy / len : 0, len };
  };
  const endsOf = (nodeId: number): NodeEnds => {
    let ends = nodesEnds.get(nodeId);
    if (!ends) { ends = { incoming: [], outgoing: [] }; nodesEnds.set(nodeId, ends); }
    return ends;
  };
  for (const way of data.ways.values()) {
    const hw = (way.tags.highway ?? '').trim().toLowerCase();
    if (!DRIVABLE_ROAD_HIGHWAY_CLASSES.has(hw)) continue;
    const oneway = roadOnewayDirection(way.tags);
    if (oneway === 0) continue;
    if (way.nodes.length < 2) continue;
    const profile = roadProfileForWay(way.tags);
    if (!(profile.widthM > 0)) continue;
    const coords = wayCoords(way, data);
    if (coords.length < 2) continue;
    let latSum = 0;
    for (const c of coords) latSum += c[1];
    const lat0 = latSum / coords.length;
    const kx = 111320 * Math.cos(lat0 * Math.PI / 180);
    const ky = 110540;
    const lanes = Math.max(1, profile.lanes || 1);
    const firstNode = way.nodes[0];
    const lastNode = way.nodes[way.nodes.length - 1];
    if (firstNode === lastNode) continue;
    if (oneway > 0) {
      // Движение по порядку точек way: старт — первая, финиш — последняя.
      const outDir = unit(coords[0], coords[1], kx, ky);
      if (outDir.len > 1e-4) {
        endsOf(firstNode).outgoing.push({
          way, lanes, widthM: profile.widthM, dirX: outDir.x, dirY: outDir.y,
          nearPoint: coords[1], coordIndex: 0,
        });
      }
      const inDir = unit(coords[coords.length - 2], coords[coords.length - 1], kx, ky);
      if (inDir.len > 1e-4) {
        endsOf(lastNode).incoming.push({
          way, lanes, widthM: profile.widthM, dirX: inDir.x, dirY: inDir.y,
          nearPoint: coords[coords.length - 2], coordIndex: -1,
        });
      }
    } else {
      // oneway=-1: движение против порядка точек way.
      const outDir = unit(coords[coords.length - 1], coords[coords.length - 2], kx, ky);
      if (outDir.len > 1e-4) {
        endsOf(lastNode).outgoing.push({
          way, lanes, widthM: profile.widthM, dirX: outDir.x, dirY: outDir.y,
          nearPoint: coords[coords.length - 2], coordIndex: -1,
        });
      }
      const inDir = unit(coords[1], coords[0], kx, ky);
      if (inDir.len > 1e-4) {
        endsOf(firstNode).incoming.push({
          way, lanes, widthM: profile.widthM, dirX: inDir.x, dirY: inDir.y,
          nearPoint: coords[1], coordIndex: 0,
        });
      }
    }
  }

  const shiftEndpoint = (ref: EndRef, node: LonLat, shiftX: number, shiftY: number, kx: number, ky: number): void => {
    if (Math.hypot(shiftX, shiftY) < 0.05) return;
    const target: LonLat = [node[0] + shiftX / kx, node[1] + shiftY / ky];
    let adj = adjustments.get(ref.way.id);
    if (!adj) { adj = {}; adjustments.set(ref.way.id, adj); }
    if (ref.coordIndex === 0) adj.start = target;
    else adj.end = target;
  };
  const assignSlots = (
    node: LonLat,
    refs: EndRef[],
    refDirX: number,
    refDirY: number,
    refWidthM: number,
    kx: number,
    ky: number,
  ): void => {
    // Правая нормаль к направлению движения: (север, -восток).
    const rx = refDirY;
    const ry = -refDirX;
    const sorted = refs.map((ref) => ({
      ref,
      lateral: (ref.nearPoint[0] - node[0]) * kx * rx + (ref.nearPoint[1] - node[1]) * ky * ry,
    })).sort((a, b) => a.lateral - b.lateral);
    const widths = sorted.map((item) => item.ref.widthM);
    const totalWidth = widths.reduce((s, w) => s + w, 0);
    const centers: number[] = new Array(sorted.length).fill(0);
    if (sorted.length === 2) {
      // Края двух потоков выравниваются по краям опорной дороги; если сумма
      // шире опорной (4 → 3+2), внутренние полосы перекрываются на разницу.
      centers[0] = -refWidthM / 2 + widths[0] / 2;
      centers[1] = refWidthM / 2 - widths[1] / 2;
    } else if (totalWidth >= refWidthM) {
      centers[0] = -refWidthM / 2 + widths[0] / 2;
      centers[sorted.length - 1] = refWidthM / 2 - widths[sorted.length - 1] / 2;
      let cum = widths[0];
      for (let i = 1; i < sorted.length - 1; i++) {
        const t = totalWidth > widths[0] + widths[sorted.length - 1]
          ? (cum - widths[0] / 2) / (totalWidth - widths[0] / 2 - widths[sorted.length - 1] / 2)
          : i / (sorted.length - 1);
        centers[i] = centers[0] + (centers[sorted.length - 1] - centers[0]) * t;
        cum += widths[i];
      }
    } else {
      let prefix = -totalWidth / 2;
      for (let i = 0; i < sorted.length; i++) {
        centers[i] = prefix + widths[i] / 2;
        prefix += widths[i];
      }
    }
    for (let i = 0; i < sorted.length; i++) {
      shiftEndpoint(sorted[i].ref, node, rx * centers[i], ry * centers[i], kx, ky);
    }
  };

  for (const [nodeId, ends] of nodesEnds) {
    const nodeEntity = data.nodes.get(nodeId);
    if (!nodeEntity) continue;
    const node: LonLat = [nodeEntity.lon, nodeEntity.lat];
    const kx = 111320 * Math.cos(node[1] * Math.PI / 180);
    const ky = 110540;
    if (ends.incoming.length >= 2 && ends.outgoing.length === 1) {
      const out = ends.outgoing[0];
      const sumLanes = ends.incoming.reduce((s, r) => s + r.lanes, 0);
      const totalWidth = ends.incoming.reduce((s, r) => s + r.widthM, 0);
      const aligned = ends.incoming.every((r) => r.dirX * out.dirX + r.dirY * out.dirY > 0.1);
      const overlapLanes = sumLanes - out.lanes;
      const laneW = out.widthM / Math.max(1, out.lanes);
      const widthOk = totalWidth >= out.widthM * 0.65 && totalWidth <= out.widthM + laneW * 2.1 + 1;
      if (aligned && overlapLanes >= 0 && overlapLanes <= 2 && widthOk) {
        assignSlots(node, ends.incoming, out.dirX, out.dirY, out.widthM, kx, ky);
      }
    } else if (ends.incoming.length === 1 && ends.outgoing.length >= 2) {
      const inc = ends.incoming[0];
      const sumLanes = ends.outgoing.reduce((s, r) => s + r.lanes, 0);
      const totalWidth = ends.outgoing.reduce((s, r) => s + r.widthM, 0);
      const aligned = ends.outgoing.every((r) => inc.dirX * r.dirX + inc.dirY * r.dirY > 0.1);
      const overlapLanes = sumLanes - inc.lanes;
      const laneW = inc.widthM / Math.max(1, inc.lanes);
      const widthOk = totalWidth >= inc.widthM * 0.65 && totalWidth <= inc.widthM + laneW * 2.1 + 1;
      if (aligned && overlapLanes >= 0 && overlapLanes <= 2 && widthOk) {
        // Для разделения слоты outgoing выравниваем по краям входящего потока.
        assignSlots(node, ends.outgoing, inc.dirX, inc.dirY, inc.widthM, kx, ky);
      }
    }
  }
  // Двусторонняя дорога (например, 2 полосы: по одной в каждую сторону) и односторонние
  // ветви у её конца: ветвь привязывается к центру своей половины проезжей части, а не
  // к общей оси — тогда ветви расходятся из своих полос без пересечения.
  const applyBranchToTwoWay = (
    node: LonLat,
    dirFX: number,
    dirFY: number,
    profile: ReturnType<typeof roadProfileForWay>,
    branchRefs: EndRef[],
    kx: number,
    ky: number,
  ): void => {
    const dirBX = -dirFX;
    const dirBY = -dirFY;
    const rx = dirFY;
    const ry = -dirFX;
    for (const ref of branchRefs) {
      const alongF = ref.dirX * dirFX + ref.dirY * dirFY;
      const alongB = ref.dirX * dirBX + ref.dirY * dirBY;
      let groupLanes = 0;
      let groupCenter = 0;
      if (alongF >= 0.55 && profile.lanesForward > 0) {
        groupLanes = profile.lanesForward;
        groupCenter = profile.centerOffsetM + (profile.lanesForward * profile.laneWidthM) / 2;
      } else if (alongB >= 0.55 && profile.lanesBackward > 0) {
        groupLanes = profile.lanesBackward;
        groupCenter = profile.centerOffsetM - (profile.lanesBackward * profile.laneWidthM) / 2;
      } else {
        continue;
      }
      const targetWidth = groupLanes * profile.laneWidthM;
      if (Math.abs(ref.widthM - targetWidth) > Math.max(1.2, targetWidth * 0.4)) continue;
      shiftEndpoint(ref, node, rx * groupCenter, ry * groupCenter, kx, ky);
    }
  };
  for (const way of data.ways.values()) {
    const hw = (way.tags.highway ?? '').trim().toLowerCase();
    if (!DRIVABLE_ROAD_HIGHWAY_CLASSES.has(hw)) continue;
    const oneway = roadOnewayDirection(way.tags);
    if (oneway !== 0) continue;
    if (way.nodes.length < 2) continue;
    const profile = roadProfileForWay(way.tags);
    if (!(profile.widthM > 0) || profile.lanes < 2) continue;
    const coords = wayCoords(way, data);
    if (coords.length < 2) continue;
    const firstNodeId = way.nodes[0];
    const lastNodeId = way.nodes[way.nodes.length - 1];
    if (firstNodeId === lastNodeId) continue;
    for (const atStart of [true, false] as const) {
      const nodeId = atStart ? firstNodeId : lastNodeId;
      const nodeEntity = data.nodes.get(nodeId);
      if (!nodeEntity) continue;
      const ends = nodesEnds.get(nodeId);
      if (!ends || (ends.incoming.length === 0 && ends.outgoing.length === 0)) continue;
      const node: LonLat = [nodeEntity.lon, nodeEntity.lat];
      const kx = 111320 * Math.cos(node[1] * Math.PI / 180);
      const ky = 110540;
      const a = atStart ? coords[0] : coords[coords.length - 2];
      const b = atStart ? coords[1] : coords[coords.length - 1];
      const dx = (b[0] - a[0]) * kx;
      const dy = (b[1] - a[1]) * ky;
      const len = Math.hypot(dx, dy);
      if (len < 1e-4) continue;
      const dirFX = dx / len;
      const dirFY = dy / len;
      applyBranchToTwoWay(node, dirFX, dirFY, profile, [...ends.incoming, ...ends.outgoing], kx, ky);
    }
  }

  // Примыкание более тонких дорог к внутреннему узлу широкой дороги: в OSM тонкий
  // way обычно заканчивается ровно на осевой линии широкой дороги. Сдвигаем его
  // конец к крайней полосе с той стороны, где он подходит, чтобы не пересекать
  // середину широкой дороги и её разметку.
  interface SideEndpoint {
    way: OsmWay;
    widthM: number;
    coordIndex: 0 | -1;
    outward: LonLat;
  }
  const sideEndpoints = new Map<number, SideEndpoint[]>();
  for (const way of data.ways.values()) {
    const hw = (way.tags.highway ?? '').trim().toLowerCase();
    if (!DRIVABLE_ROAD_HIGHWAY_CLASSES.has(hw)) continue;
    if (way.nodes.length < 2) continue;
    const profile = roadProfileForWay(way.tags);
    if (!(profile.widthM > 0)) continue;
    const firstNode = way.nodes[0];
    const lastNode = way.nodes[way.nodes.length - 1];
    if (firstNode === lastNode) continue;
    const coords = wayCoords(way, data);
    if (coords.length < 2) continue;
    const addEndpoint = (nodeId: number, outward: LonLat, coordIndex: 0 | -1): void => {
      let list = sideEndpoints.get(nodeId);
      if (!list) { list = []; sideEndpoints.set(nodeId, list); }
      list.push({ way, widthM: profile.widthM, coordIndex, outward });
    };
    addEndpoint(firstNode, coords[1], 0);
    addEndpoint(lastNode, coords[coords.length - 2], -1);
  }
  interface SideAdjust {
    wayId: number;
    coordIndex: 0 | -1;
    node: LonLat;
    shiftX: number;
    shiftY: number;
    kx: number;
    ky: number;
    scoreWidth: number;
    scoreAlign: number;
  }
  const sideAdjusts = new Map<string, SideAdjust>();
  for (const mainWay of data.ways.values()) {
    const hw = (mainWay.tags.highway ?? '').trim().toLowerCase();
    if (!DRIVABLE_ROAD_HIGHWAY_CLASSES.has(hw)) continue;
    if (mainWay.nodes.length < 2) continue;
    const mainProfile = roadProfileForWay(mainWay.tags);
    if (!(mainProfile.widthM > 0)) continue;
    const mainCoords = wayCoords(mainWay, data);
    if (mainCoords.length < 2) continue;
    const firstNode = mainWay.nodes[0];
    const lastNode = mainWay.nodes[mainWay.nodes.length - 1];
    const seenNodes = new Set<number>();
    for (let i = 0; i < mainWay.nodes.length; i++) {
      const nodeId = mainWay.nodes[i];
      if (seenNodes.has(nodeId)) continue;
      seenNodes.add(nodeId);
      const branches = sideEndpoints.get(nodeId);
      if (!branches || branches.length === 0) continue;
      const nodeEntity = data.nodes.get(nodeId);
      if (!nodeEntity) continue;
      const node: LonLat = [nodeEntity.lon, nodeEntity.lat];
      const kx = 111320 * Math.cos(node[1] * Math.PI / 180);
      const ky = 110540;
      const lastIdx = mainWay.nodes.length - 1;
      // Направление широкой дороги по порядку её точек в этом узле.
      const toward = (fromIdx: number, toIdx: number): { x: number; y: number } | null => {
        const a = mainCoords[fromIdx];
        const b = mainCoords[toIdx];
        if (!a || !b) return null;
        const dx = (b[0] - a[0]) * kx;
        const dy = (b[1] - a[1]) * ky;
        const len = Math.hypot(dx, dy);
        return len > 1e-6 ? { x: dx / len, y: dy / len } : null;
      };
      let tangent: { x: number; y: number } | null = null;
      if (i === 0) tangent = toward(0, 1);
      else if (i === lastIdx) tangent = toward(lastIdx - 1, lastIdx);
      else {
        const before = toward(i - 1, i);
        const after = toward(i, i + 1);
        if (before && after) {
          const tx = before.x + after.x;
          const ty = before.y + after.y;
          const len = Math.hypot(tx, ty);
          tangent = len > 1e-6 ? { x: tx / len, y: ty / len } : after;
        } else tangent = before ?? after;
      }
      if (!tangent) continue;
      const rightX = tangent.y;
      const rightY = -tangent.x;
      for (const branch of branches) {
        if (branch.way.id === mainWay.id) continue;
        // Только заметно более тонкая дорога; равные/почти равные — обычный стык.
        if (!(branch.widthM < mainProfile.widthM - 1.0 && branch.widthM <= mainProfile.widthM * 0.8)) continue;
        const ox = (branch.outward[0] - node[0]) * kx;
        const oy = (branch.outward[1] - node[1]) * ky;
        const olen = Math.hypot(ox, oy);
        if (olen < 1e-4) continue;
        const sideDot = (ox / olen) * rightX + (oy / olen) * rightY;
        // Почти прямое продолжение (вдоль оси) не трогаем — это не боковое примыкание.
        if (Math.abs(sideDot) < 0.15) continue;
        const side = sideDot > 0 ? 1 : -1;
        // Внешний край тонкой дороги совмещаем с внешним краем широкой:
        // для однополосного примыкания центр попадает в крайнюю полосу.
        const offset = Math.max(0, mainProfile.widthM / 2 - branch.widthM / 2);
        if (offset < 0.2) continue;
        const key = branch.way.id + ':' + branch.coordIndex;
        const align = Math.abs(sideDot);
        const prev = sideAdjusts.get(key);
        if (prev && (prev.scoreWidth > mainProfile.widthM
          || (Math.abs(prev.scoreWidth - mainProfile.widthM) < 0.01 && prev.scoreAlign >= align))) continue;
        sideAdjusts.set(key, {
          wayId: branch.way.id,
          coordIndex: branch.coordIndex,
          node,
          shiftX: rightX * side * offset,
          shiftY: rightY * side * offset,
          kx,
          ky,
          scoreWidth: mainProfile.widthM,
          scoreAlign: align,
        });
      }
    }
  }
  for (const item of sideAdjusts.values()) {
    let adj = adjustments.get(item.wayId);
    if (item.coordIndex === 0) {
      if (adj?.start) continue;
    } else if (adj?.end) continue;
    if (!adj) { adj = {}; adjustments.set(item.wayId, adj); }
    const target: LonLat = [item.node[0] + item.shiftX / item.kx, item.node[1] + item.shiftY / item.ky];
    if (item.coordIndex === 0) adj.start = target;
    else adj.end = target;
  }

  return adjustments;
}

/** Координаты way для отрисовки дороги/разметки с учётом сглаженных концов на слияниях. */
export function roadRenderCoords(
  way: OsmWay,
  data: OsmData,
  adjustments: Map<number, RoadEndAdjustment> | null | undefined,
): LonLat[] {
  const coords = wayCoords(way, data);
  const adj = adjustments?.get(way.id);
  if (!adj || coords.length < 2) return coords;
  if (adj.start) coords[0] = [adj.start[0], adj.start[1]];
  if (adj.end) coords[coords.length - 1] = [adj.end[0], adj.end[1]];
  return coords;
}
