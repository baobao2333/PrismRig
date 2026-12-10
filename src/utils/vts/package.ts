import JSZip from 'jszip';
import { buildCubismPhysics3Json, sanitizeCubismModelId, type CubismPackageInput } from '../cubismBuilder';
import { normalizeLandmarks } from '../rigArchive';
import { drawAtlasPage, packAtlas, visibleLayers } from './atlas';
import { buildRuntimeRig } from './rig';
import { writeMoc3 } from './moc3';
import { repairDecomposedParts } from './repair';
import { expandVolumetricSubparts } from './subparts';

type EncodePng = (pixels: Uint8ClampedArray<ArrayBuffer>, size: number) => Promise<Uint8Array>;

function runtimeId(name: string) {
  let stem = sanitizeCubismModelId(name).slice(0, 48);
  if (/^(con|nul|aux|prn|com\d|lpt\d)$/i.test(stem)) stem = `KomaRig_${stem}`;
  if (/^[\w -]+$/.test(name) && name.length <= 48) return stem;
  // Non-Latin display names can otherwise all resolve to the same installation folder.
  let hash = 2166136261;
  for (const char of name) hash = Math.imul(hash ^ char.codePointAt(0)!, 16777619);
  return `${stem}_${(hash >>> 0).toString(16)}`;
}

function runtimePhysics(parts: CubismPackageInput['parts'], ids: Set<string>) {
  const physics = buildCubismPhysics3Json(parts);
  const settings = physics.PhysicsSettings.filter((s) => ids.has(s.Output[0].Destination.Id));
  for (const setting of settings) {
    // The runtime hair axes use [-1, 1]. The editor presets target wider user-defined ranges.
    setting.Output[0].Scale *= 0.08;
    setting.Input.push({ Source: { Target: 'Parameter', Id: 'ParamBodyAngleZ' }, Weight: 40, Type: 'Angle', Reflect: false });
    setting.Input = setting.Input.filter((input) => ids.has(input.Source.Id));
  }
  physics.PhysicsSettings = settings;
  Object.assign(physics.Meta, {
    PhysicsSettingCount: settings.length,
    TotalInputCount: settings.reduce((sum, s) => sum + s.Input.length, 0),
    TotalOutputCount: settings.reduce((sum, s) => sum + s.Output.length, 0),
    VertexCount: settings.reduce((sum, s) => sum + s.Vertices.length, 0),
    PhysicsDictionary: physics.Meta.PhysicsDictionary.filter((entry) => settings.some((s) => s.Id === entry.Id)),
  });
  return physics;
}

export async function buildVtsPackage(input: CubismPackageInput, encodePng: EncodePng, name = input.name) {
  const { width, height } = input;
  const lm = normalizeLandmarks(input.landmarks);
  if (![width, height].every((n) => Number.isSafeInteger(n) && n > 0)) throw new Error('模型画布尺寸无效。');
  const { headCenter, headPivot, bustCenter, faceRadius } = lm;
  const coords = [headCenter.x, headCenter.y, headPivot.x, headPivot.y, bustCenter.y];
  if (coords.some((v) => v < 0 || v > 1) || faceRadius.rx <= 0 || faceRadius.ry <= 0) {
    throw new Error('请检查头部和身体锚点后重新导出。');
  }
  const repairedParts = repairDecomposedParts(input.parts, width, height);
  const expandedParts = expandVolumetricSubparts(repairedParts, width, height, lm);
  const layers = visibleLayers({ ...input, parts: expandedParts }, lm);
  const { tiles, size, pages } = packAtlas(layers);
  const rig = buildRuntimeRig(width, height, lm, tiles, size, { maxYawDeg: input.maxYawDeg });
  const ids = new Set(rig.parameters.map((axis) => axis.id));
  const physics = runtimePhysics(layers.map((layer) => layer.part), ids);
  const id = runtimeId(name);
  const zip = new JSZip();
  const folder = zip.folder(id)!;
  const json = (suffix: string, data: unknown) => folder.file(`${id}.${suffix}.json`, JSON.stringify(data, null, 2));
  folder.file(`${id}.moc3`, writeMoc3(rig), { compression: 'DEFLATE' });
  const textures: string[] = [];
  for (let page = 0; page < pages; page++) {
    const path = `${id}.${size}/texture_${String(page).padStart(2, '0')}.png`;
    const pixels = drawAtlasPage(tiles, page, size, width);
    folder.file(path, await encodePng(pixels, size));
    textures.push(path);
  }
  if (physics.PhysicsSettings.length) json('physics3', physics);
  json('cdi3', {
    Version: 3,
    Parameters: rig.parameters.map(({ id }) => ({ Id: id, GroupId: '', Name: id.slice(5) })),
    ParameterGroups: [],
    Parts: rig.meshes.map((mesh, i) => ({ Id: `Part${mesh.id}`, Name: layers[i].part.name })),
  });
  const groups = [
    { Target: 'Parameter', Name: 'EyeBlink', Ids: ['ParamEyeLOpen', 'ParamEyeROpen'].filter((key) => ids.has(key)) },
    { Target: 'Parameter', Name: 'LipSync', Ids: ['ParamMouthOpenY'].filter((key) => ids.has(key)) },
  ];
  // Let VTS create its own per-installation .vtube.json and device-specific tracking setup.
  json('model3', {
    Version: 3,
    FileReferences: {
      Moc: `${id}.moc3`,
      Textures: textures,
      Physics: physics.PhysicsSettings.length ? `${id}.physics3.json` : undefined,
      DisplayInfo: `${id}.cdi3.json`,
    },
    Groups: groups.filter((group) => group.Ids.length),
    HitAreas: [],
  });
  return { zip, modelId: id, layerCount: layers.length };
}
